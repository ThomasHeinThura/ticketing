import { createId } from "@paralleldrive/cuid2";
import {
  applyScimPatchOps,
  DEFAULT_SCIM_PROFILE_MAPPING,
  effectiveScimMatchAttributes,
  mapScimProfile,
  parseScimGroupFilter,
  parseScimProfileAttributeMapping,
  parseScimUser,
  parseScimUserFilter,
  type ScimGroupFilterAttribute,
  validateScimPutExternalId,
} from "@taskdesk/domain";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { instanceFeatureEnabled } from "../feature-flag/enforce";
import type { BaseVariables } from "../openapi";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import {
  lockPendingActionLifecycle,
  reportPendingActionAuditFailures,
} from "../pending-action/lifecycle-invalidation";
import { isUniqueViolation } from "../utils/is-unique-violation";
import {
  IdentityGrantClosureChangedError,
  retryIdentityGrantClosure,
} from "./membership-projection";
import {
  countScimGroups,
  countScimUsers,
  findActiveInternalOrganisation,
  findScimCreateEmailConflict,
  findScimCreateIdentityConflict,
  findScimReplaceEmailConflict,
  getScimCurrentUserForPatch,
  getScimCurrentUserForReplace,
  getScimExternalIdentity,
  getScimGroupForProtocol,
  getScimLifecyclePolicyInTransaction,
  getScimMatchAttributes,
  getScimProfileMapping,
  getScimUser,
  listActiveScimGroupMembers,
  listScimGroupIds,
  listScimUsers,
  lockScimProfileOrganisation,
  lockScimProfilePerson as lockScimProfilePersonRow,
} from "./repository";
import {
  recordScimAuthFailure,
  recordScimRequestDenied,
} from "./scim-auth-events";
import {
  lockAndVerifyScimMutation,
  resolveScimBearer,
  type ScimRequestAuthority,
} from "./scim-authentication";
import { ScimGroupWriteError, writeScimGroup } from "./scim-group-sync";
import {
  announceScimDeactivation,
  enqueueScimIdentityProvisioned,
  setScimIdentityActiveInTransaction,
} from "./scim-lifecycle";
import {
  SCIM_FAILURE_LIMIT,
  SCIM_FAILURE_WINDOW_MS,
  scimBodyLimit,
  scimClientKey,
  scimConnectionRateLimit,
  scimErrorBody,
  scimErrorResponse,
} from "./scim-limits";
import {
  checkScimRateLimit,
  hitScimRateLimit,
  reportScimRateLimitUnavailable,
  type ScimRateLimitDecision,
} from "./scim-rate-limit-store";

type ScimVariables = BaseVariables & { scimAuthority: ScimRequestAuthority };
const scim = apiRouter<ScimVariables>();

