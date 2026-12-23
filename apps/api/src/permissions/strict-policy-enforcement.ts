import {
  evaluatePolicy,
  instanceScope,
  isCapabilityPolicy,
  isResolvedScope,
  isSelfPolicy,
  NO_PERSON_PARAMETER,
  NO_SINGLE_RESOURCE,
  normaliseRouteKey,
  organisationScopeFromRequest,
  organisationScopeFromRow,
  type PolicyContext,
  type PolicyDecision,
  type ProjectReachFacts,
  projectScopeFromRequest,
  projectScopeFromRow,
  type ResolvedIdentity,
  type ResolvedScope,
  reaches,
  workItemScopeFromRow,
  workspaceScopeFromRequest,
  workspaceScopeFromRow,
} from "@taskdesk/permissions";
import { and, eq } from "drizzle-orm";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import { findAssetWorkspaceScope } from "../asset/repository";
import { hasElevatedEnforcementClassification } from "../auth/elevated-enforcement";
import db, { schema } from "../database";
import { timeEntryTable } from "../database/schema-p5-time";
import type { RegisteredHttpRoute } from "../observability/metrics.js";
import {
  policyRegistry,
  selectSettingsHistoryPolicy,
} from "../policy-registry";
import {
  loadProjectAncestorIdsFor,
  loadProjectOwnerTeamIdFor,
} from "../project/hierarchy.repository";
import { rejectNulByte } from "../utils/reject-nul-byte";
import { isRemoteMcpOAuthRequest } from "../utils/require-session-only";
import { enforcedPolicySources } from "./enforcement-config";
import {
  type AuthenticatedApiKey,
  resolveRequestIdentity,
} from "./resolve-request-identity";
import {
  ensurePolicyRequestId,
  setStrictPolicyWitness,
} from "./shadow-context";
import { attributedMatchedRoute } from "./shadow-middleware";

type RuntimeContext = Context;
type RegisteredRoute = {
  readonly method: unknown;
  readonly path: unknown;
  readonly terminalHandler?: unknown;
};

type ScopeEvidence = {
  readonly workspaceId?: string;
  readonly workspaceIdSource?: "row" | "request";
  readonly reachWorkspaceId?: string;
  readonly projectId?: string;
  readonly projectIdFromRequest?: string;
  readonly workItemId?: string;
  readonly organisationId?: string;
  readonly organisationIdSource?: "row" | "request";
  readonly row?: PolicyContext["row"];
  readonly portalPredicateSatisfied?: boolean;
  readonly resource?:
    | "project"
    | "task"
    | "label"
    | "timeEntry"
    | "activity"
    | "comment"
    | "column"
    | "workflowRule"
    | "workflow"
    | "workflowVersion"
    | "work_item";
};

function isModernWorkItemResource(
  resource: ScopeEvidence["resource"],
): boolean {
  return (
    resource === "work_item" ||
    resource === "comment" ||
    resource === "timeEntry" ||
    resource === "activity" ||
    resource === "label" ||
    resource === "column" ||
    resource === "workflowRule" ||
    resource === "workflow" ||
    resource === "workflowVersion"
  );
}

function refuse(status: 401 | 403 | 404 | 500): never {
  const message =
    status === 401
      ? "Unauthorized"
      : status === 403
        ? "Forbidden"
        : status === 404
          ? "Not found"
          : "Internal Server Error";
  throw new HTTPException(status, { message });
}

async function identityFor(
  c: RuntimeContext,
): Promise<ResolvedIdentity | null> {
  const userId = c.get("userId") as string | undefined;
  const apiKey = c.get("apiKey") as AuthenticatedApiKey | undefined;
  // A workspace service key (AK-7) has no user id by design; its principal is the key itself.
  if (!userId && !apiKey?.service) return null;
  const session = c.get("session") as
    | { id?: string; impersonatedBy?: string | null }
    | null
    | undefined;
  return resolveRequestIdentity({
    userId: userId ?? "",
    apiKey,
    impersonatedBy: session?.impersonatedBy,
  });
}

