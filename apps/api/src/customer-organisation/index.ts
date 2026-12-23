import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  type OrganisationProfile,
  organisationProfileResponseSchema,
} from "../instance/organisation-lifecycle";
import { getActiveStaffPerson } from "../instance/users/repository";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  jsonResponse,
  z,
} from "../openapi";
import { ensurePolicyRequestId } from "../permissions/shadow-context";
import { requireSessionOnly } from "../utils/require-session-only";
import { requireWorkspaceCapability } from "../utils/require-workspace-capability";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import {
  revalidateCreateCustomerOrganisationReplay,
  revalidatePatchCustomerOrganisationReplay,
  revalidateSuspendCustomerOrganisationReplay,
  revalidateUnsuspendCustomerOrganisationReplay,
} from "./replay";
import {
  createCustomerOrganisationBody,
  customerOrganisationStatusBody,
  patchCustomerOrganisationBody,
} from "./schema";
import { readOrganisationManagerSettings } from "./settings.repository";
import {
  readOrganisationManagementFacts,
  readReachedOrganisationProfiles,
} from "./workspace.repository";
import {
  createWorkspaceOrganisation,
  patchWorkspaceOrganisation,
  setWorkspaceOrganisationStatus,
  type WorkspaceActor,
} from "./workspace-service";

/**
 * Workspace-managed customer organisations. Only `name`, `key` and `defaultCustomerVisibility`
 * are accepted (strict bodies: any other key is a 400, never silently ignored). Contacts go
 * through the existing customer invitation routes under `member:invite`.
 */

type Vars = BaseVariables & { workspaceId: string };

const manage = [
  requireSessionOnly(),
  workspaceAccess.fromParam("workspaceId"),
  requireWorkspaceCapability("organisation:manage"),
] as const;

const manageRemoteMcpOAuth = [
  requireSessionOnly({ allowRemoteMcpOAuth: true }),
  workspaceAccess.fromParam("workspaceId"),
  requireWorkspaceCapability("organisation:manage"),
] as const;

async function noStoreHeader(c: Context, next: Next) {
  c.header("Cache-Control", "no-store");
  await next();
}

const workspaceParam = z.object({ workspaceId: z.string().min(1).max(128) });
const organisationParam = workspaceParam.extend({
  id: z.string().min(1).max(128),
});

const errorSchema = z.object({ message: z.string() });
const conflictSchema = z.union([
  z.object({
    message: z.literal("organisation_profile_conflict"),
    profileEtag: z.string(),
  }),
  z.object({ message: z.literal("key_unavailable") }),
]);
/**
 * What a workspace actor gets back from a write: the three editable fields, the portal switch and
 * the ETag. Never domains, quota or project defaults: the profile carries every workspace's
 * defaults, and the organisation row is shared across tenants.
 */
const workspaceProfileSchema = organisationProfileResponseSchema
  .pick({
    id: true,
    key: true,
    name: true,
    active: true,
    portalAccess: true,
    defaultCustomerVisibility: true,
    profileEtag: true,
  })
  .strict();
const profileEnvelope = z.object({ data: workspaceProfileSchema });
const workspaceView = (profile: OrganisationProfile) =>
  workspaceProfileSchema.parse({
    id: profile.id,
    key: profile.key,
    name: profile.name,
    active: profile.active,
    portalAccess: profile.portalAccess,
    defaultCustomerVisibility: profile.defaultCustomerVisibility,
    profileEtag: profile.profileEtag,
  });
const managedOrganisationSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    key: z.string(),
    status: z.enum(["active", "suspended"]),
    defaultCustomerVisibility: z.enum(["private", "organisation"]),
    profileEtag: z.string(),
    portalAccess: z.boolean(),
    createdByWorkspace: z.boolean(),
    editable: z.boolean(),
    identityManaged: z.boolean(),
    projectCount: z.number().int(),
    customerCount: z.number().int(),
  })
  .strict();
const managedListSchema = z.object({
  organisations: z.array(managedOrganisationSchema),
  /** The instance switch, so the page offers Create only while the server would accept it. */
  createEnabled: z.boolean(),
});