// One registration on purpose (`DECLARED_ROUTER_MIDDLEWARE` pins `ALL /scim/v2/*` to a single
// reviewed entry): authenticate, then apply the per-connection rate limit (IP-14), then the
// body-size cap, in that order, as one chain.
const connectionRateLimit = scimConnectionRateLimit(
  (c) => c.get("scimAuthority")?.connectionId,
);
const bodySizeCap = scimBodyLimit();
scim.use("*", async (c, next) => {
  // `feature.scim` off: the endpoint does not exist (features.md, ST-11). Checked before the
  // bearer, so a disabled endpoint reveals nothing about tokens.
  if (!(await instanceFeatureEnabled("feature.scim")))
    return new Response(JSON.stringify(scimErrorBody(404, "Not found")), {
      status: 404,
      headers: {
        "Content-Type": "application/scim+json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  const client = scimClientKey(c);
  let exhausted: ScimRateLimitDecision;
  try {
    exhausted = await checkScimRateLimit({
      bucket: "anonymous_scim_failure",
      key: client,
      limit: SCIM_FAILURE_LIMIT,
      windowMs: SCIM_FAILURE_WINDOW_MS,
    });
  } catch {
    reportScimRateLimitUnavailable();
    throw new HTTPException(503, { message: "SCIM rate limit unavailable" });
  }
  if (!exhausted.allowed) {
    await recordScimRequestDenied(null, "rate_limited");
    return scimErrorResponse(c, 429, "Too many requests", undefined, {
      "Retry-After": String(exhausted.retryAfterSeconds),
    });
  }
  let authority: ScimRequestAuthority;
  try {
    authority = await resolveScimBearer(c.req.header("Authorization"));
  } catch (error) {
    if (error instanceof HTTPException && error.status === 401) {
      let counted: ScimRateLimitDecision;
      try {
        counted = await hitScimRateLimit({
          bucket: "anonymous_scim_failure",
          key: client,
          limit: SCIM_FAILURE_LIMIT,
          windowMs: SCIM_FAILURE_WINDOW_MS,
        });
      } catch {
        await recordScimAuthFailure(error);
        reportScimRateLimitUnavailable();
        throw new HTTPException(503, {
          message: "SCIM rate limit unavailable",
        });
      }
      // IP-24: `onError` records this 401 once, including a token rotation discovered during
      // transactional revalidation. The anonymous ingress counter remains the request limit.
      if (!counted.allowed) {
        await recordScimRequestDenied(null, "rate_limited");
        return scimErrorResponse(c, 429, "Too many requests", undefined, {
          "Retry-After": String(counted.retryAfterSeconds),
        });
      }
    }
    throw error;
  }
  c.set("scimAuthority", authority);
  let capped: Response | undefined;
  const limited = await connectionRateLimit(c, async () => {
    capped = (await bodySizeCap(c, next)) ?? undefined;
  });
  const response = limited ?? capped ?? c.res;
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 401 &&
    response.status !== 429
  ) {
    await recordScimRequestDenied(
      authority.connectionId,
      response.status === 403
        ? "authorization_denied"
        : response.status === 413
          ? "request_too_large"
          : "request_rejected",
    );
  }
  return limited ?? capped;
});

type ScimGroupPatchState = {
  displayName: string;
  active: boolean;
  memberIds: string[];
};

/**
 * Applies a parsed group PATCH to one state snapshot. Pure and repeatable: the repository
 * re-runs it on the freshly locked row, so the result never rests on a stale earlier read
 * (IP-22). Returns null for an invalid operation.
 */
function applyScimGroupPatch(
  operations: readonly ScimGroupPatchOperation[],
  state: ScimGroupPatchState,
): ScimGroupPatchState | null {
  let displayName = state.displayName;
  let active = state.active;
  const members = new Set<string>(state.memberIds);
  for (const operation of operations) {
    const path = operation.path.toLowerCase();
    if (path === "displayname") {
      if (
        operation.op === "remove" ||
        typeof operation.value !== "string" ||
        !operation.value.trim() ||
        operation.value.length > 255
      )
        return null;
      displayName = operation.value;
    } else if (path === "active") {
      if (operation.op === "remove" || typeof operation.value !== "boolean")
        return null;
      active = operation.value;
    } else if (path === "members") {
      if (operation.op === "remove") {
        if (operation.value !== undefined) return null;
        members.clear();
      } else {
        if (!Array.isArray(operation.value)) return null;
        const next = new Set<string>();
        for (const member of operation.value) {
          if (
            !isRecord(member) ||
            Object.keys(member).some(
              (key) => !["value", "type", "display"].includes(key),
            ) ||
            typeof member.value !== "string" ||
            member.value.length === 0 ||
            (member.type !== undefined && member.type !== "User") ||
            (member.display !== undefined && typeof member.display !== "string")
          )
            return null;
          next.add(member.value);
        }
        if (next.size !== operation.value.length) return null;
        if (operation.op === "replace") {
          members.clear();
          for (const memberId of next) members.add(memberId);
        } else for (const memberId of next) members.add(memberId);
      }
    } else {
      const match = path.match(
        /^members\[value\s+eq\s+"([a-z0-9_-]{1,128})"\]$/iu,
      );
      if (!match?.[1]) return null;
      const memberId = match[1];
      if (operation.op === "remove") {
        if (operation.value !== undefined) return null;
        members.delete(memberId);
      } else {
        if (
          !isRecord(operation.value) ||
          Object.keys(operation.value).some(
            (key) => !["value", "type", "display"].includes(key),
          ) ||
          operation.value.value !== memberId ||
          (operation.value.type !== undefined &&
            operation.value.type !== "User") ||
          (operation.value.display !== undefined &&
            typeof operation.value.display !== "string")
        )
          return null;
        members.add(memberId);
      }
    }
  }
  return { displayName, active, memberIds: [...members] };
}

/** IP-4: a tenant, role, capability or portal attribute is refused and is a provisioning event. */
async function forbiddenAttributeResponse(c: Context, connectionId: string) {
  await recordScimRequestDenied(connectionId, "forbidden_attribute");
  return scimResponse(
    c.json(
      scimErrorBody(400, "Forbidden attribute", "forbidden_attribute"),
      400,
    ),
  );
}

function scimResponse<T extends Response>(response: T): T {
  response.headers.set("Content-Type", "application/scim+json; charset=utf-8");
  response.headers.set("Cache-Control", "no-store");
  return response;
}

scim.onError(async (error, c) => {
  if (!(error instanceof HTTPException)) throw error;
  const status = error.status;
  if (status === 400 && error.message.startsWith("filter:"))
    return scimResponse(
      c.json(scimErrorBody(400, "Invalid filter", "invalidFilter"), 400),
    );
  if (status === 401) {
    await recordScimAuthFailure(error);
    return scimResponse(c.json(scimErrorBody(401, "Unauthorized"), 401));
  }
  if (status === 403)
    return scimResponse(
      c.json(
        scimErrorBody(
          403,
          error.message === "Resource is not allowed"
            ? "Resource is not allowed for this connection"
            : "Connection disabled",
        ),
        403,
      ),
    );
  if (status === 503)
    return scimResponse(
      c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
    );
  throw error;
});

// Constraint names confirmed against apps/api/drizzle (0237 snapshot): the user create's
// `external_identity` inserts, and the group create's `scim_group` insert.
const SCIM_USER_UNIQUE_CONSTRAINTS = [
  "external_identity_connection_subject_unique",
  "external_identity_connection_scim_external_id_unique",
] as const;
const SCIM_GROUP_UNIQUE_CONSTRAINTS = [
  "scim_group_connection_id_unique",
  "scim_group_connection_external_id_unique",
] as const;

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";

async function readScimMatchAttributes(connectionId: string) {
  const [row] = await getScimMatchAttributes(connectionId);
  if (!row) return null;
  const parsed = effectiveScimMatchAttributes(row.matchAttributes);
  return parsed.ok ? parsed.value : null;
}

function userFilterPredicate(
  field:
    | "externalId"
    | "userName"
    | "displayName"
    | "name.formatted"
    | "title"
    | "preferredLanguage",
  value: string,
) {
  switch (field) {
    case "externalId":
      return sql`${schema.externalIdentityTable.scimExternalId} = ${value} and ${schema.externalIdentityTable.scimExternalId} <> ''`;
    case "userName":
      return sql`lower(${schema.externalIdentityTable.userNameSnapshot}) = lower(${value})`;
    case "displayName":
    case "name.formatted":
      return sql`lower(${schema.personTable.displayName}) = lower(${value}) and ${schema.personTable.displayName} <> ''`;
    case "title":
      return sql`lower(${schema.personTable.jobTitle}) = lower(${value}) and ${schema.personTable.jobTitle} <> ''`;
    case "preferredLanguage":
      return sql`lower(${schema.personTable.locale}) = lower(${value}) and ${schema.personTable.locale} <> ''`;
  }
}

function scimUserPredicates(authority: ScimRequestAuthority) {
  return [
    eq(
      schema.externalIdentityTable.identityConnectionId,
      authority.connectionId,
    ),
    eq(schema.externalIdentityTable.provisionedVia, "scim"),
  ];
}

function groupFilterPredicate(field: ScimGroupFilterAttribute, value: string) {
  switch (field) {
    case "displayName":
      return sql`lower(${schema.scimGroupTable.displayName}) = lower(${value}) and ${schema.scimGroupTable.displayName} <> ''`;
    case "externalId":
      return sql`${schema.scimGroupTable.externalId} = ${value} and ${schema.scimGroupTable.externalId} <> ''`;
  }
}

function scimGroupPredicates(authority: ScimRequestAuthority) {
  return [eq(schema.scimGroupTable.scimConnectionId, authority.connectionId)];
}

type ScimUserRow = {
  id: string;
  externalId: string | null;
  userName: string | null;
  email: string | null;
  active: boolean;
  displayName: string | null;
  title: string | null;
  locale: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function toScimUser(row: ScimUserRow) {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.id,
    ...(row.externalId ? { externalId: row.externalId } : {}),
    userName: row.userName ?? "",
    active: row.active,
    ...(row.displayName
      ? { displayName: row.displayName, name: { formatted: row.displayName } }
      : {}),
    ...(row.email ? { emails: [{ value: row.email, primary: true }] } : {}),
    ...(row.title ? { title: row.title } : {}),
    ...(row.locale ? { preferredLanguage: row.locale } : {}),
    meta: {
      resourceType: "User",
      created: row.createdAt.toISOString(),
      lastModified: row.updatedAt.toISOString(),
    },
  };
}

const serviceProviderConfig = z.object({
  schemas: z.array(z.string()),
  documentationUri: z.string().optional(),
  patch: z.object({ supported: z.boolean() }),
  bulk: z.object({
    supported: z.boolean(),
    maxOperations: z.number(),
    maxPayloadSize: z.number(),
  }),
  filter: z.object({ supported: z.boolean(), maxResults: z.number() }),
  changePassword: z.object({ supported: z.boolean() }),
  sort: z.object({ supported: z.boolean() }),
  etag: z.object({ supported: z.boolean() }),
  authenticationSchemes: z.array(
    z.object({
      type: z.string(),
      name: z.string(),
      description: z.string(),
      specUri: z.string().optional(),
      documentationUri: z.string().optional(),
      primary: z.boolean(),
    }),
  ),
});

const scimListSchema = z.record(z.string(), z.unknown());
const userListRoute = createRoute({
  method: "get",
  path: "/Users",
  operationId: "listScimUsers",
  tags: ["SCIM"],
  summary: "List users provisioned by this SCIM connection",
  request: {
    query: z.object({
      filter: z.string().max(512).optional(),
      startIndex: z.coerce.number().int().min(1).max(100_000).optional(),
      count: z.coerce.number().int().min(1).max(100).optional(),
    }),
  },
  responses: {
    200: jsonResponse("SCIM users", scimListSchema),
    400: jsonResponse("Invalid SCIM filter", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const userReadRoute = createRoute({
  method: "get",
  path: "/Users/{id}",
  operationId: "getScimUser",
  tags: ["SCIM"],
  summary: "Read a user provisioned by this SCIM connection",
  request: { params: z.object({ id: z.string().min(1).max(128) }) },
  responses: {
    200: jsonResponse("SCIM user", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM user not found", scimListSchema),
  },
});

const userCreateRoute = createRoute({
  method: "post",
  path: "/Users",
  operationId: "createScimUser",
  tags: ["SCIM"],
  summary: "Create a user in this SCIM connection's directory",
  request: {
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    201: jsonResponse("Created SCIM user", scimListSchema),
    400: jsonResponse("Invalid SCIM user", scimListSchema),
    409: jsonResponse("Identity conflict", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const userReplaceRoute = createRoute({
  method: "put",
  path: "/Users/{id}",
  operationId: "replaceScimUser",
  tags: ["SCIM"],
  summary: "Replace a SCIM user profile",
  request: {
    params: z.object({ id: z.string().min(1).max(128) }),
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    200: jsonResponse("Updated SCIM user", scimListSchema),
    400: jsonResponse("Invalid SCIM user", scimListSchema),
    404: jsonResponse("SCIM user not found", scimListSchema),
    409: jsonResponse("Identity conflict", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const userPatchRoute = createRoute({
  method: "patch",
  path: "/Users/{id}",
  operationId: "patchScimUser",
  tags: ["SCIM"],
  summary: "Update mapped SCIM user attributes",
  request: {
    params: z.object({ id: z.string().min(1).max(128) }),
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    200: jsonResponse("Updated SCIM user", scimListSchema),
    400: jsonResponse("Invalid SCIM patch", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM user not found", scimListSchema),
    409: jsonResponse("Identity conflict", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const userDeleteRoute = createRoute({
  method: "delete",
  path: "/Users/{id}",
  operationId: "deactivateScimUser",
  tags: ["SCIM"],
  summary: "Deactivate a SCIM user without deleting its history",
  request: { params: z.object({ id: z.string().min(1).max(128) }) },
  responses: {
    204: { description: "User deactivated" },
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM user not found", scimListSchema),
    503: jsonResponse("SCIM lifecycle unavailable", scimListSchema),
  },
});

const groupListRoute = createRoute({
  method: "get",
  path: "/Groups",
  operationId: "listScimGroups",
  tags: ["SCIM"],
  summary: "List groups in this SCIM connection's directory",
  request: {
    query: z.object({
      filter: z.string().max(512).optional(),
      startIndex: z.coerce.number().int().min(1).max(100_000).optional(),
      count: z.coerce.number().int().min(1).max(100).optional(),
    }),
  },
  responses: {
    200: jsonResponse("SCIM groups", scimListSchema),
    400: jsonResponse("Invalid SCIM filter", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
  },
});

const groupReadRoute = createRoute({
  method: "get",
  path: "/Groups/{id}",
  operationId: "getScimGroup",
  tags: ["SCIM"],
  summary: "Read a group in this SCIM connection's directory",
  request: { params: z.object({ id: z.string().min(1).max(128) }) },
  responses: {
    200: jsonResponse("SCIM group", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM group not found", scimListSchema),
  },
});

const groupCreateRoute = createRoute({
  method: "post",
  path: "/Groups",
  operationId: "createScimGroup",
  tags: ["SCIM"],
  summary: "Create a directory group and reconcile mapped memberships",
  request: {
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    201: jsonResponse("Created SCIM group", scimListSchema),
    400: jsonResponse("Invalid SCIM group", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    409: jsonResponse("SCIM group already exists", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const groupReplaceRoute = createRoute({
  method: "put",
  path: "/Groups/{id}",
  operationId: "replaceScimGroup",
  tags: ["SCIM"],
  summary: "Replace directory group metadata and membership",
  request: {
    params: z.object({ id: z.string().min(1).max(128) }),
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    200: jsonResponse("Updated SCIM group", scimListSchema),
    400: jsonResponse("Invalid SCIM group", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM group not found", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const groupPatchRoute = createRoute({
  method: "patch",
  path: "/Groups/{id}",
  operationId: "patchScimGroup",
  tags: ["SCIM"],
  summary: "Update directory group attributes and membership",
  request: {
    params: z.object({ id: z.string().min(1).max(128) }),
    body: { content: { "application/scim+json": { schema: scimListSchema } } },
  },
  responses: {
    200: jsonResponse("Updated SCIM group", scimListSchema),
    400: jsonResponse("Invalid SCIM group patch", scimListSchema),
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM group not found", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

const groupDeleteRoute = createRoute({
  method: "delete",
  path: "/Groups/{id}",
  operationId: "deactivateScimGroup",
  tags: ["SCIM"],
  summary: "Soft deactivate a SCIM directory group",
  request: { params: z.object({ id: z.string().min(1).max(128) }) },
  responses: {
    204: { description: "Group deactivated" },
    403: jsonResponse("SCIM resource is not allowed", scimListSchema),
    404: jsonResponse("SCIM group not found", scimListSchema),
    503: jsonResponse("SCIM configuration unavailable", scimListSchema),
  },
});

async function applyScimActiveState(
  authority: ScimRequestAuthority,
  connectionId: string,
  identityId: string,
  active: boolean,
) {
  const changed = await retryIdentityGrantClosure(async () =>
    db.transaction(async (tx) => {
      await lockPendingActionLifecycle(tx);
      const [scimConnection] = await getScimLifecyclePolicyInTransaction(
        tx,
        connectionId,
      );
      if (
        !scimConnection ||
        (scimConnection.lifecyclePolicy !== "end_memberships" &&
          scimConnection.lifecyclePolicy !== "keep_memberships")
      )
        return false;
      const lifecycle = await setScimIdentityActiveInTransaction(
        tx,
        identityId,
        connectionId,
        active,
        scimConnection.lifecyclePolicy,
      );
      if (!lifecycle) return false;
      const { scim } = await lockAndVerifyScimMutation(tx, authority, "users");
      if (scim.lifecyclePolicy !== scimConnection.lifecyclePolicy)
        throw new IdentityGrantClosureChangedError();
      if (active) {
        const [identity] = await getScimExternalIdentity(
          tx,
          identityId,
          connectionId,
        );
        if (!identity) return false;
        await enqueueScimIdentityProvisioned(tx, {
          connectionId,
          personId: identity.personId,
        });
      }
      return lifecycle;
    }),
  );
  if (!changed) return false;
  await reportPendingActionAuditFailures(changed.pendingActionAuditFailures);
  await announceScimDeactivation(changed.revokedUserId);
  return true;
}

/** The outer SCIM transaction must hold the lifecycle gate before profile row locks. */
async function applyScimActiveStateInTransaction(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  authority: ScimRequestAuthority,
  connectionId: string,
  identityId: string,
  active: boolean,
) {
  const [scimConnection] = await getScimLifecyclePolicyInTransaction(
    tx,
    connectionId,
  );
  if (
    !scimConnection ||
    (scimConnection.lifecyclePolicy !== "end_memberships" &&
      scimConnection.lifecyclePolicy !== "keep_memberships")
  )
    return false;
  const lifecycle = await setScimIdentityActiveInTransaction(
    tx,
    identityId,
    connectionId,
    active,
    scimConnection.lifecyclePolicy,
  );
  if (!lifecycle) return false;
  const { scim } = await lockAndVerifyScimMutation(tx, authority, "users");
  if (scim.lifecyclePolicy !== scimConnection.lifecyclePolicy)
    throw new IdentityGrantClosureChangedError();
  if (active) {
    const [identity] = await getScimExternalIdentity(
      tx,
      identityId,
      connectionId,
    );
    if (!identity) return false;
    await enqueueScimIdentityProvisioned(tx, {
      connectionId,
      personId: identity.personId,
    });
  }
  return lifecycle;
}

async function lockScimProfilePerson(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  personId: string,
  expectedOrganisationId: string,
) {
  await lockScimProfileOrganisation(tx, expectedOrganisationId);
  const [person] = await lockScimProfilePersonRow(tx, personId);
  return person?.organisationId === expectedOrganisationId;
}

async function readScimGroup(connectionId: string, groupId: string) {
  const [group] = await getScimGroupForProtocol(connectionId, groupId);
  if (!group) return null;
  const members = await listActiveScimGroupMembers(connectionId, group.id);
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
    id: group.id,
    externalId: group.externalId,
    displayName: group.displayName,
    active: group.active,
    members: members.map((member) => ({
      value: member.value,
      type: "User",
      ...(member.display ? { display: member.display } : {}),
    })),
    meta: {
      resourceType: "Group",
      created: group.createdAt.toISOString(),
      lastModified: group.updatedAt.toISOString(),
    },
  };
}

type ScimGroupInput = {
  externalId: string;
  displayName: string;
  active: boolean;
  memberIds: string[];
};

type ScimGroupPatchOperation = {
  op: "add" | "replace" | "remove";
  path: string;
  value?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseScimGroupResource(raw: unknown): ScimGroupInput | null {
  if (!isRecord(raw)) return null;
  const allowed = new Set([
    "schemas",
    "externalId",
    "displayName",
    "active",
    "members",
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  if (
    !Array.isArray(raw.schemas) ||
    raw.schemas.length !== 1 ||
    !raw.schemas.includes("urn:ietf:params:scim:schemas:core:2.0:Group") ||
    raw.schemas.some(
      (item) => item !== "urn:ietf:params:scim:schemas:core:2.0:Group",
    ) ||
    typeof raw.externalId !== "string" ||
    raw.externalId.trim().length === 0 ||
    raw.externalId.length > 255 ||
    typeof raw.displayName !== "string" ||
    raw.displayName.trim().length === 0 ||
    raw.displayName.length > 255 ||
    (raw.active !== undefined && typeof raw.active !== "boolean")
  )
    return null;
  const memberIds: string[] = [];
  if (raw.members !== undefined) {
    if (!Array.isArray(raw.members)) return null;
    for (const member of raw.members) {
      if (
        !isRecord(member) ||
        Object.keys(member).some(
          (key) => !["value", "type", "display"].includes(key),
        ) ||
        typeof member.value !== "string" ||
        member.value.length === 0 ||
        (member.type !== undefined && member.type !== "User") ||
        (member.display !== undefined && typeof member.display !== "string")
      )
        return null;
      memberIds.push(member.value);
    }
  }
  if (new Set(memberIds).size !== memberIds.length) return null;
  return {
    externalId: raw.externalId,
    displayName: raw.displayName,
    active: raw.active ?? true,
    memberIds,
  };
}

function parseScimGroupPatch(raw: unknown): ScimGroupPatchOperation[] | null {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => !["schemas", "Operations"].includes(key)) ||
    !Array.isArray(raw.schemas) ||
    raw.schemas.length !== 1 ||
    raw.schemas[0] !== "urn:ietf:params:scim:api:messages:2.0:PatchOp" ||
    !Array.isArray(raw.Operations) ||
    raw.Operations.length < 1 ||
    raw.Operations.length > 100
  )
    return null;
  const operations: ScimGroupPatchOperation[] = [];
  for (const item of raw.Operations) {
    if (
      !isRecord(item) ||
      Object.keys(item).some((key) => !["op", "path", "value"].includes(key))
    )
      return null;
    const op = typeof item.op === "string" ? item.op.toLowerCase() : "";
    if (op !== "add" && op !== "replace" && op !== "remove") return null;
    if (item.path === undefined && op !== "remove" && isRecord(item.value)) {
      if (
        Object.keys(item.value).some(
          (key) => !["displayName", "active", "members"].includes(key),
        )
      )
        return null;
      for (const [path, value] of Object.entries(item.value))
        operations.push({ op, path, value });
      continue;
    }
    if (typeof item.path !== "string" || item.path.length > 512) return null;
    const path = item.path.trim();
    const lowerPath = path.toLowerCase();
    const canonicalPath =
      lowerPath === "displayname"
        ? "displayName"
        : lowerPath === "active"
          ? "active"
          : lowerPath === "members"
            ? "members"
            : path;
    if (
      !["displayName", "active", "members"].includes(canonicalPath) &&
      !/^members\[value\s+eq\s+"[A-Za-z0-9_-]{1,128}"\]$/iu.test(path)
    )
      return null;
    operations.push({
      op,
      path: canonicalPath,
      ...(Object.hasOwn(item, "value") ? { value: item.value } : {}),
    });
  }
  return operations;
}

const serviceProviderConfigRoute = createRoute({
  method: "get",
  path: "/ServiceProviderConfig",
  operationId: "getScimServiceProviderConfig",
  tags: ["SCIM"],
  summary: "Read SCIM service provider capabilities",
  responses: { 200: jsonResponse("SCIM capabilities", serviceProviderConfig) },
});

const resourceTypes = z.object({
  schemas: z.array(z.string()),
  totalResults: z.number(),
  startIndex: z.number(),
  itemsPerPage: z.number(),
  Resources: z.array(
    z.object({
      schemas: z.array(z.string()),
      id: z.string(),
      name: z.string(),
      endpoint: z.string(),
      schema: z.string(),
      meta: z.object({ resourceType: z.string() }).optional(),
    }),
  ),
});

const resourceTypesRoute = createRoute({
  method: "get",
  path: "/ResourceTypes",
  operationId: "listScimResourceTypes",
  tags: ["SCIM"],
  summary: "List supported SCIM resource types",
  responses: { 200: jsonResponse("SCIM resource types", resourceTypes) },
});

const schemasRoute = createRoute({
  method: "get",
  path: "/Schemas",
  operationId: "listScimSchemas",
  tags: ["SCIM"],
  summary: "List supported SCIM schemas",
  responses: {
    200: jsonResponse(
      "SCIM schemas",
      z.object({
        schemas: z.array(z.string()),
        totalResults: z.number(),
        startIndex: z.number(),
        itemsPerPage: z.number(),
        Resources: z.array(z.record(z.string(), z.unknown())),
      }),
    ),
  },
});

async function readScimProfileMapping(connectionId: string) {
  const [row] = await getScimProfileMapping(connectionId);
  if (!row) return null;
  const raw: unknown = row.mapping ?? DEFAULT_SCIM_PROFILE_MAPPING;
  const parsed = parseScimProfileAttributeMapping(raw);
  return parsed.ok ? parsed.value : null;
}

export default scim
  .openapi(userListRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const query = c.req.valid("query");
    const parsedFilter = parseScimUserFilter(query.filter);
    if (!parsedFilter.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Unsupported filter", "invalidFilter"), 400),
      );
    const filter = parsedFilter.value;
    const predicates = scimUserPredicates(authority);
    if (filter) {
      const matchAttributes = await readScimMatchAttributes(
        authority.connectionId,
      );
      if (!matchAttributes)
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      if (!matchAttributes.includes(filter.attribute))
        return scimResponse(
          c.json(
            scimErrorBody(400, "Unsupported filter", "invalidFilter"),
            400,
          ),
        );
      predicates.push(userFilterPredicate(filter.attribute, filter.value));
    }
    const startIndex = query.startIndex ?? 1;
    const pageCount = query.count ?? 100;
    const where = and(...predicates);
    const [total] = await countScimUsers(where);
    const rows = await listScimUsers(where, pageCount, startIndex - 1);
    const resources = rows.map(toScimUser);
    return scimResponse(
      c.json(
        {
          schemas: [SCIM_LIST_SCHEMA],
          totalResults: total?.totalResults ?? 0,
          startIndex,
          itemsPerPage: resources.length,
          Resources: resources,
        },
        200,
      ),
    );
  })
  .openapi(userReadRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const id = c.req.valid("param").id;
    const [row] = await getScimUser(
      and(
        ...scimUserPredicates(authority),
        eq(schema.externalIdentityTable.id, id),
      ),
    );
    return row
      ? scimResponse(c.json(toScimUser(row) as never, 200))
      : scimResponse(c.json(scimErrorBody(404, "Resource not found"), 404));
  })
  .openapi(userCreateRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const raw: unknown = c.req.valid("json");
    const parsed = parseScimUser(raw);
    if (!parsed.ok && parsed.reason === "forbidden_attribute")
      return forbiddenAttributeResponse(c, authority.connectionId);
    const parsedExternalId = parsed.ok ? parsed.value.externalId : undefined;
    if (!parsed.ok || !parsedExternalId || !parsed.value.userName)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM user resource"), 400),
      );
    const attrs = parsed.value;
    const userName = attrs.userName;
    if (!userName)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM user resource"), 400),
      );
    const now = new Date();
    const identityId = createId();
    const personId = createId();
    try {
      const created = await db.transaction(async (tx) => {
        // Serialize user admission with connection disable, token rotation, and
        // attribute-map changes. Credential resolution at request entry alone is
        // insufficient because an administrator can revoke it before this write.
        const { connection, scim } = await lockAndVerifyScimMutation(
          tx,
          authority,
          "users",
        );
        const mappingResult = parseScimProfileAttributeMapping(
          scim.attributeMapping ?? DEFAULT_SCIM_PROFILE_MAPPING,
        );
        if (!mappingResult.ok) return { unavailable: true as const };
        const profile = mapScimProfile(raw, mappingResult.value, {
          complete: true,
        });
        if (!profile.ok) return { invalid: true as const };
        const admissionLocks = [
          `taskdesk:scim-user-create:${authority.connectionId}:external-id:${parsedExternalId}`,
          `taskdesk:scim-user-create:${authority.connectionId}:user-name:${userName.toLowerCase()}`,
          `taskdesk:scim-user-create:email:${profile.value.email.toLowerCase()}`,
        ].sort();
        for (const lockKey of admissionLocks)
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
          );
        const [sameConnection] = await findScimCreateIdentityConflict(
          tx,
          authority.connectionId,
          parsedExternalId,
          userName,
        );
        if (sameConnection) return { conflict: true as const };
        const [emailConflict] = await findScimCreateEmailConflict(
          tx,
          profile.value.email,
        );
        if (emailConflict) return { conflict: true as const };
        let organisationId = connection.organisationId;
        if (connection.portalScope === "agent") {
          const [internal] = await findActiveInternalOrganisation(tx);
          organisationId = internal?.id ?? null;
        }
        if (!organisationId) return { unavailable: true as const };
        await tx.insert(schema.personTable).values({
          id: personId,
          organisationId,
          side: connection.portalScope === "agent" ? "staff" : "customer",
          isPlaceholder: true,
          active: attrs.active ?? true,
          displayName: profile.value.name,
          jobTitle: profile.value.jobTitle ?? null,
          locale: profile.value.locale ?? null,
        });
        await tx.insert(schema.externalIdentityTable).values([
          {
            id: identityId,
            identityConnectionId: authority.connectionId,
            personId,
            issuer: connection.issuer,
            subject: parsedExternalId,
            scimExternalId: parsedExternalId,
            userNameSnapshot: userName,
            emailSnapshot: profile.value.email,
            active: attrs.active ?? true,
            deactivatedAt: attrs.active === false ? now : null,
            provisionedVia: "scim",
            firstSeenAt: now,
          },
        ]);
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: authority.connectionId,
          scimConnectionId: authority.connectionId,
          externalIdentityId: identityId,
          kind: attrs.active === false ? "user.deactivated" : "user.created",
          outcome: "success",
          detail: { personId, active: attrs.active ?? true },
          actorType: "scim",
        });
        await enqueueScimIdentityProvisioned(tx, {
          connectionId: authority.connectionId,
          personId,
        });
        return { created: true as const };
      });
      if ("conflict" in created)
        return scimResponse(
          c.json(
            scimErrorBody(
              409,
              "A matching identity already exists.",
              "uniqueness",
            ),
            409,
          ),
        );
      if ("unavailable" in created)
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      if ("invalid" in created)
        return scimResponse(
          c.json(scimErrorBody(400, "Invalid SCIM user resource"), 400),
        );
      const [row] = await getScimUser(
        and(
          eq(schema.externalIdentityTable.id, identityId),
          eq(
            schema.externalIdentityTable.identityConnectionId,
            authority.connectionId,
          ),
        ),
      );
      return scimResponse(c.json(toScimUser(row as ScimUserRow) as never, 201));
    } catch (error) {
      if (!isUniqueViolation(error, SCIM_USER_UNIQUE_CONSTRAINTS)) throw error;
      return scimResponse(
        c.json(
          scimErrorBody(
            409,
            "A matching identity already exists.",
            "uniqueness",
          ),
          409,
        ),
      );
    }
  })
  .openapi(userReplaceRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const raw: unknown = c.req.valid("json");
    const parsed = parseScimUser(raw);
    if (!parsed.ok && parsed.reason === "forbidden_attribute")
      return forbiddenAttributeResponse(c, authority.connectionId);
    const mapping = await readScimProfileMapping(authority.connectionId);
    if (!mapping)
      return scimResponse(
        c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
      );
    const profile = mapScimProfile(raw, mapping, { complete: true });
    if (!parsed.ok || !profile.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM user resource"), 400),
      );
    const [current] = await getScimCurrentUserForReplace(
      and(
        ...scimUserPredicates(authority),
        eq(schema.externalIdentityTable.id, id),
      ),
    );
    if (!current)
      return scimResponse(
        c.json(scimErrorBody(404, "Resource not found"), 404),
      );
    const externalIdResult = validateScimPutExternalId(
      current.externalId ?? undefined,
      parsed.value.externalId,
    );
    if (!externalIdResult.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM user resource"), 400),
      );
    const nextActive = parsed.value.active ?? true;
    const [emailConflict] = await findScimReplaceEmailConflict(
      profile.value.email,
      id,
      current.personId,
    );
    if (emailConflict)
      return scimResponse(
        c.json(
          scimErrorBody(
            409,
            "A matching identity already exists.",
            "uniqueness",
          ),
          409,
        ),
      );
    const updateResult = await retryIdentityGrantClosure(async () =>
      db.transaction(async (tx) => {
        await lockPendingActionLifecycle(tx);
        if (
          !(await lockScimProfilePerson(
            tx,
            current.personId,
            current.organisationId,
          ))
        )
          return false;
        const [lockedIdentity] = await getScimExternalIdentity(
          tx,
          id,
          authority.connectionId,
        );
        if (!lockedIdentity || lockedIdentity.personId !== current.personId)
          return false;
        let pendingActionAuditFailures = 0;
        let revokedUserId: string | null = null;
        if (nextActive !== lockedIdentity.active) {
          const lifecycle = await applyScimActiveStateInTransaction(
            tx,
            authority,
            authority.connectionId,
            id,
            nextActive,
          );
          if (!lifecycle) return false;
          pendingActionAuditFailures = lifecycle.pendingActionAuditFailures;
          revokedUserId = lifecycle.revokedUserId;
        }
        await lockAndVerifyScimMutation(tx, authority, "users");
        await tx
          .update(schema.personTable)
          .set({
            displayName: profile.value.name,
            jobTitle: profile.value.jobTitle ?? null,
            locale: profile.value.locale ?? null,
            updatedAt: new Date(),
          })
          .where(eq(schema.personTable.id, current.personId));
        await tx
          .update(schema.externalIdentityTable)
          .set({
            userNameSnapshot: parsed.value.userName,
            emailSnapshot: profile.value.email,
          })
          .where(
            and(
              eq(schema.externalIdentityTable.id, id),
              eq(
                schema.externalIdentityTable.identityConnectionId,
                authority.connectionId,
              ),
            ),
          );
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: authority.connectionId,
          scimConnectionId: authority.connectionId,
          externalIdentityId: id,
          kind: "user.updated",
          outcome: "success",
          detail: { personId: current.personId, profileUpdated: true },
          actorType: "scim",
        });
        return { pendingActionAuditFailures, revokedUserId };
      }),
    );
    if (!updateResult)
      return scimResponse(
        c.json(scimErrorBody(503, "Lifecycle operation unavailable"), 503),
      );
    await reportPendingActionAuditFailures(
      updateResult.pendingActionAuditFailures,
    );
    await announceScimDeactivation(updateResult.revokedUserId);
    const [row] = await getScimUser(
      and(
        ...scimUserPredicates(authority),
        eq(schema.externalIdentityTable.id, id),
      ),
    );
    return scimResponse(c.json(toScimUser(row as ScimUserRow) as never, 200));
  })
  .openapi(userPatchRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const raw: unknown = c.req.valid("json");
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      !Array.isArray((raw as { Operations?: unknown }).Operations) ||
      Object.keys(raw).some((key) => !["schemas", "Operations"].includes(key))
    )
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM patch"), 400),
      );
    const operations = (
      raw as {
        Operations: Array<{ op: string; path?: string; value: unknown }>;
      }
    ).Operations;
    const [current] = await getScimCurrentUserForPatch(
      and(
        ...scimUserPredicates(authority),
        eq(schema.externalIdentityTable.id, id),
      ),
    );
    if (!current)
      return scimResponse(
        c.json(scimErrorBody(404, "Resource not found"), 404),
      );
    const currentResource = {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: current.userName ?? undefined,
      active: current.active,
      ...(current.displayName
        ? {
            displayName: current.displayName,
            name: { formatted: current.displayName },
          }
        : {}),
      ...(current.title ? { title: current.title } : {}),
      ...(current.locale ? { preferredLanguage: current.locale } : {}),
    };
    const patched = applyScimPatchOps(currentResource, operations);
    if (!patched.ok && patched.reason === "forbidden_attribute")
      return forbiddenAttributeResponse(c, authority.connectionId);
    if (!patched.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM patch", patched.reason), 400),
      );
    const patchChangesActive = operations.some(
      (operation) =>
        operation.path?.toLowerCase() === "active" ||
        (operation.path === undefined &&
          isRecord(operation.value) &&
          Object.hasOwn(operation.value, "active")),
    );
    const mapping = await readScimProfileMapping(authority.connectionId);
    if (!mapping)
      return scimResponse(
        c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
      );
    const profile = mapScimProfile(patched.value, mapping, {
      complete: false,
      current: {
        name: current.displayName ?? undefined,
        email: current.email ?? undefined,
        jobTitle: current.title ?? undefined,
        locale: current.locale ?? undefined,
      },
    });
    if (!profile.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM patch", profile.reason), 400),
      );
    if (
      profile.value.email &&
      profile.value.email.toLowerCase() !== (current.email ?? "").toLowerCase()
    ) {
      // Same cross-organisation uniqueness rule as PUT: a changed address may not collide with
      // another identity or a user account (P3-R1-07).
      const [emailConflict] = await findScimReplaceEmailConflict(
        profile.value.email,
        id,
        current.personId,
      );
      if (emailConflict)
        return scimResponse(
          c.json(
            scimErrorBody(
              409,
              "A matching identity already exists.",
              "uniqueness",
            ),
            409,
          ),
        );
    }
    const updateResult = await retryIdentityGrantClosure(async () =>
      db.transaction(async (tx) => {
        await lockPendingActionLifecycle(tx);
        if (
          !(await lockScimProfilePerson(
            tx,
            current.personId,
            current.organisationId,
          ))
        )
          return false;
        const [lockedIdentity] = await getScimExternalIdentity(
          tx,
          id,
          authority.connectionId,
        );
        if (!lockedIdentity || lockedIdentity.personId !== current.personId)
          return false;
        let pendingActionAuditFailures = 0;
        let revokedUserId: string | null = null;
        const requestedActive = patchChangesActive
          ? (patched.value.active ?? lockedIdentity.active)
          : lockedIdentity.active;
        if (requestedActive !== lockedIdentity.active) {
          const lifecycle = await applyScimActiveStateInTransaction(
            tx,
            authority,
            authority.connectionId,
            id,
            requestedActive,
          );
          if (!lifecycle) return false;
          pendingActionAuditFailures = lifecycle.pendingActionAuditFailures;
          revokedUserId = lifecycle.revokedUserId;
        }
        await lockAndVerifyScimMutation(tx, authority, "users");
        await tx
          .update(schema.personTable)
          .set({
            displayName: profile.value.name || current.displayName,
            jobTitle: profile.value.jobTitle ?? null,
            locale: profile.value.locale ?? null,
            updatedAt: new Date(),
          })
          .where(eq(schema.personTable.id, current.personId));
        await tx
          .update(schema.externalIdentityTable)
          .set({
            userNameSnapshot: patched.value.userName ?? current.userName,
            emailSnapshot: profile.value.email || current.email,
          })
          .where(
            and(
              eq(schema.externalIdentityTable.id, id),
              eq(
                schema.externalIdentityTable.identityConnectionId,
                authority.connectionId,
              ),
            ),
          );
        await tx.insert(schema.provisioningEventTable).values({
          identityConnectionId: authority.connectionId,
          scimConnectionId: authority.connectionId,
          externalIdentityId: id,
          kind: "user.updated",
          outcome: "success",
          detail: { personId: current.personId, profileUpdated: true },
          actorType: "scim",
        });
        return { pendingActionAuditFailures, revokedUserId };
      }),
    );
    if (!updateResult)
      return scimResponse(
        c.json(scimErrorBody(503, "Lifecycle operation unavailable"), 503),
      );
    await reportPendingActionAuditFailures(
      updateResult.pendingActionAuditFailures,
    );
    await announceScimDeactivation(updateResult.revokedUserId);
    const [row] = await getScimUser(
      and(
        ...scimUserPredicates(authority),
        eq(schema.externalIdentityTable.id, id),
      ),
    );
    return scimResponse(c.json(toScimUser(row as ScimUserRow) as never, 200));
  })
  .openapi(userDeleteRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("users"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const changed = await applyScimActiveState(
      authority,
      authority.connectionId,
      id,
      false,
    );
    if (!changed)
      return scimResponse(
        c.json(scimErrorBody(404, "Resource not found"), 404),
      );
    return scimResponse(c.body(null, 204));
  })
  .openapi(groupListRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const query = c.req.valid("query");
    const parsedFilter = parseScimGroupFilter(query.filter);
    if (!parsedFilter.ok)
      return scimResponse(
        c.json(scimErrorBody(400, "Unsupported filter", "invalidFilter"), 400),
      );
    const filter = parsedFilter.value;
    const predicates: SQL[] = scimGroupPredicates(authority);
    if (filter) {
      predicates.push(groupFilterPredicate(filter.attribute, filter.value));
    }
    const startIndex = query.startIndex ?? 1;
    const pageCount = query.count ?? 100;
    const where = and(...predicates);
    const [total] = await countScimGroups(where);
    const groups = await listScimGroupIds(where, pageCount, startIndex - 1);
    const resources = await Promise.all(
      groups.map((group) => readScimGroup(authority.connectionId, group.id)),
    );
    const found = resources.filter((group) => group !== null);
    return scimResponse(
      c.json(
        {
          schemas: [SCIM_LIST_SCHEMA],
          totalResults: total?.totalResults ?? 0,
          startIndex,
          itemsPerPage: found.length,
          Resources: found,
        },
        200,
      ),
    );
  })
  .openapi(groupReadRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const group = await readScimGroup(
      authority.connectionId,
      c.req.valid("param").id,
    );
    return group
      ? scimResponse(c.json(group as never, 200))
      : scimResponse(c.json(scimErrorBody(404, "Resource not found"), 404));
  })
  .openapi(groupCreateRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const input = parseScimGroupResource(c.req.valid("json"));
    if (!input)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM group resource"), 400),
      );
    try {
      const id = await writeScimGroup({
        authority,
        connectionId: authority.connectionId,
        createOnly: true,
        ...input,
      });
      if (!id)
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      const resource = await readScimGroup(authority.connectionId, id);
      return resource
        ? scimResponse(c.json(resource as never, 201))
        : scimResponse(
            c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
          );
    } catch (error) {
      if (error instanceof ScimGroupWriteError) {
        if (error.status === 400)
          return scimResponse(
            c.json(scimErrorBody(400, "Invalid SCIM group resource"), 400),
          );
        if (error.status === 409)
          return scimResponse(
            c.json(
              scimErrorBody(409, "Resource already exists", "uniqueness"),
              409,
            ),
          );
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      }
      if (isUniqueViolation(error, SCIM_GROUP_UNIQUE_CONSTRAINTS))
        return scimResponse(
          c.json(
            scimErrorBody(409, "Resource already exists", "uniqueness"),
            409,
          ),
        );
      throw error;
    }
  })
  .openapi(groupReplaceRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const input = parseScimGroupResource(c.req.valid("json"));
    if (!input)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM group resource"), 400),
      );
    try {
      const groupId = await writeScimGroup({
        authority,
        connectionId: authority.connectionId,
        groupId: id,
        ...input,
      });
      if (!groupId)
        return scimResponse(
          c.json(scimErrorBody(404, "Resource not found"), 404),
        );
      const resource = await readScimGroup(authority.connectionId, groupId);
      return resource
        ? scimResponse(c.json(resource as never, 200))
        : scimResponse(c.json(scimErrorBody(404, "Resource not found"), 404));
    } catch (error) {
      if (error instanceof ScimGroupWriteError) {
        if (error.status === 404)
          return scimResponse(
            c.json(scimErrorBody(404, "Resource not found"), 404),
          );
        if (error.status === 400)
          return scimResponse(
            c.json(scimErrorBody(400, "Invalid SCIM group resource"), 400),
          );
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      }
      throw error;
    }
  })
  .openapi(groupPatchRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const current = await readScimGroup(authority.connectionId, id);
    if (!current)
      return scimResponse(
        c.json(scimErrorBody(404, "Resource not found"), 404),
      );
    const operations = parseScimGroupPatch(c.req.valid("json"));
    if (!operations)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM group patch"), 400),
      );
    const initial = applyScimGroupPatch(operations, {
      displayName: current.displayName,
      active: current.active,
      memberIds: current.members.map((member) => member.value),
    });
    if (!initial)
      return scimResponse(
        c.json(scimErrorBody(400, "Invalid SCIM group patch"), 400),
      );
    try {
      const groupId = await writeScimGroup({
        authority,
        connectionId: authority.connectionId,
        groupId: id,
        externalId: current.externalId,
        displayName: initial.displayName,
        active: initial.active,
        memberIds: initial.memberIds,
        // Re-applied on the row read after the group lock, so a concurrent PATCH is never lost.
        patch: (locked) => applyScimGroupPatch(operations, locked),
      });
      const resource = groupId
        ? await readScimGroup(authority.connectionId, groupId)
        : null;
      return resource
        ? scimResponse(c.json(resource as never, 200))
        : scimResponse(c.json(scimErrorBody(404, "Resource not found"), 404));
    } catch (error) {
      if (error instanceof ScimGroupWriteError) {
        if (error.status === 404)
          return scimResponse(
            c.json(scimErrorBody(404, "Resource not found"), 404),
          );
        if (error.status === 400)
          return scimResponse(
            c.json(scimErrorBody(400, "Invalid SCIM group patch"), 400),
          );
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      }
      throw error;
    }
  })
  .openapi(groupDeleteRoute, async (c) => {
    const authority = c.get("scimAuthority");
    if (!authority.allowedResources.includes("groups"))
      return scimResponse(
        c.json(
          scimErrorBody(403, "Resource is not allowed for this connection"),
          403,
        ),
      );
    const { id } = c.req.valid("param");
    const current = await readScimGroup(authority.connectionId, id);
    if (!current)
      return scimResponse(
        c.json(scimErrorBody(404, "Resource not found"), 404),
      );
    try {
      await writeScimGroup({
        authority,
        connectionId: authority.connectionId,
        groupId: id,
        externalId: current.externalId,
        displayName: current.displayName,
        active: false,
        memberIds: [],
      });
      return scimResponse(c.body(null, 204));
    } catch (error) {
      if (error instanceof ScimGroupWriteError) {
        if (error.status === 404)
          return scimResponse(
            c.json(scimErrorBody(404, "Resource not found"), 404),
          );
        return scimResponse(
          c.json(scimErrorBody(503, "SCIM configuration unavailable"), 503),
        );
      }
      throw error;
    }
  })
  .openapi(serviceProviderConfigRoute, (c) => {
    c.header("Content-Type", "application/scim+json; charset=utf-8");
    c.header("Cache-Control", "no-store");
    const response = c.json(
      {
        schemas: [
          "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
        ],
        patch: { supported: true },
        bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
        filter: { supported: true, maxResults: 100 },
        changePassword: { supported: false },
        sort: { supported: false },
        etag: { supported: false },
        authenticationSchemes: [
          {
            type: "oauthbearertoken",
            name: "Bearer Token",
            description: "Per-connection SCIM bearer token",
            specUri: "https://www.rfc-editor.org/rfc/rfc6750",
            primary: true,
          },
        ],
      },
      200,
    );
    response.headers.set(
      "Content-Type",
      "application/scim+json; charset=utf-8",
    );
    return response;
  })
  .openapi(resourceTypesRoute, (c) => {
    const resources = [
      {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
        id: "User",
        name: "User",
        endpoint: "/Users",
        schema: "urn:ietf:params:scim:schemas:core:2.0:User",
        meta: { resourceType: "ResourceType" },
      },
      {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
        id: "Group",
        name: "Group",
        endpoint: "/Groups",
        schema: "urn:ietf:params:scim:schemas:core:2.0:Group",
        meta: { resourceType: "ResourceType" },
      },
    ];
    c.header("Content-Type", "application/scim+json; charset=utf-8");
    c.header("Cache-Control", "no-store");
    const response = c.json(
      {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        totalResults: resources.length,
        startIndex: 1,
        itemsPerPage: resources.length,
        Resources: resources,
      },
      200,
    );
    response.headers.set(
      "Content-Type",
      "application/scim+json; charset=utf-8",
    );
    return response;
  })
  .openapi(schemasRoute, (c) => {
    const resources = [
      {
        id: "urn:ietf:params:scim:schemas:core:2.0:User",
        name: "User",
        description: "SCIM user resource",
        attributes: [],
        meta: { resourceType: "Schema" },
      },
      {
        id: "urn:ietf:params:scim:schemas:core:2.0:Group",
        name: "Group",
        description: "SCIM group resource",
        attributes: [],
        meta: { resourceType: "Schema" },
      },
    ];
    c.header("Content-Type", "application/scim+json; charset=utf-8");
    c.header("Cache-Control", "no-store");
    const response = c.json(
      {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        totalResults: resources.length,
        startIndex: 1,
        itemsPerPage: resources.length,
        Resources: resources,
      },
      200,
    );
    response.headers.set(
      "Content-Type",
      "application/scim+json; charset=utf-8",
    );
    return response;
  });