function readEvidence(c: RuntimeContext): ScopeEvidence {
  return {
    workspaceId: c.get("workspaceId") as string | undefined,
    workspaceIdSource: c.get("workspaceIdSource") as
      | "row"
      | "request"
      | undefined,
    projectId: c.get("projectId") as string | undefined,
    projectIdFromRequest: c.get("projectIdFromRequest") as string | undefined,
    workItemId: c.get("workItemId") as string | undefined,
    organisationId: c.get("policyOrganisationId") as string | undefined,
    organisationIdSource: c.get("policyOrganisationIdSource") as
      | "row"
      | "request"
      | undefined,
    row: c.get("policyRowFacts") as PolicyContext["row"] | undefined,
    portalPredicateSatisfied: c.get("portalPredicateSatisfied") as
      | boolean
      | undefined,
    resource: c.get("policyScopeResource") as ScopeEvidence["resource"],
  };
}

function resolveCapabilityScope(
  policy: Extract<
    ReturnType<typeof policyRegistry.get> extends infer E
      ? E extends { policy: infer P }
        ? P
        : never
      : never,
    { readonly capability: string }
  >,
  evidence: ScopeEvidence,
): ResolvedScope | null {
  if (policy.scope === "instance") return instanceScope();

  if (policy.scope === "workspace") {
    if (!evidence.workspaceId) return null;
    if (policy.scopeSource === "row") {
      return evidence.workspaceIdSource === "row"
        ? workspaceScopeFromRow({ workspaceId: evidence.workspaceId })
        : null;
    }
    return evidence.workspaceIdSource === "request"
      ? workspaceScopeFromRequest({ workspaceId: evidence.workspaceId })
      : null;
  }

  if (policy.scope === "project") {
    if (!evidence.workspaceId) return null;
    if (policy.scopeSource === "request") {
      return evidence.projectIdFromRequest
        ? projectScopeFromRequest({
            projectId: evidence.projectIdFromRequest,
            workspaceId: evidence.workspaceId,
          })
        : null;
    }
    return evidence.projectId &&
      evidence.workspaceIdSource === "row" &&
      evidence.resource === "project"
      ? projectScopeFromRow({
          projectId: evidence.projectId,
          workspaceId: evidence.workspaceId,
        })
      : null;
  }

  if (policy.scope === "work_item") {
    if (
      policy.scopeSource !== "row" ||
      evidence.workspaceIdSource !== "row" ||
      !evidence.workItemId ||
      !evidence.projectId ||
      !evidence.workspaceId
    ) {
      return null;
    }
    return workItemScopeFromRow({
      workItemId: evidence.workItemId,
      projectId: evidence.projectId,
      workspaceId: evidence.workspaceId,
    });
  }

  if (policy.scope === "organisation") {
    if (!evidence.organisationId) return null;
    if (policy.scopeSource === "row") {
      return evidence.organisationIdSource === "row"
        ? organisationScopeFromRow({ organisationId: evidence.organisationId })
        : null;
    }
    return evidence.organisationIdSource === "request"
      ? organisationScopeFromRequest({
          organisationId: evidence.organisationId,
        })
      : null;
  }

  return null;
}

function workspaceReach(
  identity: ResolvedIdentity,
  workspaceId: string,
): boolean {
  if (identity.reach.kind === "all") return true;
  if (identity.reach.kind === "organisation") return false;
  if (
    identity.reach.kind === "membership_with_workspaces" &&
    identity.reach.workspaceIds.includes(workspaceId)
  ) {
    return true;
  }
  return identity.memberships.some(
    (membership) =>
      membership.scope === "workspace" && membership.scopeId === workspaceId,
  );
}