const tag = "Customer organisations";
const writeResponses = {
  400: jsonResponse("Invalid request", errorSchema),
  403: jsonResponse("Forbidden", errorSchema),
  404: jsonResponse("Organisation not found", errorSchema),
  409: jsonResponse(
    "Organisation profile changed, or the key is unavailable",
    conflictSchema,
  ),
};

const listRoute = createRoute({
  method: "get",
  path: "/workspace/{workspaceId}/customer-organisations/manage",
  operationId: "listManagedCustomerOrganisations",
  tags: [tag],
  summary: "List the customer organisations this workspace may manage",
  description:
    "Organisations the workspace created, serves, or holds a published catalogue assignment " +
    "for, including suspended ones. `editable` is true only for organisations created here " +
    "that no other workspace serves. Counts cover this workspace's projects only.",
  middleware: [noStoreHeader, ...manage] as const,
  request: { params: workspaceParam },
  responses: {
    200: jsonResponse("Organisations", managedListSchema),
    403: jsonResponse("Missing organisation:manage", errorSchema),
  },
});

const createOrganisationRoute = createRoute({
  method: "post",
  path: "/workspace/{workspaceId}/customer-organisations",
  operationId: "createWorkspaceCustomerOrganisation",
  tags: [tag],
  summary: "Create a customer organisation owned by this workspace",
  middleware: [
    noStoreHeader,
    ...manageRemoteMcpOAuth,
    revalidateCreateCustomerOrganisationReplay,
  ] as const,
  request: {
    params: workspaceParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: createCustomerOrganisationBody },
      },
    },
  },
  responses: {
    201: jsonResponse("Created organisation", profileEnvelope),
    429: jsonResponse("Too many organisations created recently", errorSchema),
    ...writeResponses,
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/workspace/{workspaceId}/customer-organisations/{id}",
  operationId: "updateWorkspaceCustomerOrganisation",
  tags: [tag],
  summary: "Edit a customer organisation this workspace created",
  middleware: [
    noStoreHeader,
    ...manageRemoteMcpOAuth,
    revalidatePatchCustomerOrganisationReplay,
  ] as const,
  request: {
    params: organisationParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: patchCustomerOrganisationBody },
      },
    },
  },
  responses: {
    200: jsonResponse("Updated organisation", profileEnvelope),
    ...writeResponses,
  },
});

function statusRoute(action: "suspend" | "unsuspend") {
  return createRoute({
    method: "post",
    path: `/workspace/{workspaceId}/customer-organisations/{id}/${action}`,
    operationId: `${action}WorkspaceCustomerOrganisation`,
    tags: [tag],
    summary: `${action === "suspend" ? "Suspend" : "Unsuspend"} a customer organisation this workspace created`,
    middleware: [
      noStoreHeader,
      ...manage,
      action === "suspend"
        ? revalidateSuspendCustomerOrganisationReplay
        : revalidateUnsuspendCustomerOrganisationReplay,
    ] as const,
    request: {
      params: organisationParam,
      body: {
        required: true,
        content: {
          "application/json": { schema: customerOrganisationStatusBody },
        },
      },
    },
    responses: {
      200: jsonResponse("Updated organisation", profileEnvelope),
      ...writeResponses,
    },
  });
}
const suspendRoute = statusRoute("suspend");
const unsuspendRoute = statusRoute("unsuspend");

/** The calling person, as the admin routes require: an active staff row. */
async function actorOf(c: Context) {
  const userId = c.get("userId") as string;
  const [person] = await getActiveStaffPerson(userId);
  if (!person) throw new HTTPException(403, { message: "Forbidden" });
  const apiKey = c.get("apiKey");
  const actor: WorkspaceActor = {
    kind: "workspace",
    userId,
    workspaceId: c.get("workspaceId") as string,
    actorType: apiKey ? "api_key" : "person",
    apiKeyId: apiKey?.id ?? null,
  };
  return { actor, personId: person.id };
}

const traceOf = (c: Context) => ensurePolicyRequestId(c);