async function projectReach(
  c: RuntimeContext,
  identity: ResolvedIdentity,
  evidence: ScopeEvidence,
  policyScope: "project" | "work_item",
): Promise<boolean> {
  const projectId =
    policyScope === "project"
      ? (evidence.projectIdFromRequest ?? evidence.projectId)
      : evidence.projectId;
  if (!projectId || !evidence.workspaceId) refuse(500);

  const [project] = await db
    .select({
      id: schema.projectTable.id,
      workspaceId: schema.projectTable.workspaceId,
      organisationId: schema.workspaceTable.organisationId,
    })
    .from(schema.projectTable)
    .innerJoin(
      schema.workspaceTable,
      eq(schema.workspaceTable.id, schema.projectTable.workspaceId),
    )
    .where(eq(schema.projectTable.id, projectId))
    .limit(1);
  if (!project) refuse(404);
  if (
    project.workspaceId !== evidence.workspaceId ||
    (policyScope === "project" &&
      evidence.projectIdFromRequest &&
      evidence.projectIdFromRequest !== project.id)
  ) {
    refuse(500);
  }

  let visibleToPersonIds: string[] | null = null;
  if (policyScope === "work_item") {
    if (!evidence.workItemId) refuse(500);
    if (evidence.resource === "task") {
      const [task] = await db
        .select({
          id: schema.taskTable.id,
          projectId: schema.taskTable.projectId,
        })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, evidence.workItemId))
        .limit(1);
      if (!task || task.projectId !== project.id) refuse(500);
    } else if (isModernWorkItemResource(evidence.resource)) {
      const [workItem] = await db
        .select({
          id: schema.workItemTable.id,
          projectId: schema.workItemTable.projectId,
          workspaceId: schema.workItemTable.workspaceId,
          requesterId: schema.workItemTable.requesterId,
          customerVisibility: schema.workItemTable.customerVisibility,
        })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, evidence.workItemId))
        .limit(1);
      if (!workItem) refuse(404);
      if (
        workItem.projectId !== project.id ||
        workItem.workspaceId !== project.workspaceId
      ) {
        refuse(500);
      }
      if (
        workItem.customerVisibility !== "private" &&
        workItem.customerVisibility !== "organisation"
      ) {
        refuse(500);
      }
      // Customer privacy is an audience boundary, not a staff visibility filter.
      // Staff with project reach must still be able to handle private submissions;
      // only customer identities are limited to the requester and participants.
      if (
        identity.side === "customer" &&
        workItem.customerVisibility === "private"
      ) {
        const watchers = await db
          .select({ personId: schema.watcherTable.personId })
          .from(schema.watcherTable)
          .where(eq(schema.watcherTable.workItemId, workItem.id));
        visibleToPersonIds = [
          ...new Set([
            ...(workItem.requesterId ? [workItem.requesterId] : []),
            ...watchers.map((watcher) => watcher.personId),
          ]),
        ];
      }
    } else {
      // A row scope without a resource marker cannot establish which persisted table owns
      // the route ID. Never guess the modern work-item table from an absent marker.
      refuse(500);
    }
  }

  const facts: ProjectReachFacts = {
    projectId: project.id,
    workspaceId: project.workspaceId,
    organisationId: project.organisationId,
    ancestorProjectIds: await loadProjectAncestorIdsFor(
      c,
      db,
      identity,
      project.workspaceId,
      project.id,
    ),
    ownerTeamId: await loadProjectOwnerTeamIdFor(
      db,
      identity,
      project.workspaceId,
      project.id,
    ),
    ...(visibleToPersonIds === null ? {} : { visibleToPersonIds }),
  };
  return reaches(identity, facts);
}

/** Re-read route-owned rows from persisted IDs before constructing evaluator targets. */
async function loadAuthoritativeEvidence(
  c: RuntimeContext,
  entry: NonNullable<ReturnType<typeof policyRegistry.get>>,
  initial: ScopeEvidence,
): Promise<ScopeEvidence> {
  const policy = entry.policy;
  if (entry.kind !== "capability" || !isCapabilityPolicy(policy)) {
    return initial;
  }

  let evidence = initial;
  if (
    entry.source === "apps/api/src/asset/policy.ts" &&
    policy.scope === "workspace" &&
    policy.scopeSource === "row"
  ) {
    const assetId = c.req.param("id");
    if (!assetId) refuse(404);
    rejectNulByte(assetId, "Asset id");
    const asset = await findAssetWorkspaceScope(assetId);
    if (!asset) refuse(404);
    evidence = {
      ...evidence,
      workspaceId: asset.workspaceId,
      workspaceIdSource: "row",
      reachWorkspaceId: asset.projectWorkspaceId,
    };
  }
  if (policy.scope === "workspace" && policy.scopeSource === "row") {
    if (!evidence.workspaceId) refuse(500);
    if (evidence.workspaceIdSource === "request") {
      // A path/query/body id is not row evidence by itself. The workspace
      // access middleware has already applied the route's native reach check;
      // load the exact addressed workspace before the strict terminal boundary
      // so the evaluator can use the policy's declared row provenance. This
      // also preserves the compound detail route's existing 404 for a missing
      // workspace without allowing a request id to masquerade as a loaded row.
      const [workspace] = await db
        .select({ id: schema.workspaceTable.id })
        .from(schema.workspaceTable)
        .where(eq(schema.workspaceTable.id, evidence.workspaceId))
        .limit(1);
      if (!workspace) refuse(404);
      evidence = {
        ...evidence,
        workspaceId: workspace.id,
        workspaceIdSource: "row",
      };
    } else if (evidence.workspaceIdSource !== "row") {
      refuse(500);
    }
  }
  if (policy.scope === "work_item") {
    if (
      policy.scopeSource !== "row" ||
      evidence.workspaceIdSource !== "row" ||
      !evidence.workItemId ||
      !evidence.workspaceId
    ) {
      refuse(500);
    }
    if (evidence.resource === "task") {
      const [task] = await db
        .select({
          id: schema.taskTable.id,
          projectId: schema.taskTable.projectId,
          workspaceId: schema.projectTable.workspaceId,
          assigneeId: schema.taskTable.userId,
        })
        .from(schema.taskTable)
        .innerJoin(
          schema.projectTable,
          eq(schema.projectTable.id, schema.taskTable.projectId),
        )
        .where(eq(schema.taskTable.id, evidence.workItemId))
        .limit(1);
      if (!task || task.workspaceId !== evidence.workspaceId) refuse(500);
      evidence = {
        ...evidence,
        projectId: task.projectId,
        row: {
          ...evidence.row,
          assigneeId: task.assigneeId,
        },
      };
    } else if (isModernWorkItemResource(evidence.resource)) {
      const [workItem] = await db
        .select({
          id: schema.workItemTable.id,
          projectId: schema.workItemTable.projectId,
          workspaceId: schema.workItemTable.workspaceId,
          assigneeId: schema.workItemTable.assigneeId,
          requesterId: schema.workItemTable.requesterId,
        })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, evidence.workItemId))
        .limit(1);
      if (
        !workItem ||
        workItem.workspaceId !== evidence.workspaceId ||
        (evidence.projectId && evidence.projectId !== workItem.projectId)
      ) {
        refuse(500);
      }
      evidence = {
        ...evidence,
        projectId: workItem.projectId,
        row: {
          ...evidence.row,
          assigneeId: workItem.assigneeId,
          requesterId: workItem.requesterId,
        },
      };
    } else {
      refuse(500);
    }
  }

  if (
    policy.orOwner &&
    policy.orOwner.predicate === "row.person_id === identity.personId" &&
    entry.source === "apps/api/src/time-tracking/policy.ts"
  ) {
    // P5 time and cost: the entry's own person, re-read from the persisted id like the comment
    // author below. A row in another workspace than the one the middleware resolved is refused.
    const entryId = c.req.param("id");
    if (!entryId) refuse(500);
    const [timeEntry] = await db
      .select({
        personId: timeEntryTable.personId,
        workspaceId: timeEntryTable.workspaceId,
      })
      .from(timeEntryTable)
      .where(eq(timeEntryTable.id, entryId))
      .limit(1);
    if (!timeEntry || timeEntry.workspaceId !== evidence.workspaceId)
      refuse(404);
    evidence = {
      ...evidence,
      row: { ...evidence.row, personId: timeEntry.personId },
    };
  } else if (
    policy.orOwner?.predicate === "row.person_id === identity.personId" &&
    entry.source === "apps/api/src/time-entry/policy.ts"
  ) {
    // The legacy table owns entries by better-auth user_id. Map its persisted owner to
    // person.id for the retained predicate, independently of the route middleware's facts.
    const entryId = c.req.param("id");
    if (!entryId) refuse(500);
    const [legacyEntry] = await db
      .select({
        workspaceId: schema.projectTable.workspaceId,
        projectId: schema.projectTable.id,
        personId: schema.personTable.id,
      })
      .from(schema.taskTimeEntryTable)
      .innerJoin(
        schema.taskTable,
        eq(schema.taskTable.id, schema.taskTimeEntryTable.taskId),
      )
      .innerJoin(
        schema.projectTable,
        eq(schema.projectTable.id, schema.taskTable.projectId),
      )
      .leftJoin(
        schema.personTable,
        eq(schema.personTable.userId, schema.taskTimeEntryTable.userId),
      )
      .where(eq(schema.taskTimeEntryTable.id, entryId))
      .limit(1);
    if (
      !legacyEntry ||
      legacyEntry.workspaceId !== evidence.workspaceId ||
      legacyEntry.projectId !== evidence.projectId
    )
      refuse(404);
    evidence = {
      ...evidence,
      row: { ...evidence.row, personId: legacyEntry.personId },
    };
  } else if (policy.orOwner) {
    if (policy.orOwner.predicate === "row.person_id === identity.personId") {
      const commentId = c.req.param("id");
      if (!commentId) refuse(500);
      const [comment] = await db
        .select({
          id: schema.commentTable.id,
          personId: schema.commentTable.authorId,
          workspaceId: schema.commentTable.workspaceId,
          workItemId: schema.commentTable.workItemId,
        })
        .from(schema.commentTable)
        .where(eq(schema.commentTable.id, commentId))
        .limit(1);
      if (
        !comment ||
        comment.workspaceId !== evidence.workspaceId ||
        comment.workItemId !== evidence.workItemId
      ) {
        refuse(500);
      }
      evidence = {
        ...evidence,
        row: { ...evidence.row, personId: comment.personId },
      };
    }
  }

  return evidence;
}