const conflictBody = (profileEtag: string) => ({
  message: "organisation_profile_conflict" as const,
  profileEtag,
});

const keyUnavailableBody = { message: "key_unavailable" as const };
const adminOnly = () =>
  new HTTPException(403, { message: "managed_by_instance_admin" });
const notFound = () =>
  new HTTPException(404, { message: "Organisation not found" });

const customerOrganisation = apiRouter<Vars>()
  .openapi(listRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const profiles = await readReachedOrganisationProfiles(workspaceId);
    const facts = await readOrganisationManagementFacts(
      db,
      workspaceId,
      profiles.map((profile) => profile.id),
    );
    const settings = await readOrganisationManagerSettings(db);
    return c.json(
      {
        createEnabled: settings.mayCreate,
        organisations: profiles.map((profile) => {
          const fact = facts.get(profile.id);
          const createdByWorkspace = fact?.createdByWorkspace ?? false;
          return {
            id: profile.id,
            name: profile.name,
            key: profile.key,
            status: profile.active
              ? ("active" as const)
              : ("suspended" as const),
            defaultCustomerVisibility: profile.defaultCustomerVisibility,
            profileEtag: profile.profileEtag,
            portalAccess: profile.portalAccess,
            createdByWorkspace,
            editable: createdByWorkspace && !(fact?.shared ?? true),
            identityManaged: fact?.identityManaged ?? false,
            projectCount: fact?.projectCount ?? 0,
            customerCount: fact?.customerCount ?? 0,
          };
        }),
      },
      200,
    );
  })
  .openapi(createOrganisationRoute, async (c) => {
    const body = c.req.valid("json");
    const { actor, personId } = await actorOf(c);
    const result = await createWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      body,
      traceId: traceOf(c),
    });
    switch (result.kind) {
      case "disabled":
        throw new HTTPException(403, {
          message: "workspace_organisation_create_disabled",
        });
      case "cap_reached":
        throw new HTTPException(403, { message: "organisation_cap_reached" });
      case "rate_limited":
        throw new HTTPException(429, {
          message: "organisation_create_rate_limited",
        });
      case "key_unavailable":
        return c.json(keyUnavailableBody, 409);
      case "created":
        return c.json({ data: workspaceView(result.profile) }, 201);
    }
  })
  .openapi(patchRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const { actor, personId } = await actorOf(c);
    const result = await patchWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      id,
      body,
      traceId: traceOf(c),
    });
    switch (result.kind) {
      case "not_found":
        throw notFound();
      case "shared":
        throw adminOnly();
      case "key_unavailable":
        return c.json(keyUnavailableBody, 409);
      case "conflict":
        return c.json(conflictBody(result.profileEtag), 409);
      case "updated":
        return c.json({ data: workspaceView(result.profile) }, 200);
    }
  })
  .openapi(suspendRoute, async (c) => {
    const result = await runStatus(
      c,
      c.req.valid("param").id,
      c.req.valid("json").expectedProfileEtag,
      "suspend",
    );
    return result.kind === "conflict"
      ? c.json(conflictBody(result.profileEtag), 409)
      : c.json({ data: workspaceView(result.profile) }, 200);
  })
  .openapi(unsuspendRoute, async (c) => {
    const result = await runStatus(
      c,
      c.req.valid("param").id,
      c.req.valid("json").expectedProfileEtag,
      "unsuspend",
    );
    return result.kind === "conflict"
      ? c.json(conflictBody(result.profileEtag), 409)
      : c.json({ data: workspaceView(result.profile) }, 200);
  });

/** Runs the status writer and maps the refusals; returns only `updated` or `conflict`. */
async function runStatus(
  c: Context,
  id: string,
  expectedProfileEtag: string,
  action: "suspend" | "unsuspend",
) {
  const { actor } = await actorOf(c);
  const result = await setWorkspaceOrganisationStatus({
    actor,
    id,
    action,
    expectedProfileEtag,
    traceId: traceOf(c),
  });
  if (result.kind === "not_found") throw notFound();
  if (result.kind === "shared") throw adminOnly();
  return result;
}

export default customerOrganisation;