async function buildContext(
  c: RuntimeContext,
  entry: NonNullable<ReturnType<typeof policyRegistry.get>>,
  identity: ResolvedIdentity | null,
): Promise<PolicyContext> {
  const { policy } = entry;
  if (entry.kind === "public" || entry.kind === "delegated") {
    return {
      identity,
      target: {},
      remoteMcpOAuth: isRemoteMcpOAuthRequest(c),
    };
  }
  if (!identity) refuse(401);

  const evidence = await loadAuthoritativeEvidence(c, entry, readEvidence(c));
  if (entry.kind === "self") {
    if (!isSelfPolicy(policy)) refuse(500);
    const personParam = policy.personParam;
    let workspaceMembership: boolean | undefined;
    if (policy.workspaceMembership === true) {
      if (!evidence.workspaceId) refuse(500);
      const rows = await db
        .select({ userId: schema.workspaceUserTable.userId })
        .from(schema.workspaceUserTable)
        .innerJoin(
          schema.workspaceTable,
          eq(schema.workspaceTable.id, schema.workspaceUserTable.workspaceId),
        )
        .where(
          and(
            eq(schema.workspaceUserTable.userId, c.get("userId") as string),
            eq(schema.workspaceUserTable.workspaceId, evidence.workspaceId),
          ),
        )
        .limit(2);
      workspaceMembership = rows.length === 1;
    }
    return {
      identity,
      target: {},
      remoteMcpOAuth: isRemoteMcpOAuthRequest(c),
      targetPersonId:
        typeof personParam === "string"
          ? (c.req.param(personParam) ?? null)
          : NO_PERSON_PARAMETER,
      ...(workspaceMembership === undefined ? {} : { workspaceMembership }),
    };
  }
  if (entry.kind === "portal") {
    if (typeof evidence.portalPredicateSatisfied !== "boolean") refuse(500);
    return {
      identity,
      target: {},
      remoteMcpOAuth: isRemoteMcpOAuthRequest(c),
      portalPredicateSatisfied: evidence.portalPredicateSatisfied,
    };
  }
  if (!isCapabilityPolicy(policy)) refuse(500);

  const scope = resolveCapabilityScope(policy, evidence);
  if (!scope) refuse(500);

  const reachExempt =
    typeof policy.reach === "object" &&
    policy.reach.exempt === "no_single_resource";
  let inReach: PolicyContext["inReach"];
  if (reachExempt) {
    inReach = NO_SINGLE_RESOURCE;
  } else if (policy.reach === "required") {
    if (policy.scope === "instance") {
      inReach = identity.reach.kind === "all";
    } else if (policy.scope === "organisation") {
      inReach =
        identity.reach.kind === "all" ||
        (identity.reach.kind === "organisation" &&
          identity.reach.ids.includes(evidence.organisationId ?? ""));
    } else if (policy.scope === "workspace") {
      const reachWorkspaceId =
        evidence.reachWorkspaceId ?? evidence.workspaceId;
      inReach = reachWorkspaceId
        ? workspaceReach(identity, reachWorkspaceId)
        : undefined;
    } else if (policy.scope === "project" || policy.scope === "work_item") {
      inReach = await projectReach(c, identity, evidence, policy.scope);
    }
  }

  if (policy.orOwner) {
    const requiredRowField = {
      "row.person_id === identity.personId": evidence.row?.personId,
      "row.created_by === identity.personId": evidence.row?.createdBy,
      "row.requester_id === identity.personId": evidence.row?.requesterId,
      "row.assignee_id === identity.personId": evidence.row?.assigneeId,
    }[policy.orOwner.predicate];
    if (requiredRowField === undefined) refuse(500);
  }

  let body: PolicyContext["body"];
  if (policy.orSelfTarget) {
    let parsed: unknown;
    try {
      parsed = (
        c.req as unknown as { valid: (target: "json") => unknown }
      ).valid("json");
    } catch {
      refuse(500);
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("assigneeId" in parsed) ||
      (typeof parsed.assigneeId !== "string" && parsed.assigneeId !== null)
    ) {
      refuse(500);
    }
    body = { assigneeId: parsed.assigneeId };
  }

  // PR-2/PR-3: the authority check inherits the nearest ancestor's project grant when the
  // caller has none on this project; the same memoised chain feeds the reach check above.
  let ancestorProjectIds: string[] | undefined;
  if (scope.kind === "project" || scope.kind === "work_item") {
    ancestorProjectIds = await loadProjectAncestorIdsFor(
      c,
      db,
      identity,
      scope.workspaceId,
      scope.projectId,
    );
  }

  return {
    identity,
    target: {},
    remoteMcpOAuth: isRemoteMcpOAuthRequest(c),
    scope,
    ...(ancestorProjectIds === undefined ? {} : { ancestorProjectIds }),
    inReach,
    row: evidence.row,
    body,
    now: new Date(),
  };
}

/**
 * Hono's `route()` wraps every handler of a sub-router that has its own `onError` (SCIM does)
 * and keeps the original under this key (hono `COMPOSED_HANDLER`; not a package export).
 * Without unwrapping, such a route never matches its registration and falls back to the
 * sub-router path, which has no policy entry, so every request was refused with 500.
 */
const COMPOSED_HANDLER_KEY = "__COMPOSED_HANDLER";

function unwrapComposedHandler(handler: unknown): unknown {
  let current = handler;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== "function") return current;
    const inner = (current as unknown as Record<string, unknown>)[
      COMPOSED_HANDLER_KEY
    ];
    if (inner === undefined) return current;
    current = inner;
  }
  return current;
}

export function resolveRegisteredRoutePolicy(
  c: Context,
  registeredRoute?: RegisteredRoute,
) {
  const exactRegisteredMatch = registeredRoute?.terminalHandler
    ? (
        matchedRoutes(c) as Array<{
          handler?: unknown;
          method: string;
          path: string;
        }>
      ).find(
        (candidate) =>
          unwrapComposedHandler(candidate.handler) ===
          registeredRoute.terminalHandler,
      )
    : undefined;
  const matched =
    exactRegisteredMatch ??
    (registeredRoute
      ? {
          method:
            typeof registeredRoute.method === "string"
              ? registeredRoute.method
              : Array.isArray(registeredRoute.method) &&
                  registeredRoute.method.includes(c.req.method.toLowerCase())
                ? c.req.method
                : null,
          path:
            typeof registeredRoute.path === "string"
              ? registeredRoute.path
              : Array.isArray(registeredRoute.path) &&
                  typeof registeredRoute.path[0] === "string"
                ? registeredRoute.path[0]
                : null,
        }
      : attributedMatchedRoute(c));
  if (
    matched === null ||
    matched.method === null ||
    typeof matched.path !== "string"
  ) {
    return null;
  }
  const method = matched.method;
  const path = matched.path;
  let routeKey: string;
  try {
    routeKey = normaliseRouteKey(`${method} ${path}`);
  } catch {
    return null;
  }

  const entry =
    routeKey === "GET /api/audit"
      ? selectSettingsHistoryPolicy(
          c.req.query("entity_type") ?? "",
          c.req.query("entity_id"),
          c.get("settingsHistoryScope"),
          {
            workspaceId: c.get("workspaceId"),
            workspaceIdSource: c.get("workspaceIdSource"),
            projectId: c.get("projectId"),
            resource: c.get("policyScopeResource"),
          },
        )
      : policyRegistry.get(routeKey);
  return { matched: { method: method.toUpperCase(), path }, routeKey, entry };
}

/** Run at the endpoint boundary, after route middleware and Zod validators, before handler effects. */
export async function enforceRegisteredPolicy(
  c: Context,
  next: Next,
  registeredRoute?: RegisteredRoute,
) {
  const resolved = resolveRegisteredRoutePolicy(c, registeredRoute);
  if (!resolved?.entry) refuse(500);
  const { routeKey, entry } = resolved;
  const assertElevatedClassification = () => {
    if (
      entry.policy.elevated === true &&
      !hasElevatedEnforcementClassification(routeKey)
    ) {
      refuse(500);
    }
  };
  if (!enforcedPolicySources.has(entry.source)) {
    assertElevatedClassification();
    return next();
  }

  let identity: ResolvedIdentity | null;
  try {
    identity = await identityFor(c as RuntimeContext);
  } catch {
    refuse(500);
  }

  let context: PolicyContext;
  try {
    context = await buildContext(c as RuntimeContext, entry, identity);
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    refuse(500);
  }

  let decision: PolicyDecision;
  try {
    decision = evaluatePolicy(entry.policy, context);
  } catch {
    refuse(500);
  }
  const provenanceValidationResult =
    entry.kind === "public" || entry.kind === "delegated"
      ? "not_applicable"
      : entry.kind === "capability" &&
          isCapabilityPolicy(entry.policy) &&
          (entry.policy.scope === "instance"
            ? isResolvedScope(context.scope) &&
              context.scope.kind === "instance"
            : isResolvedScope(context.scope) &&
              context.scope.kind === entry.policy.scope &&
              !(
                decision.allowed === false &&
                (decision.code === "scope_source_mismatch" ||
                  decision.code === "scope_mismatch")
              ))
        ? "complete"
        : entry.kind === "self" || entry.kind === "portal"
          ? "not_applicable"
          : "failed";
  if (
    (provenanceValidationResult === "complete" ||
      provenanceValidationResult === "not_applicable") &&
    (decision.allowed || decision.status !== 500)
  ) {
    setStrictPolicyWitness(c, {
      requestId: ensurePolicyRequestId(c),
      route: routeKey as RegisteredHttpRoute,
      policySource: entry.source,
      decisionCategory: decision.allowed ? "allowed" : "denied",
      provenanceValidationResult,
    });
  }
  if (!decision.allowed) refuse(decision.status);

  // A policy declaration must resolve to an explicit enforcement classification at runtime.
  // This checks route coverage only: the operation handler still consumes the route/body-bound
  // proof inside its own write transaction.
  assertElevatedClassification();

  // `requiresElevation` is not proof. The protected operation's existing handler must still
  // consume its exact route-bound proof in the same transaction as its mutation.
  return next();
}
