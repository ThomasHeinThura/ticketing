import { type ResolvedIdentity, reaches } from "@taskdesk/permissions";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Context, MiddlewareHandler, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { clientIpForContext } from "../api-key/enforce";
import { appendAuditLog } from "../audit/audit-writer";
import { auditOriginForApiKey } from "../audit/mcp-origin";
import { auditRequestContext } from "../audit/request-context";
import { applyWorkItemFieldValues } from "../custom-field/repository";
import db from "../database";
import {
  membershipTable,
  personTable,
  workItemTable,
} from "../database/schema";
import {
  requireProjectFeature,
  requireWorkspaceFeature,
} from "../feature-flag/enforce";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { recordAuditWriteFailure } from "../instance/observability/runtime";
import { revalidateParked200Replay } from "../middleware/replay-revalidation";
import {
  type ApiKey,
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import {
  BULK_WORK_ITEM_ASSIGN_TARGET,
  batchAssignRouteAccess,
  requestBulkWorkItemAssign,
} from "../pending-action/bulk-work-item-assign-target";
import { requestBulkWorkItemDeletion } from "../pending-action/bulk-work-item-deletion-target";
import {
  pendingBulkDeletionRequestSchema,
  pendingBulkWorkItemRequestSchema,
  pendingDeletionRequestSchema,
  pendingMcpActionRequestSchema,
} from "../pending-action/response";
import {
  assertPendingActionNotImpersonating,
  createPendingAction,
  requirePendingActionRequesterIdentity,
} from "../pending-action/service";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import {
  findLiveProject,
  loadProjectAncestorIds,
} from "../project/hierarchy.repository";
import { callerReach } from "../utils/caller-reach";
import { hasProjectReadCapability } from "../utils/has-project-reach";
import { isCustomerPrincipal } from "../utils/is-customer-principal";
import {
  listReachOf,
  requireReachFilteredList,
} from "../utils/reach-filtered-list";
import { markReach } from "../utils/reach-mark";
import { apiKeyHasCapabilityScope } from "../utils/require-api-key-permission-scope";
import {
  assertCallerHasCapability,
  capabilityCredential,
  requireWorkspaceCapability,
} from "../utils/require-workspace-capability";
import { ServerTiming } from "../utils/server-timing";
import {
  serviceKeyHolds,
  serviceKeyOfCredential,
} from "../utils/service-key-gate";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { resolveMembershipRole } from "../utils/workspace-member-roles";
import type { ActivityActorType } from "./activity";
import { assertProjectStillLive } from "./assert-work-item-live";
import {
  type BulkWorkItemCapability,
  revalidateBulkWorkItemResult,
  workItemBulkAuthoriser,
} from "./bulk-reach";
import { readValidatedBulkReplayResult } from "./bulk-replay";
import { commentSchema } from "./comment-response";
import {
  commentIdParam,
  createCommentBody,
  updateCommentBody,
} from "./comment-schema";
import archiveWorkItem from "./controllers/archive-work-item";
import assignWorkItem, {
  WorkItemAssigneeConflictError,
} from "./controllers/assign-work-item";
import bulkWorkItems from "./controllers/bulk-work-items";
import createComment from "./controllers/create-comment";
import createWorkItem from "./controllers/create-work-item";
import detachWorkItemParent from "./controllers/detach-work-item-parent";
import getWorkItemByKey from "./controllers/get-work-item";
import { getWorkItemSla } from "./controllers/get-work-item-sla";
import getWorkItemTree from "./controllers/get-work-item-tree";
import listAssignablePeople from "./controllers/list-assignable-people";
import { listHierarchyChildren } from "./controllers/list-hierarchy-children";
import listWorkItemActivity from "./controllers/list-work-item-activity";
import listWorkItemTransitions from "./controllers/list-work-item-transitions";
import listWorkItemTypes, {
  listCreatableWorkItemTypes,
} from "./controllers/list-work-item-types";
import listWorkItems from "./controllers/list-work-items";
import moveWorkItem from "./controllers/move-work-item";
import rankWorkItem from "./controllers/rank-work-item";
import { restoreWorkItem } from "./controllers/restore-work-item";
import setWorkItemParent from "./controllers/set-work-item-parent";
import transitionWorkItem, {
  NoMatchingTransitionError,
  SlaPauseConflictError,
  TransitionBlockedError,
  TransitionConflictError,
} from "./controllers/transition-work-item";
import unassignWorkItem from "./controllers/unassign-work-item";
import updateComment from "./controllers/update-comment";
import updateWorkItem, {
  WorkItemVersionConflictError,
} from "./controllers/update-work-item";
import { unwatchWorkItem, watchWorkItem } from "./controllers/watch-work-item";
import { listWorkItemLabels } from "./labels-repository";
import {
  classifyWorkItemMentionPeople,
  findWorkItemMentionContext,
} from "./mention-access";
import { authoriseMoveTarget } from "./move-authorisation";
import { revalidateMoveWorkItemReplay } from "./move-replay";
import { resolveWorkItemProjectAuthority } from "./project-authority";
import {
  revalidateArchiveWorkItemReplay,
  revalidateAssignWorkItemReplay,
  revalidateCreateWorkItemReplay,
  revalidateRestoreWorkItemReplay,
  revalidateSetWorkItemParentReplay,
  revalidateTransitionWorkItemReplay,
  revalidateUpdateWorkItemReplay,
} from "./replay";
import { listProjectRequesterCandidates } from "./requester";
import { requireCommentReach } from "./require-comment-reach";
import { requireDeletedWorkItemReach } from "./require-deleted-work-item-reach";
import { requireWorkItemReach } from "./require-work-item-reach";
import {
  assignablePeopleSchema,
  assignWorkItemResponseSchema,
  bulkWorkItemsResponseSchema,
  commentMentionCandidatesSchema,
  commentMentionPreflightResponseSchema,
  hierarchyChildrenResponseSchema,
  moveWorkItemResponseSchema,
  rankWorkItemResponseSchema,
  transitionedWorkItemSchema,
  unassignWorkItemResponseSchema,
  workItemActivityListResponseSchema,
  workItemAssigneeConflictSchema,
  workItemDetailSchema,
  workItemListResponseSchema,
  workItemSchema,
  workItemTransitionBlockedSchema,
  workItemTransitionsResponseSchema,
  workItemTreeResponseSchema,
  workItemTypeListSchema,
  workItemVersionConflictSchema,
  workItemWatchStateSchema,
} from "./response";
import {
  assignWorkItemBody,
  bulkWorkItemsBody,
  commentMentionCandidatesQuery,
  commentMentionPreflightBody,
  createWorkItemBody,
  hierarchyChildrenQuery,
  ifMatchHeader,
  listWorkItemActivityQuery,
  listWorkItemsQuery,
  moveWorkItemBody,
  projectIdParam,
  rankWorkItemBody,
  setWorkItemParentBody,
  transitionWorkItemBody,
  unassignWorkItemQuery,
  updateWorkItemBody,
  workItemKeyParam,
  workspaceIdParam,
} from "./schema";
import {
  checkAndRecordExportRateLimit,
  EXPORT_MAX_ROWS,
  EXPORT_QUERY_TIMEOUT_MS,
  exportColumns,
  workItemsCsvHeader,
  workItemsCsvRows,
} from "./search/csv";
import { searchBodyLimit, validateWorkItemSearchQuery } from "./search/query";
import { searchWorkItems } from "./search/repository";
import { workItemSearchRequestSchema } from "./search/request-schema";
import { workItemSlaSchema } from "./sla-response";
import {
  applyTemplateInTransaction,
  loadTemplateForCreate,
} from "./templates/apply";
import {
  checklistTemplateListSchema,
  checklistTemplateSchema,
  workItemTemplateListSchema,
  workItemTemplateOptionListSchema,
  workItemTemplateSchema,
} from "./templates/response";
import {
  createChecklistTemplateBody,
  createWorkItemTemplateBody,
  templateListQuery,
  templateParams,
  updateChecklistTemplateBody,
  updateWorkItemTemplateBody,
} from "./templates/schema";
import {
  checklistTemplateService,
  workItemTemplateService,
} from "./templates/service";
import { getWorkspaceTimeline } from "./timeline.repository";

/**
 * #23's first slice: minimal create + read + list for `work_item`
 * (`docs/03-features/work-items.md`, `WI-1`..`WI-4`).
 *
 * Mounted at the API root (`api.route("/", workItem)` in `index.ts`), not under a
 * feature-name prefix like every other domain here (`/api/project`, `/api/task`, ...) --
 * the spec's own API table names two DIFFERENT path shapes for this one resource
 * (`/api/projects/{projectId}/work-items` and `/api/work-items/{key}`), which a single
 * prefixed mount cannot produce. This is a deliberate, narrow exception, not a new
 * convention for every future domain.
 *
 * AUTHORIZATION, and why create/write gates still use `requireWorkspaceCapability`, not
 * `requireWorkspacePermission`. `work_item:create`/`work_item:read` are canonical
 * `@taskdesk/permissions` capabilities (`BUILT_IN_ROLES`), not legacy better-auth-shaped
 * `{resource: action[]}` statements -- `requireWorkspacePermission` cannot evaluate them
 * at all. `requireWorkspaceCapability` (`apps/api/src/utils/require-workspace-capability.ts`)
 * is this codebase's existing, already-reviewed mechanism for exactly that vocabulary,
 * reading the caller's own `workspace_member.role` against the compiled `BUILT_IN_ROLES`
 * data.
 *
 * Project reads use `workspaceAccess.fromProject(..., { requireProjectReach: true })`:
 * the loaded target's persisted scope and selected capability are resolved against the
 * canonical `reaches()` / `can()` evaluator. There is no second workspace-role capability
 * decision on these project-scoped reads. Workspace membership alone does not grant
 * project reach; direct project membership, explicit workspace `sees_all`, instance-admin
 * reach, and customer-organisation reach follow `docs/01-architecture/rbac.md`.
 * Create/write routes retain their existing workspace membership and capability checks in
 * this batch.
 *
 * The declared route policies in `./policy.ts` are the TARGET vocabulary
 * (`work_item:create`/`work_item:read`, `scope: "project"`/`"work_item"`) -- registered
 * in `policy-registry.ts` for the route-coverage/matrix machinery, same as every other
 * domain's `policy.ts`. Nothing here calls `evaluatePolicy`/the declarative registry at
 * runtime; read enforcement comes from the project reach middleware above, while
 * create/write enforcement remains the `requireWorkspaceCapability` middleware below,
 * exactly the same "declared target, different live mechanism" shape
 * `workspace/policy.ts`'s own file comment documents for its own routes.
 */

/**
 * WI-6/CA-9's actor for the create/update write paths -- reused by both route
 * handlers below so the two never drift. `data-model.md`'s Conventions: "`actor_type`
 * accompanies every `actor_id`: `person | automation | system | api_key`" -- this route
 * only ever sees a person or an API key (never `automation`/`system`, which are
 * background-job/automation-engine actors with no HTTP request to authenticate).
 *
 * `c.get("apiKey")` is set by `authenticate-api-request.ts` only when the request
 * authenticated via an API key (Bearer token or `x-api-key`), never for a cookie
 * session -- its presence is exactly the api_key/person distinction.
 *
 * The actor ID is the KEY'S OWNER, not the key's own id, even when `actorType` is
 * `api_key` -- unchanged from what `c.get("userId")` already carries for both cases,
 * since `authenticate-api-request.ts` sets `userId` to `key.userId` for an
 * API-key-authenticated request. This mirrors `data-model.md`'s own `audit_log` row
 * (~365): `actor_id`, `actor_type`, `api_key_id` null, ... -- `api_key_id` is a
 * SEPARATE column from `actor_id`, which is why an api-key action still records a
 * real actor identity (the owner) in `actor_id` rather than the key's id. `activity`
 * has no parallel `api_key_id` column (`data-model.md` ~222), so which specific key
 * acted is not recorded there -- only that a key (vs. a person) did, and by whom it is
 * owned.
 */
function resolveActor(
  userId: string,
  apiKey: ApiKey | undefined,
): { actorId: string; actorType: ActivityActorType } {
  return {
    actorId: userId,
    actorType: apiKey ? "api_key" : "person",
  };
}

async function hasBulkAssignAuthority(
  c: Context,
  workspaceId: string,
  userId: string,
  apiKey: ApiKey | undefined,
): Promise<void> {
  const service = serviceKeyOfCredential(apiKey);
  if (service) {
    if (!serviceKeyHolds(service, workspaceId, "work_item:assign")) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }
    return;
  }
  if (apiKey && !apiKeyHasCapabilityScope(apiKey, "work_item:assign")) {
    throw new HTTPException(403, { message: "Insufficient API key scope" });
  }
  const membership = await resolveMembershipRole(db, workspaceId, userId);
  if (!membership.ok) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }
  try {
    await assertCallerHasCapability(
      workspaceId,
      userId,
      "work_item:assign",
      capabilityCredential(apiKey),
    );
    return;
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status !== 403) {
      throw error;
    }
  }
  const reach = await callerReach(c, userId);
  const identity = reach.identity;
  if (identity && identity.side === "staff") {
    const projects = await reach.projectFactsFor([workspaceId]);
    const hasProjectAssign = projects.some((project) => {
      if (project.deleted) return false;
      const facts = {
        projectId: project.id,
        workspaceId: project.workspaceId,
        organisationId: project.organisationId,
        ancestorProjectIds: project.ancestorProjectIds,
        ownerTeamId: project.ownerTeamId,
      };
      return (
        reaches(identity, facts) &&
        hasProjectReadCapability(
          identity,
          "work_item:assign",
          "work_item",
          facts,
        )
      );
    });
    if (hasProjectAssign) return;
  }
  throw new HTTPException(403, { message: "Insufficient permissions" });
}

async function assertCanBulkAssign(
  c: Context,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await hasBulkAssignAuthority(
    c,
    workspaceId,
    userId,
    c.get("apiKey") as ApiKey | undefined,
  );
}

const bulkCapabilities = {
  assign: "work_item:assign",
  delete: "work_item:delete",
  set_priority: "work_item:set_priority",
  archive: "work_item:update",
  add_label: "work_item:update",
  remove_label: "work_item:update",
  set_due_date: "work_item:update",
  set_customer_visibility: "work_item:update",
  transition: "work_item:transition",
} satisfies Record<
  z.infer<typeof bulkWorkItemsBody>["operation"],
  BulkWorkItemCapability
>;

type BulkWorkItemsOperation = z.infer<typeof bulkWorkItemsBody>["operation"];

type BulkWorkItemRequestAuthority = {
  readonly capability: BulkWorkItemCapability;
  readonly uniqueWorkItemKeys: readonly string[];
  readonly pendingMcpAssign: boolean;
  readonly requesterPersonId?: string;
  readonly transitionIdentity?: ResolvedIdentity;
};

function requiredBulkAuthorityValue<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new Error(`bulk authority invariant missing ${name}`);
  }
  return value;
}

/**
 * The complete batch-entry authority, shared by first execution and 200 replay.
 * The conditional pending-action requester and transition identity checks live
 * here too: a replay must fail exactly where the same request would fail now,
 * never project a receipt through a weaker boundary.
 */
async function assertBulkWorkItemsRequestAuthority(
  c: Context,
  input: {
    readonly workspaceId: string;
    readonly operation: BulkWorkItemsOperation;
    readonly workItemKeys: readonly string[];
  },
): Promise<BulkWorkItemRequestAuthority> {
  const { workspaceId, operation, workItemKeys } = input;
  const userId = c.get("userId");
  const apiKey = c.get("apiKey") as ApiKey | undefined;
  const session = c.get("session") as {
    impersonatedBy?: string | null;
  } | null;
  await validateWorkspaceAccess(userId, workspaceId, apiKey?.id);
  if (await isCustomerPrincipal(userId, workspaceId))
    throw new HTTPException(403, { message: "Insufficient permissions" });

  const capability = bulkCapabilities[operation];
  if (operation === "assign") {
    await assertCanBulkAssign(c, workspaceId, userId);
  } else {
    await assertCallerHasCapability(
      workspaceId,
      userId,
      capability,
      capabilityCredential(apiKey),
    );
  }

  const uniqueWorkItemKeys = [...new Set(workItemKeys)];
  const pendingMcpAssign =
    operation === "assign" &&
    apiKey?.isMcp === true &&
    uniqueWorkItemKeys.length > 50;

  let requesterPersonId: string | undefined;
  if (operation === "delete" || pendingMcpAssign) {
    assertPendingActionNotImpersonating(session?.impersonatedBy);
    requesterPersonId = await requirePendingActionRequesterIdentity(
      userId,
      apiKey,
    );
  }

  if (pendingMcpAssign) {
    const identity = await resolveRequestIdentity({
      userId,
      apiKey,
      impersonatedBy: session?.impersonatedBy,
    });
    if (!identity) {
      throw new HTTPException(403, { message: "Forbidden" });
    }
    const access = batchAssignRouteAccess(identity, workspaceId);
    if (!access.allowed) {
      throw new HTTPException(access.status === 404 ? 404 : 403, {
        message: "Forbidden",
      });
    }
  }

  let transitionIdentity: ResolvedIdentity | undefined;
  if (operation === "transition") {
    const identity = await resolveRequestIdentity({
      userId,
      apiKey,
      impersonatedBy: session?.impersonatedBy,
    });
    if (!identity) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }
    transitionIdentity = identity;
  }

  return {
    capability,
    uniqueWorkItemKeys,
    pendingMcpAssign,
    ...(requesterPersonId === undefined ? {} : { requesterPersonId }),
    ...(transitionIdentity === undefined ? {} : { transitionIdentity }),
  };
}

const createWorkItemRoute = createRoute({
  method: "post",
  operationId: "createWorkItem",
  path: "/projects/{projectId}/work-items",
  tags: ["Work items"],
  summary: "Create work item",
  description:
    "Create a work item in a project. The key is `{project.slug}-{number}`, assigned " +
    "atomically. The initial state is the project's own default state.",
  middleware: [
    revalidateParked200Replay(revalidateCreateWorkItemReplay),
    workspaceAccess.fromProject("projectId", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspaceCapability("work_item:create"),
  ] as const,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createWorkItemBody } },
    },
  },
  responses: {
    200: jsonResponse("The created work item", workItemSchema),
    // #720: an unknown or out-of-reach project answers the same 404 below (project reach is
    // required); this 400 is the route's own malformed-request cases only.
    400: errorResponse(
      "Invalid body, unknown/cross-workspace type, or the project has no default state",
    ),
    403: errorResponse("Missing work_item:create permission"),
    404: errorResponse("Project not found or out of reach"),
    // #23's mandatory Opus security review of PR #261, F1's delta-confirmation (D1,
    // 2026-09-22): defence in depth for a poisoned key range that predates the
    // `project_slug_claim` fix (see `create-work-item.ts`'s own catch clause) -- expected
    // to be effectively unreachable going forward, not a normal-path response.
    409: errorResponse(
      "This work item's key is already claimed by another work item",
    ),
    422: errorResponse(
      "The requester is not a customer of the project's organisation (A-03)",
    ),
  },
});

const listCreatableWorkItemTypesRoute = createRoute({
  method: "get",
  operationId: "listCreatableWorkItemTypes",
  path: "/projects/{projectId}/creatable-work-item-types",
  tags: ["Work items"],
  summary: "List work item types usable in a project",
  middleware: [
    workspaceAccess.fromProject("projectId", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspaceCapability("work_item:create"),
  ] as const,
  request: { params: projectIdParam },
  responses: {
    200: jsonResponse(
      "Types with a leaveable default state",
      workItemTypeListSchema,
    ),
    403: errorResponse("Missing work_item:create permission"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listWorkItemsRoute = createRoute({
  method: "get",
  operationId: "listWorkItems",
  path: "/projects/{projectId}/work-items",
  tags: ["Work items"],
  summary: "List work items",
  description:
    "List a project's work items with server-side sort, cursor pagination and " +
    "filters (`docs/01-architecture/api-design.md`'s collection convention; " +
    "`sort`/`dir` match #306's own URL param names: `key | title | priority | " +
    "dueDate`, `asc | desc`, default `key`/`asc`). Archived and deleted items are " +
    "excluded by default; set the explicit `lifecycle` filter to reveal them (WI-21). " +
    "Each row also carries the resolved `stateName`, " +
    "`stateCategory` and `assigneeName` (#310) alongside the raw ids.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: projectIdParam, query: listWorkItemsQuery },
  responses: {
    200: jsonResponse(
      "A page of the project's work items",
      workItemListResponseSchema,
    ),
    400: errorResponse(
      "Malformed project ID or invalid query parameter (unknown sort field, out-of-range limit, malformed cursor, NUL byte, etc.)",
    ),
    403: errorResponse("Missing work_item:read permission"),
    // #202 / PR #204's freeze invariant (independent Opus security review of PR #271,
    // S2): a soft-deleted project's work-item list now 404s, matching every other
    // project-scoped route's convention for a soft-deleted subject.
    404: errorResponse("Project not found or out of reach"),
  },
});

// Customers are portal-only (the matrix declares 403 in reach). Other callers' results are
// reach-filtered per project inside the query itself, so this collection route needs no
// per-item reach middleware.
const searchCustomerRefusal = markReach(
  async (c: Context, next: Next) => {
    const userId = c.get("userId");
    const workspaceId = c.get("workspaceId");
    if (
      userId &&
      workspaceId &&
      (await isCustomerPrincipal(userId, workspaceId))
    ) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }
    await next();
  },
  {
    projectReach: false,
    workspaceReachOnlyReason:
      "collection route: results are filtered per project reach inside the query",
  },
);

const searchWorkItemsRoute = createRoute({
  method: "post",
  operationId: "searchWorkItems",
  path: "/work-items/search",
  tags: ["Work items"],
  summary: "Search work items",
  description:
    "Bounded structured work-item filtering. See api-design.md § Work-item search v1.",
  middleware: [
    searchBodyLimit(),
    async (c, next) => {
      try {
        await workspaceAccess.fromBody("workspaceId")(c, next);
      } catch (error) {
        if (error instanceof HTTPException && error.status === 403) {
          throw new HTTPException(404, { message: "Workspace not found" });
        }
        throw error;
      }
    },
    searchCustomerRefusal,
  ] as const,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: workItemSearchRequestSchema,
        },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "A page of reachable matching work items",
      workItemListResponseSchema,
    ),
    400: errorResponse(
      "Malformed or over-limit search document, scope, or cursor",
    ),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Workspace not found or unreachable"),
    422: errorResponse(
      "Unsupported entity, unavailable filter field, or unreadable field",
    ),
  },
});

async function withExportTimeout<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<T> {
  const remainingMs = Math.max(1, deadlineMs - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new HTTPException(422, {
              message: "Export query timed out after 30 seconds",
            }),
          );
        }, remainingMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const exportWorkItemsRoute = createRoute({
  method: "post",
  operationId: "exportWorkItems",
  path: "/work-items/export",
  tags: ["Work items"],
  summary: "Export work items as CSV",
  description:
    "Streamed CSV export of reachable work items matching a structured filter (`VW-23`, D1). " +
    "Enforces a 10,000-row hard cap (`422 export_limit_exceeded`), 30-second query timeout, " +
    "and 5 exports/minute/user rate limit (`429`). Audited as `work_item.exported`.",
  middleware: [
    searchBodyLimit(),
    async (c, next) => {
      try {
        await workspaceAccess.fromBody("workspaceId")(c, next);
      } catch (error) {
        if (error instanceof HTTPException && error.status === 403)
          throw new HTTPException(404, { message: "Workspace not found" });
        throw error;
      }
    },
    requireWorkspaceCapability("work_item:export"),
  ] as const,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              workspaceId: z.string().min(1),
              query: z
                .object({
                  entity: z.string(),
                  filter: z.unknown().optional(),
                  sort: z
                    .array(
                      z
                        .object({ field: z.string(), order: z.string() })
                        .strict(),
                    )
                    .max(1)
                    .optional(),
                  columns: z.array(z.string()).optional(),
                })
                .strict(),
            })
            .strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Streamed CSV file",
      content: { "text/csv": { schema: z.string() } },
    },
    400: errorResponse("Malformed or over-limit export request"),
    403: errorResponse("Missing work_item:export permission"),
    404: errorResponse("Workspace not found or unreachable"),
    422: errorResponse(
      "Unsupported entity, unavailable filter field, or export_limit_exceeded (>10,000 rows)",
    ),
    429: errorResponse(
      "Export rate limit exceeded (5 exports per minute per user)",
    ),
  },
});

const getWorkItemRoute = createRoute({
  method: "get",
  operationId: "getWorkItem",
  path: "/work-items/{key}",
  tags: ["Work items"],
  summary: "Get work item",
  description:
    "Get a single work item by its permanent key, e.g. PROJ-123. The detail response " +
    "includes the project's CA-2 `defaultCommentVisibility`; creating a comment still " +
    "requires the caller to submit an explicit visibility.",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse("The work item", workItemDetailSchema),
    403: errorResponse(
      "No workspace access, or missing work_item:read permission",
    ),
    404: errorResponse("Work item not found"),
  },
});

const getWorkItemLabelsRoute = createRoute({
  method: "get",
  operationId: "getWorkItemLabels",
  path: "/work-items/{key}/labels",
  tags: ["Work items"],
  summary: "List available labels and work-item assignments",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
    requireWorkspaceCapability("work_item:read"),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse(
      "Workspace and project catalogues with assignment state",
      z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          color: z.string(),
          projectId: z.string().nullable(),
          assigned: z.boolean(),
        }),
      ),
    ),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Work item not found"),
  },
});

const getWorkItemSlaRoute = createRoute({
  method: "get",
  operationId: "getWorkItemSla",
  path: "/work-items/{key}/sla",
  tags: ["Work items"],
  summary: "Evaluate a work item's pinned SLA policy version",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
    requireWorkspaceCapability("work_item:read"),
    // The SLA panel is hidden while `feature.sla` is off for the item's project (ST-1, P4R2-M2;
    // ST-11: no persisted record is deleted).
    requireProjectFeature("feature.sla"),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse(
      "The work item's current SLA evaluation",
      workItemSlaSchema,
    ),
    403: errorResponse(
      "No workspace access or missing work_item:read permission",
    ),
    404: errorResponse("Work item not found"),
  },
});

// The workspace's type catalogue, for the create dialog's Type picker (`WI-1`). The
// first workspace-scoped route in this module; `workspaceAccess.fromParam` loads the
// workspace by the path's own id and verifies membership before the capability check,
// the same helper shape the member/invitation reads in `workspace/index.ts` use.
const listWorkItemTypesRoute = createRoute({
  method: "get",
  operationId: "listWorkItemTypes",
  path: "/workspace/{workspaceId}/work-item-types",
  tags: ["Work items"],
  summary: "List the workspace's work-item types",
  description:
    "The workspace's configured `work_item_type` rows -- what a create dialog's Type " +
    "picker reads. Workspace-scoped: every project in a workspace shares the catalogue.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "The workspace's work-item types",
      workItemTypeListSchema,
    ),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse(
      "No access to the workspace, or missing workspace:read permission",
    ),
  },
});

const updateWorkItemRoute = createRoute({
  method: "patch",
  operationId: "updateWorkItem",
  path: "/work-items/{key}",
  tags: ["Work items"],
  summary: "Update work item",
  description:
    "Partially update a work item's title, description, priority, startDate, dueDate, labelIds " +
    "or requesterId (`WI-8`; A-03: the requester must be a customer of the project's " +
    "organisation, else 422). Requires `If-Match` with the work item's current version (`WI-7`); a " +
    "mismatch returns 409 with both versions. Custom-field editing, state " +
    "transitions and assignment are not part of this route -- see their own mechanisms. " +
    "Changing `priority` additionally requires `work_item:set_priority` " +
    "(`docs/01-architecture/rbac.md`) -- `work_item:update` alone is not enough.",
  middleware: [
    revalidateParked200Replay(revalidateUpdateWorkItemReplay),
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: {
    params: workItemKeyParam,
    headers: ifMatchHeader,
    body: {
      required: true,
      content: { "application/json": { schema: updateWorkItemBody } },
    },
  },
  responses: {
    422: errorResponse(
      "Labels must belong to this workspace catalogue, or the requester is not a customer of the project's organisation",
    ),
    200: jsonResponse("The updated work item", workItemSchema),
    400: errorResponse("Invalid body, or a malformed If-Match header"),
    403: errorResponse(
      "No workspace access, missing work_item:update permission, or (when the body " +
        "sets priority) missing work_item:set_priority",
    ),
    404: errorResponse("Work item not found"),
    409: jsonResponse(
      "Version mismatch with structured asserted and current versions; an unavailable " +
        "idempotent replay instead returns a plain-text 409 error body",
      workItemVersionConflictSchema,
    ),
  },
});

const listAssignablePeopleRoute = createRoute({
  method: "get",
  operationId: "listAssignablePeople",
  path: "/projects/{projectId}/assignable",
  tags: ["Work items"],
  summary: "List assignable people",
  description:
    "The project roster with each person's open-work count, filtered to the people the " +
    "caller may actually assign to (`assignment.md`): an actor holding `work_item:assign` " +
    "sees the active roster; anyone else with reach sees only themselves; a caller with " +
    "neither capability sees an empty list. The client never filters this itself.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: projectIdParam },
  responses: {
    200: jsonResponse(
      "The people the caller may assign to",
      assignablePeopleSchema,
    ),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Project not found or out of reach"),
  },
});

// A-03: the requester picker's feed. Only the project's organisation's active customers, and
// only for a caller who may change a work item's fields there (`work_item:update`).
const listRequesterCandidatesRoute = createRoute({
  method: "get",
  operationId: "listRequesterCandidates",
  path: "/projects/{projectId}/requester-candidates",
  tags: ["Work items"],
  summary: "List the customers who can be a request's requester",
  description:
    "A-03: the active customers of the project's organisation, for the Requester field. " +
    "Empty for a project of the internal organisation. Requires work_item:update.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: { params: projectIdParam },
  responses: {
    200: jsonResponse(
      "The customers who can be named as requester",
      z.array(
        z.object({
          personId: z.string(),
          name: z.string().nullable(),
          email: z.string().nullable(),
        }),
      ),
    ),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse("Missing work_item:update permission"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const assignWorkItemRoute = createRoute({
  method: "post",
  operationId: "assignWorkItem",
  path: "/work-items/{key}/assign",
  tags: ["Work items"],
  summary: "Assign work item",
  description:
    "Assign or reassign a work item (`assignment.md`, `AS-1`/`AS-2`). Requires " +
    "`work_item:assign`; a caller holding only `work_item:update` may assign the item to " +
    "themselves. The target must be an active member of the project's roster (`AS-5`). " +
    "An unconditional assign only succeeds while the item is unassigned; pass " +
    "`expectedCurrentAssigneeId` to replace a specific holder. A lost race returns 409 " +
    "with the current assignee. Clearing an assignment and bulk assign are later slices.",
  // `requireWorkItemReach()` resolves the row by key and its workspace before the body
  // has been parsed; the capability decision itself is field-dependent (`AS-2`'s
  // self-branch reads `body.assigneeId`), so it runs in the handler -- the same placement
  // `PATCH`'s `work_item:set_priority` check uses, for the same reason.
  middleware: [
    revalidateParked200Replay(revalidateAssignWorkItemReplay),
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
  ] as const,
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: assignWorkItemBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The assignment as applied",
      assignWorkItemResponseSchema,
    ),
    400: errorResponse(
      "Invalid body, or the target is not an active member of the project's roster",
    ),
    403: errorResponse(
      "No workspace access, missing work_item:assign, or (for self-assignment) missing " +
        "work_item:update",
    ),
    404: errorResponse("Work item not found"),
    409: jsonResponse(
      "The assignee changed while this request was in flight",
      workItemAssigneeConflictSchema,
    ),
  },
});

const deleteWorkItemRoute = createRoute({
  method: "delete",
  operationId: "deleteWorkItem",
  path: "/work-items/{key}",
  tags: ["Work items"],
  summary: "Delete work item",
  description:
    "Requests durable click-confirmed deletion. The item remains intact until its requester approves in a current browser session; execution revalidates credential, version, scope and permissions.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:delete"),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; item unchanged",
      pendingDeletionRequestSchema,
    ),
    409: errorResponse("An equivalent deletion is already pending"),
    403: errorResponse(
      "No workspace access, or missing work_item:delete permission",
    ),
    404: errorResponse("Work item not found, or already deleted"),
  },
});

const rankWorkItemRoute = createRoute({
  method: "post",
  operationId: "rankWorkItem",
  path: "/work-items/{key}/rank",
  tags: ["Work items"],
  summary: "Re-rank work item",
  description:
    "Reorders a work item within its own project+state partition (`WI-11`-`WI-12`) by " +
    "fractional position. Exempt from `If-Match`; last-write-wins (`WI-7`). At least " +
    "one of `beforeId`/`afterId` (the two items that should end up surrounding this " +
    "one's new slot) is required.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:rank"),
  ] as const,
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: rankWorkItemBody } },
    },
  },
  responses: {
    200: jsonResponse("The re-ranked work item", rankWorkItemResponseSchema),
    400: errorResponse(
      "Invalid body, or beforeId/afterId is not in the same project/state",
    ),
    403: errorResponse(
      "No workspace access, or missing work_item:rank permission",
    ),
    404: errorResponse("Work item not found"),
    409: errorResponse(
      "Rank precision exhausted or item state changed while awaiting partition lock",
    ),
  },
});

const setWorkItemParentRoute = createRoute({
  method: "post",
  operationId: "setWorkItemParent",
  path: "/work-items/{key}/parent",
  tags: ["Work items"],
  summary: "Set work item parent",
  description:
    "Attach a work item into a hierarchy under `parentKey` (`relations-and-hierarchy.md` " +
    "`RH-5`..`RH-8`). Rejected at 422 when the proposed parent is the item itself, is a " +
    "descendant of it (a cycle, at any distance), or would exceed the maximum hierarchy " +
    "depth of 5. Parent and child must be in the same project (`RH-6`). Supplied If-Match is checked; first-party clients use the strict /v2 route (WI-7).",
  middleware: [
    revalidateParked200Replay(revalidateSetWorkItemParentReplay),
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: {
    params: workItemKeyParam,
    headers: ifMatchHeader.partial(),
    body: {
      required: true,
      content: { "application/json": { schema: setWorkItemParentBody } },
    },
  },
  responses: {
    200: jsonResponse("The work item with its parent set", workItemSchema),
    400: errorResponse(
      "Invalid body, or the parent is not in the same project (RH-6)",
    ),
    403: errorResponse(
      "No workspace access, or missing work_item:update permission",
    ),
    404: errorResponse("Work item or parent work item not found"),
    409: {
      description: "Version mismatch or concurrent hierarchy change",
      content: {
        "application/json": { schema: workItemVersionConflictSchema },
        "text/plain": { schema: z.string() },
      },
    },
    422: errorResponse(
      "The proposed parent is the item itself, a descendant of it, or would exceed the " +
        "maximum hierarchy depth of 5",
    ),
  },
});

const detachWorkItemParentRoute = createRoute({
  method: "delete",
  operationId: "detachWorkItemParent",
  path: "/work-items/{key}/parent",
  tags: ["Work items"],
  summary: "Detach work item parent",
  description:
    "Detach a work item from its parent (`RH-11`/`RH-12`). Idempotent when the item " +
    "already has no parent. Detaching mutates the former parent's own roll-up too.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: { params: workItemKeyParam, headers: ifMatchHeader.partial() },
  responses: {
    400: errorResponse("Missing or malformed If-Match header"),
    409: jsonResponse("Version mismatch", workItemVersionConflictSchema),
    200: jsonResponse("The work item with its parent cleared", workItemSchema),
    403: errorResponse(
      "No workspace access, or missing work_item:update permission",
    ),
    404: errorResponse("Work item not found"),
  },
});

// Compatibility endpoints retain omission behavior; the first-party UI uses these
// strict versioned routes. Authorization and transaction logic are identical.
const setWorkItemParentV2Route = createRoute({
  ...setWorkItemParentRoute,
  operationId: "setWorkItemParentV2",
  path: "/v2/work-items/{key}/parent",
  summary: "Set work item parent with optimistic concurrency",
  description:
    "Requires If-Match with the current work-item version (WI-7). Uses the same reach, hierarchy and update authorization as the compatibility route.",
  request: { ...setWorkItemParentRoute.request, headers: ifMatchHeader },
});
const detachWorkItemParentV2Route = createRoute({
  ...detachWorkItemParentRoute,
  operationId: "detachWorkItemParentV2",
  path: "/v2/work-items/{key}/parent",
  summary: "Detach work item parent with optimistic concurrency",
  description:
    "Requires If-Match with the current work-item version (WI-7), including an already-detached no-op. Uses the compatibility route's authorization and transaction.",
  request: { ...detachWorkItemParentRoute.request, headers: ifMatchHeader },
});

const templateManagementErrors = {
  400: errorResponse("Invalid body, or workspace ID could not be determined"),
  403: errorResponse(
    "No workspace access, or missing workspace:manage_settings permission",
  ),
} as const;

const listWorkItemTemplatesRoute = createRoute({
  method: "get",
  operationId: "listWorkItemTemplates",
  path: "/workspace/{workspaceId}/work-item-templates",
  tags: ["Work items"],
  summary: "List live work item templates",
  description:
    "Live (not archived) templates a create dialog offers (`WI-5`). Using a template needs only `work_item:create` on the target project.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("Live templates", workItemTemplateOptionListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
  },
});
const manageWorkItemTemplatesRoute = createRoute({
  method: "get",
  operationId: "listWorkItemTemplatesForManagement",
  path: "/workspace/{workspaceId}/work-item-templates/manage",
  tags: ["Work items"],
  summary: "List work item templates for settings",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: { params: workspaceIdParam, query: templateListQuery },
  responses: {
    200: jsonResponse("Templates", workItemTemplateListSchema),
    ...templateManagementErrors,
  },
});
const createWorkItemTemplateRoute = createRoute({
  method: "post",
  operationId: "createWorkItemTemplate",
  path: "/workspace/{workspaceId}/work-item-templates",
  tags: ["Work items"],
  summary: "Create work item template",
  description: "Requires `workspace:manage_settings` (`WI-5`).",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createWorkItemTemplateBody } },
    },
  },
  responses: {
    200: jsonResponse("The created template", workItemTemplateSchema),
    ...templateManagementErrors,
    409: errorResponse("A template with this name already exists"),
    422: errorResponse("Unknown type, label or checklist template"),
  },
});
const updateWorkItemTemplateRoute = createRoute({
  method: "patch",
  operationId: "updateWorkItemTemplate",
  path: "/workspace/{workspaceId}/work-item-templates/{id}",
  tags: ["Work items"],
  summary: "Update work item template",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: {
    params: templateParams,
    body: {
      required: true,
      content: { "application/json": { schema: updateWorkItemTemplateBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated template", workItemTemplateSchema),
    ...templateManagementErrors,
    404: errorResponse("Template not found or archived"),
    409: errorResponse("A template with this name already exists"),
    422: errorResponse("Unknown type, label or checklist template"),
  },
});
const archiveWorkItemTemplateRoute = createRoute({
  method: "post",
  operationId: "archiveWorkItemTemplate",
  path: "/workspace/{workspaceId}/work-item-templates/{id}/archive",
  tags: ["Work items"],
  summary: "Archive work item template",
  description:
    "Archives the template; work items already created from it are unaffected.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: { params: templateParams },
  responses: {
    200: jsonResponse("The archived template", workItemTemplateSchema),
    ...templateManagementErrors,
    404: errorResponse("Template not found or already archived"),
  },
});
const listChecklistTemplatesRoute = createRoute({
  method: "get",
  operationId: "listChecklistTemplates",
  path: "/workspace/{workspaceId}/checklist-templates",
  tags: ["Work items"],
  summary: "List checklist templates for settings",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: { params: workspaceIdParam, query: templateListQuery },
  responses: {
    200: jsonResponse("Checklist templates", checklistTemplateListSchema),
    ...templateManagementErrors,
  },
});
const createChecklistTemplateRoute = createRoute({
  method: "post",
  operationId: "createChecklistTemplate",
  path: "/workspace/{workspaceId}/checklist-templates",
  tags: ["Work items"],
  summary: "Create checklist template",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: createChecklistTemplateBody },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "The created checklist template",
      checklistTemplateSchema,
    ),
    ...templateManagementErrors,
    409: errorResponse("A checklist template with this name already exists"),
  },
});
const updateChecklistTemplateRoute = createRoute({
  method: "patch",
  operationId: "updateChecklistTemplate",
  path: "/workspace/{workspaceId}/checklist-templates/{id}",
  tags: ["Work items"],
  summary: "Update checklist template",
  description:
    "Renames and/or replaces the items. Items already copied onto work items are independent and unchanged.",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: {
    params: templateParams,
    body: {
      required: true,
      content: {
        "application/json": { schema: updateChecklistTemplateBody },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "The updated checklist template",
      checklistTemplateSchema,
    ),
    ...templateManagementErrors,
    404: errorResponse("Checklist template not found or archived"),
    409: errorResponse("A checklist template with this name already exists"),
  },
});
const archiveChecklistTemplateRoute = createRoute({
  method: "post",
  operationId: "archiveChecklistTemplate",
  path: "/workspace/{workspaceId}/checklist-templates/{id}/archive",
  tags: ["Work items"],
  summary: "Archive checklist template",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:manage_settings"),
  ] as const,
  request: { params: templateParams },
  responses: {
    200: jsonResponse(
      "The archived checklist template",
      checklistTemplateSchema,
    ),
    ...templateManagementErrors,
    404: errorResponse("Checklist template not found or already archived"),
    409: errorResponse("A live work item template still uses it"),
  },
});

const moveWorkItemRoute = createRoute({
  method: "post",
  operationId: "moveWorkItem",
  path: "/v2/work-items/{key}/move",
  tags: ["Work items"],
  summary: "Move work item to another project",
  description:
    "Moves a work item to another project of the same workspace (`RH-12`). `moveChildren: true` moves the whole subtree; " +
    "`false` detaches the direct children, which stay in the source project with no parent. The moved item's own parent link is always removed. " +
    "The item gets a new key in the target project and the old key is recorded as an alias. States are remapped by state template; " +
    "project-scoped labels follow by name or are dropped; pending workflow timers are discarded. Requires reach plus `work_item:update` on the " +
    "source and reach plus `work_item:create` and `work_item:update` on the target, and `If-Match` with the current version (`WI-7`).",
  middleware: [
    revalidateParked200Replay(revalidateMoveWorkItemReplay),
    requireWorkItemReach("key", {
      deferApiKeyCapability: true,
      resolveAliasForParkedReplay: true,
    }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: {
    params: workItemKeyParam,
    headers: ifMatchHeader,
    body: {
      required: true,
      content: { "application/json": { schema: moveWorkItemBody } },
    },
  },
  responses: {
    200: jsonResponse("The moved work item", moveWorkItemResponseSchema),
    400: errorResponse("Invalid body or malformed If-Match header"),
    403: errorResponse(
      "Missing work_item:update on the source or work_item:create / work_item:update on the target",
    ),
    404: errorResponse(
      "Work item or target project not found (including another workspace or an unreachable project)",
    ),
    409: {
      description:
        "Version mismatch, a concurrent change to the item, target or hierarchy, or an unavailable move replay receipt",
      content: {
        "application/json": { schema: workItemVersionConflictSchema },
        "text/plain": { schema: z.string() },
      },
    },
    422: errorResponse(
      "Same project, subtree over 200 items, target lacks a matching state, assignee not on the target roster, or an organisation-visible item crossing customer organisations",
    ),
  },
});

const archiveWorkItemRoute = createRoute({
  method: "post",
  operationId: "archiveWorkItem",
  path: "/v2/work-items/{key}/archive",
  tags: ["Work items"],
  summary: "Archive work item",
  description:
    "Hides the work item from default list, board and search views while preserving it and its history (`WI-20`). " +
    "Archiving is independent of soft deletion and does not start the 30-day purge timer (`WI-21`). " +
    "Requires `work_item:update` on the project and `If-Match` with the current version (`WI-7`).",
  middleware: [
    revalidateParked200Replay(revalidateArchiveWorkItemReplay),
    requireWorkItemReach("key", {
      deferApiKeyCapability: true,
      allowArchivedForParkedReplay: true,
    }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: { params: workItemKeyParam, headers: ifMatchHeader },
  responses: {
    200: jsonResponse("The archived work item", workItemSchema),
    400: errorResponse("Missing or malformed If-Match header"),
    403: errorResponse(
      "No workspace access, or missing work_item:update permission",
    ),
    404: errorResponse("Work item not found, or already archived or deleted"),
    409: jsonResponse("Version mismatch", workItemVersionConflictSchema),
  },
});

const restoreWorkItemRoute = createRoute({
  method: "post",
  operationId: "restoreWorkItem",
  path: "/v2/work-items/{key}/restore",
  tags: ["Work items"],
  summary: "Restore a soft-deleted work item",
  description:
    "Clears the work item's soft-delete marker within WI-21's 30-day recovery window. " +
    "Requires current project reach, `work_item:update`, and `If-Match`. An archived " +
    "work item remains archived after its soft deletion is restored.",
  middleware: [
    revalidateParked200Replay(revalidateRestoreWorkItemReplay),
    requireDeletedWorkItemReach("key", {
      allowRestoredForParkedReplay: true,
    }),
    requireWorkspaceCapability("work_item:update"),
  ] as const,
  request: { params: workItemKeyParam, headers: ifMatchHeader },
  responses: {
    200: jsonResponse("The restored work item", workItemSchema),
    400: errorResponse("Missing or malformed If-Match header"),
    403: errorResponse("Missing work_item:update permission"),
    404: errorResponse("Work item not found or out of reach"),
    409: jsonResponse(
      "Version conflict or restore-window rejection",
      z.union([
        workItemVersionConflictSchema,
        z.object({ message: z.string() }),
      ]),
    ),
  },
});

const hierarchyChildrenRoute = createRoute({
  method: "get",
  operationId: "listWorkItemHierarchyChildren",
  path: "/work-items/{key}/children",
  tags: ["Work items"],
  summary: "Page direct children and whole-subtree progress",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
  ] as const,
  request: { params: workItemKeyParam, query: hierarchyChildrenQuery },
  responses: {
    200: jsonResponse(
      "Direct children, ancestor context and SQL subtree progress",
      hierarchyChildrenResponseSchema,
    ),
    400: errorResponse("Invalid limit or cursor scope"),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Work item not found"),
    409: errorResponse("Invalid stored hierarchy"),
  },
});

const getWorkItemTreeRoute = createRoute({
  method: "get",
  operationId: "getWorkItemTree",
  path: "/work-items/{key}/tree",
  tags: ["Work items"],
  summary: "Get work item hierarchy tree",
  description:
    "The full hierarchy tree containing this work item -- its true root and every " +
    "descendant beneath it, with the requested item's own node flagged `isCurrent`. " +
    "Capped in total size (`truncated: true` when the real subtree is larger than the " +
    "response returned) -- see `get-work-item-tree.ts`'s own doc comment.",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse("The hierarchy tree", workItemTreeResponseSchema),
    403: errorResponse(
      "No workspace access, or missing work_item:read permission",
    ),
    404: errorResponse("Work item not found"),
  },
});

const watchWorkItemRoute = createRoute({
  method: "post",
  operationId: "watchWorkItem",
  path: "/work-items/{key}/watch",
  tags: ["Work items"],
  summary: "Watch work item",
  description:
    "Starts (or un-mutes) watching a work item (`WI-28`/`WI-29`). Deliberately gated " +
    "on `work_item:read`, not a dedicated watch capability -- anyone with read access " +
    "may watch.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:read"),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse("The watch state as applied", workItemWatchStateSchema),
    400: errorResponse("No person profile for this account"),
    403: errorResponse("No workspace access"),
    404: errorResponse("Work item not found"),
  },
});

const unwatchWorkItemRoute = createRoute({
  method: "delete",
  operationId: "unwatchWorkItem",
  path: "/work-items/{key}/watch",
  tags: ["Work items"],
  summary: "Unwatch work item",
  description:
    "Stops watching a work item (`WI-28`/`WI-29`). An implicit watcher (assignee or " +
    "requester) is muted, not deleted, so a later un-mute needs no new implicit watch " +
    "to be recreated; an explicit watcher's row is deleted outright. Idempotent: " +
    "unwatching something never watched is a 200 no-op.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:read"),
  ] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse("The watch state as applied", workItemWatchStateSchema),
    400: errorResponse("No person profile for this account"),
    403: errorResponse("No workspace access"),
    404: errorResponse("Work item not found"),
  },
});

const bulkWorkItemsRoute = createRoute({
  method: "post",
  operationId: "bulkWorkItems",
  path: "/work-items/bulk",
  tags: ["Work items"],
  summary: "Bulk work item operation",
  description:
    "Bulk delete returns durable approval with typed count and step-up above 50 affected targets. Nothing is deleted until browser approval. Other operations (`assign`, `set_priority`, `set_due_date`, `set_customer_visibility`, `add_label`, `remove_label`, `archive`, or `transition`) run " +
    "over multiple work items, transactional PER ITEM (`WI-25`): a partial failure reports " +
    "per-item reasons rather than rolling back the whole batch. `workspaceId` scopes the " +
    "batch; every id is re-checked for reach and capability the same way a single-item call " +
    "would (`WI-25`: 'not found' and 'out of reach' share one reason). An idempotent 200 " +
    "replay never re-executes the batch: the stored receipt is returned only after the same " +
    "entry authority passes and each item is projected through live reach and credential-aware " +
    "work_item:read, with rows no longer readable redacted as 'Work item not found'.",
  middleware: [
    async (c, next) => {
      await next();
      const replay = c.res;
      if (replay.status !== 200 || !replay.headers.has("idempotent-replayed"))
        return;
      const request = bulkWorkItemsBody.safeParse(await c.req.json());
      if (!request.success)
        throw new HTTPException(400, { message: "Invalid body" });
      const { workspaceId, operation, workItemKeys } = request.data;
      await assertBulkWorkItemsRequestAuthority(c, {
        workspaceId,
        operation,
        workItemKeys,
      });
      const saved = await readValidatedBulkReplayResult(replay, workItemKeys);
      if (!saved) {
        throw new HTTPException(409, {
          message: "bulk_replay_result_unavailable",
        });
      }
      const live = await revalidateBulkWorkItemResult(
        c,
        workspaceId,
        saved,
        workItemKeys,
      );
      const headers = new Headers(replay.headers);
      headers.delete("content-length");
      c.res = new Response(JSON.stringify(live), { status: 200, headers });
    },
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: bulkWorkItemsBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Per-item results (or deletion with no eligible targets)",
      bulkWorkItemsResponseSchema,
    ),
    202: jsonResponse(
      "Pending bulk deletion or MCP bulk assign; items unchanged",
      pendingBulkWorkItemRequestSchema,
    ),
    400: errorResponse("Invalid body"),
    409: errorResponse(
      "An equivalent deletion is already pending, or the cached idempotent bulk receipt is malformed or unattributable",
    ),
    403: errorResponse(
      "No workspace access, or missing the operation's own capability " +
        "(work_item:delete, work_item:assign, work_item:set_priority, work_item:update, or work_item:transition)",
    ),
  },
});

const listWorkItemActivityRoute = createRoute({
  method: "get",
  operationId: "listWorkItemActivity",
  path: "/work-items/{key}/activity",
  tags: ["Work items"],
  summary: "List work item activity",
  description:
    "The work item's combined activity/comment stream (`WI-6`, `comments-and-" +
    'activity.md`\'s "one stream showing everything"), newest first, cursor-' +
    'paginated. Each row in `data` carries `kind`: `"activity"` for an `activity` ' +
    'table row (issue #292) or `"comment"` for a posted `comment` row (issue #452) -- ' +
    "merged and sorted together, not two separate lists. Optional comment anchors the first page at that scoped comment, including a deleted comment's tombstone; subsequent requests retain comment and its bound cursor. Every row is returned " +
    "regardless of `visibility` -- see the controller's own doc comment for why no " +
    "caller-type filtering is applied yet. A tombstone includes its `deletedBy` actor id.",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
  ] as const,
  request: { params: workItemKeyParam, query: listWorkItemActivityQuery },
  responses: {
    200: jsonResponse(
      "A page of activity, optionally starting at the scoped comment anchor",
      workItemActivityListResponseSchema,
    ),
    400: errorResponse("Invalid query, e.g. a malformed cursor"),
    403: errorResponse(
      "No workspace access, or missing work_item:read permission",
    ),
    404: errorResponse("Work item or scoped comment not found"),
  },
});

const unassignWorkItemRoute = createRoute({
  method: "delete",
  operationId: "unassignWorkItem",
  path: "/work-items/{key}/assign",
  tags: ["Work items"],
  summary: "Unassign work item",
  description:
    "Clear a work item's assignee (`assignment.md`, `AS-2`). Requires " +
    "`work_item:assign`; a caller holding only `work_item:update` may clear their OWN " +
    "assignment (the branch reads the row's current holder, not the request body). " +
    "Clearing an already-unassigned item is an idempotent 200 no-op with no activity " +
    "entry and no event (`AS-9`: work is never silently unassigned, so there is " +
    "nothing to unwrite). Pass `expectedAssigneeId` (the holder the caller saw) to make " +
    "the clear conditional: any other current holder, or none, returns 409 with the " +
    "current assignee and writes nothing (#723). A lost race returns 409 with the " +
    "current assignee. Bulk " +
    "unassign and the `work_item.unassigned` notification fan-out are later slices.",
  // Same reasoning as the assign route directly above: reach resolves the row in
  // middleware, while the capability decision depends on a fact (the row's CURRENT
  // holder) that is only known in the handler.
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
  ] as const,
  request: { params: workItemKeyParam, query: unassignWorkItemQuery },
  responses: {
    200: jsonResponse(
      "The assignment as cleared",
      unassignWorkItemResponseSchema,
    ),
    403: errorResponse(
      "No workspace access, missing work_item:assign, or (for clearing your own " +
        "assignment) missing work_item:update",
    ),
    404: errorResponse("Work item not found"),
    409: jsonResponse(
      "The assignee changed while this request was in flight",
      workItemAssigneeConflictSchema,
    ),
  },
});

// Issue #442: the state-transition EXECUTION route the persistence PR (#31/#443)
// deliberately left unbuilt.
const transitionWorkItemRoute = createRoute({
  method: "post",
  operationId: "transitionWorkItem",
  path: "/work-items/{key}/transition",
  tags: ["Work items"],
  summary: "Transition work item",
  description:
    "Move a work item to a new state through its type's active workflow version " +
    "(`workflows.md`). `toStateTemplateId` is the target `state_template.id` (see " +
    "`GET .../transitions`). Approval and CAB gates use persisted matching approval " +
    "rows. `no_open_blockers` reads live canonical relation edges. Guard resolution " +
    "remains partial for " +
    "`field_required` (no custom-field/satellite value store yet) and " +
    "`change_risk_at_most` (no change-risk column yet) always fail closed (blocked), " +
    "never fabricated as satisfied. `pause_sla`/`resume_sla` apply the automatic " +
    "`waiting_customer` lifecycle. Entering a `completed`-group state opens a " +
    "`resolved` SLA pause and leaving it closes that pause. An authored `pause_sla` " +
    "into a completed state is skipped; these automatic pauses apply prospectively, " +
    "without backfilling older completions. Manual pauses remain held. " +
    "`set_field` is held for this release; a previously stored transition containing it " +
    "is refused with 422 before any work-item mutation. `set_assignee`'s `'default'` " +
    "always resolves to no assignee (no project/type default-assignee column yet).",
  middleware: [
    revalidateParked200Replay(revalidateTransitionWorkItemReplay),
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
    requireWorkspaceCapability("work_item:transition"),
  ] as const,
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: transitionWorkItemBody } },
    },
  },
  responses: {
    200: jsonResponse("The transitioned work item", transitionedWorkItemSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "No workspace access, or missing work_item:transition permission",
    ),
    404: errorResponse("Work item not found"),
    409: errorResponse(
      "No transition matches this actor/state/target, the target has no concrete " +
        "state in this project, or the work item's state changed mid-request",
    ),
    422: jsonResponse(
      "The matched transition is legal but not currently available (a guard, the " +
        "approval/CAB gate, a missing required note, or a held stored effect)",
      workItemTransitionBlockedSchema,
    ),
  },
});

const listWorkItemTransitionsRoute = createRoute({
  method: "get",
  operationId: "listWorkItemTransitions",
  path: "/work-items/{key}/transitions",
  tags: ["Work items"],
  summary: "List available transitions",
  description:
    "Exactly what this actor may do now, with reasons for anything blocked " +
    '(`workflows.md` § "The state select"). An illegal transition is absent, never ' +
    "shown disabled -- the UI never computes legality client-side.",
  middleware: [requireWorkItemReach()] as const,
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse(
      "The transitions this actor may take now",
      workItemTransitionsResponseSchema,
    ),
    403: errorResponse(
      "No workspace access, or missing work_item:read permission",
    ),
    404: errorResponse("Work item not found"),
  },
});

// `docs/03-features/comments-and-activity.md` (issue #27). `GET
// /api/work-items/{key}/activity` and the portal read route are NOT here -- see this
// PR's own body for what's built elsewhere (issue #23) and what has no portal-identity
// path to build against yet.
const createCommentRoute = createRoute({
  method: "post",
  operationId: "createWorkItemComment",
  path: "/work-items/{key}/comments",
  tags: ["Comments"],
  summary: "Create comment",
  description:
    "Add a comment to a work item (`CA-1`..`CA-11`). `visibility` is required, chosen " +
    "explicitly at composition -- `public` requires `comment:create`, `internal` requires " +
    "`comment:create_internal`.",
  middleware: [
    requireWorkItemReach("key", { deferApiKeyCapability: true }),
  ] as const,
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: createCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The created comment", commentSchema),
    400: errorResponse("Invalid body -- oversized, malformed, or a NUL byte"),
    403: errorResponse(
      "No workspace access, or missing comment:create/comment:create_internal " +
        "(depending on the chosen visibility)",
    ),
    404: errorResponse("Work item not found"),
  },
});

const commentMentionCandidatesRoute = createRoute({
  method: "get",
  operationId: "listWorkItemCommentMentionCandidates",
  path: "/work-items/{key}/comments/mention-candidates",
  tags: ["Comments"],
  summary: "List work-item comment mention candidates",
  description:
    "List people in this work item's workspace who can be considered for a comment mention. " +
    "Customer candidates are available only for public comments and only when they currently " +
    "reach this work item.",
  middleware: [
    requireWorkItemReach("key", { allowArchivedForRead: true }),
  ] as const,
  request: {
    params: workItemKeyParam,
    query: commentMentionCandidatesQuery,
  },
  responses: {
    200: jsonResponse(
      "Scoped comment mention candidates",
      commentMentionCandidatesSchema,
    ),
    400: errorResponse("Invalid comment visibility"),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Work item not found"),
  },
});

const commentMentionPreflightRoute = createRoute({
  method: "post",
  operationId: "preflightWorkItemCommentMentions",
  path: "/work-items/{key}/comments/mention-preflight",
  tags: ["Comments"],
  summary: "Check work-item comment mention reach",
  description:
    "Return selected person ids split by current work-item reach. Unknown, inactive, " +
    "non-member and out-of-scope ids are indistinguishable from inaccessible people.",
  middleware: [requireWorkItemReach()] as const,
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: commentMentionPreflightBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Mention reach preflight",
      commentMentionPreflightResponseSchema,
    ),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing work_item:read permission"),
    404: errorResponse("Work item not found"),
  },
});

const updateCommentRoute = createRoute({
  method: "patch",
  operationId: "updateWorkItemComment",
  path: "/comments/{id}",
  tags: ["Comments"],
  summary: "Update comment",
  description:
    "Edit a comment's body (`CA-17`). The author may edit within 15 minutes of " +
    "posting (`comment:update_own`); `comment:update_any` edits anyone's, any time. " +
    "Omitting `body` is a write-free no-op after those checks. Visibility cannot be changed (`CA-4`) -- this route has no `visibility` field.",
  middleware: [requireCommentReach()] as const,
  request: {
    params: commentIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateCommentBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated comment", commentSchema),
    400: errorResponse("Invalid body -- oversized, malformed, or a NUL byte"),
    403: errorResponse(
      "Not the author within the edit window, or missing comment:update_own/" +
        "comment:update_any",
    ),
    404: errorResponse("Comment not found"),
  },
});

const deleteCommentRoute = createRoute({
  method: "delete",
  operationId: "deleteWorkItemComment",
  path: "/comments/{id}",
  tags: ["Comments"],
  summary: "Delete comment",
  description:
    "Request comment deletion (`CA-18`). Explicit pending-action confirmation tombstones the comment; the request preserves its body. " +
    "`comment:delete_own` deletes the author's own; `comment:delete_any` deletes " +
    "anyone's. Idempotent on an already-deleted comment.",
  middleware: [requireCommentReach()] as const,
  request: { params: commentIdParam },
  responses: {
    202: jsonResponse(
      "Deletion awaits explicit requester confirmation",
      pendingDeletionRequestSchema,
    ),
    409: errorResponse("A deletion approval is already pending"),
    403: errorResponse(
      "Not the author, or missing comment:delete_own/comment:delete_any",
    ),
    404: errorResponse("Comment not found"),
  },
});

// Runs before the feature check, so an under-scoped key learns nothing about the switch.
const requireTimelineKeyScope: MiddlewareHandler = async (c, next) => {
  const apiKey = c.get("apiKey");
  if (
    !apiKeyHasCapabilityScope(apiKey, "work_item:read") ||
    !apiKeyHasCapabilityScope(apiKey, "project:read")
  )
    throw new HTTPException(403, {
      message: "Missing work_item:read or project:read permission",
    });
  await next();
};

const workspaceTimelineRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceTimeline",
  path: "/workspaces/{workspaceId}/timeline",
  tags: ["Work items"],
  summary: "List reachable work items and milestones for a workspace timeline",
  middleware: [
    workspaceAccess.fromParam("workspaceId"),
    requireReachFilteredList,
    requireTimelineKeyScope,
    requireWorkspaceFeature("feature.timeline"),
  ],
  request: {
    params: workspaceIdParam,
    query: z.object({
      from: z.string(),
      to: z.string(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
      cursor: z.string().optional(),
      includeUndated: z.enum(["true", "false"]).optional(),
    }),
  },
  responses: {
    200: jsonResponse(
      "A bounded page of reachable timeline items",
      z.object({
        items: z.array(
          z.object({
            id: z.string(),
            key: z.string(),
            title: z.string(),
            projectId: z.string(),
            projectKey: z.string(),
            projectName: z.string(),
            stateId: z.string(),
            stateGroup: z.string(),
            stateColor: z.string().nullable(),
            startDate: z.date().nullable(),
            dueDate: z.date().nullable(),
            assigneeId: z.string().nullable(),
            assigneeName: z.string().nullable(),
          }),
        ),
        milestones: z.array(
          z.object({
            id: z.string(),
            projectId: z.string(),
            projectKey: z.string(),
            projectName: z.string(),
            name: z.string(),
            date: z.date(),
          }),
        ),
        milestonesTruncated: z.boolean(),
        nextCursor: z.string().nullable(),
        outsideRangeCount: z.number(),
        undatedCount: z.number(),
      }),
    ),
    400: errorResponse("Invalid timeline range or cursor"),
    403: errorResponse(
      "Not a workspace member, or missing work_item:read or project:read",
    ),
    404: errorResponse("The timeline feature is off"),
  },
});

const workItem = apiRouter<
  BaseVariables & {
    workspaceId: string;
    workItemId: string;
    projectId: string;
  }
>()
  .openapi(workspaceTimelineRoute, async (c) => {
    const query = c.req.valid("query");
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const workspaceId = c.get("workspaceId");
    return c.json(
      await getWorkspaceTimeline({
        userId: c.get("userId"),
        apiKey: c.get("apiKey"),
        impersonatedBy: session?.impersonatedBy,
        workspaceId,
        reachableProjectIds: await listReachOf(c).reachableProjectIds([
          workspaceId,
        ]),
        from: query.from,
        to: query.to,
        limit: query.limit,
        cursor: query.cursor,
        includeUndated: query.includeUndated === "true",
      }),
      200,
    );
  })
  .openapi(createWorkItemRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const {
      typeId,
      title,
      description,
      priority,
      startDate,
      dueDate,
      labelIds,
      assigneeId,
      templateId,
      customFields,
      requesterId,
      customerVisibility,
    } = c.req.valid("json");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );
    // `WI-5`: explicit fields win; the template only fills what the request left out.
    const template = templateId
      ? await loadTemplateForCreate(workspaceId, templateId, typeId)
      : undefined;
    const created = await createWorkItem({
      projectId,
      workspaceId,
      typeId,
      title,
      description:
        description === undefined && template
          ? (template.description ?? undefined)
          : description,
      priority,
      startDate,
      dueDate,
      labelIds,
      assigneeId,
      ...(requesterId !== undefined ? { requesterId } : {}),
      ...(customerVisibility !== undefined ? { customerVisibility } : {}),
      afterInsert: async (tx, inserted) => {
        const templateDefaults = template
          ? await applyTemplateInTransaction(tx, template, inserted, {
              applyLabels: labelIds === undefined,
              actorId,
              actorType,
            })
          : undefined;
        // CF-4/CF-5: required fields block creation; template values fill what the request left out ahead of defaults.
        await applyWorkItemFieldValues(tx, inserted, customFields, {
          create: true,
          enforceRequired: true,
          templateDefaults,
        });
      },
      authorization: {
        userId: c.get("userId"),
        apiKey: c.get("apiKey"),
        impersonatedBy: (
          c.get("session") as { impersonatedBy?: string | null } | null
        )?.impersonatedBy,
      },
      actorId,
      actorType,
    });
    return c.json(created, 200);
  })
  .openapi(listWorkItemsRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const query = c.req.valid("query");
    const timing = new ServerTiming();
    const result = await listWorkItems(
      projectId,
      workspaceId,
      c.get("userId"),
      query,
      timing,
    );
    c.header("Server-Timing", timing.header());
    return c.json(result, 200);
  })
  .openapi(searchWorkItemsRoute, async (c) => {
    const body = c.req.valid("json");
    const query = validateWorkItemSearchQuery(body.query);
    const session = c.get("session") as
      | { impersonatedBy?: string | null }
      | null
      | undefined;
    const result: z.infer<typeof workItemListResponseSchema> =
      await searchWorkItems({
        userId: c.get("userId"),
        apiKey: c.get("apiKey"),
        impersonatedBy: session?.impersonatedBy,
        workspaceId: c.get("workspaceId"),
        query,
        limit: body.limit ?? 50,
        cursor: body.cursor ?? undefined,
      });
    return c.json(result, 200);
  })
  .openapi(exportWorkItemsRoute, async (c) => {
    const userId = c.get("userId");
    if (!checkAndRecordExportRateLimit(userId)) {
      return c.json(
        {
          code: "rate_limited",
          message:
            "Too many exports requested. Please wait a minute before trying again.",
        },
        429,
      );
    }

    const body = c.req.valid("json");
    const query = validateWorkItemSearchQuery(body.query);
    const columns = exportColumns(query);
    const workspaceId = c.get("workspaceId");
    const apiKey = c.get("apiKey");
    const session = c.get("session") as
      | { impersonatedBy?: string | null }
      | null
      | undefined;
    const deadline = Date.now() + EXPORT_QUERY_TIMEOUT_MS;
    const firstPage = await withExportTimeout(
      searchWorkItems({
        userId,
        apiKey,
        impersonatedBy: session?.impersonatedBy,
        workspaceId,
        query,
        limit: 200,
      }),
      deadline,
    );

    if (firstPage.meta.total > EXPORT_MAX_ROWS) {
      return c.json(
        {
          code: "export_limit_exceeded",
          message: `Export matches ${firstPage.meta.total.toLocaleString()} items, which exceeds the ${EXPORT_MAX_ROWS.toLocaleString()}-row limit. Narrow your filters and try again.`,
          total: firstPage.meta.total,
          limit: EXPORT_MAX_ROWS,
        },
        422,
      );
    }

    const { actorId, actorType } = resolveActor(userId, apiKey);
    try {
      await appendAuditLog(db, {
        actorId,
        actorType,
        apiKeyId: apiKey?.id ?? null,
        impersonatorId: session?.impersonatedBy ?? null,
        workspaceId,
        action: "work_item.exported",
        entityType: "work_item_view",
        entityId: "workspace",
        after: { format: "csv", count: firstPage.meta.total, columns },
      });
    } catch {
      recordAuditWriteFailure("mutation");
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    }

    const toExportRows = (rows: typeof firstPage.data) =>
      rows.map((row) => ({
        key: row.key,
        projectId: row.projectId,
        title: row.title,
        stateName: row.stateName,
        assigneeName: row.assigneeName,
        priority: row.priority,
        dueDate: row.dueDate?.toISOString().slice(0, 10) ?? null,
        customFieldValues: row.customFieldValues,
      }));

    const encoder = new TextEncoder();
    let cursor = firstPage.page.hasMore
      ? (firstPage.page.nextCursor ?? undefined)
      : undefined;
    if (firstPage.page.hasMore && !cursor) {
      throw new Error("Export pagination ended without a cursor");
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            workItemsCsvHeader(columns, firstPage.customFieldColumns),
          ),
        );
        const firstChunk = workItemsCsvRows(
          toExportRows(firstPage.data),
          columns,
          firstPage.customFieldColumns,
          firstPage.customFieldPeople,
        );
        if (firstChunk) controller.enqueue(encoder.encode(firstChunk));
        if (!cursor) controller.close();
      },
      async pull(controller) {
        if (!cursor) {
          controller.close();
          return;
        }
        const page = await withExportTimeout(
          searchWorkItems({
            userId,
            apiKey,
            impersonatedBy: session?.impersonatedBy,
            workspaceId,
            query,
            limit: 200,
            cursor,
          }),
          deadline,
        );
        const chunk = workItemsCsvRows(
          toExportRows(page.data),
          columns,
          page.customFieldColumns,
          page.customFieldPeople,
        );
        if (chunk) controller.enqueue(encoder.encode(chunk));
        cursor = page.page.hasMore
          ? (page.page.nextCursor ?? undefined)
          : undefined;
        if (page.page.hasMore && !cursor) {
          throw new Error("Export pagination ended without a cursor");
        }
        if (!cursor || page.data.length === 0) {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="work-items.csv"',
      },
    });
  })
  .openapi(getWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const item = await getWorkItemByKey(key, workspaceId);
    return c.json(item, 200);
  })
  .openapi(getWorkItemLabelsRoute, async (c) =>
    c.json(
      await listWorkItemLabels(c.req.valid("param").key, c.get("workspaceId"), {
        allowArchivedForRead: true,
      }),
      200,
    ),
  )
  .openapi(getWorkItemSlaRoute, async (c) => {
    const { key } = c.req.valid("param");
    const item = await getWorkItemSla(key, c.get("workspaceId"));
    return c.json(workItemSlaSchema.parse(item), 200);
  })
  .openapi(listCreatableWorkItemTypesRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(
      await listCreatableWorkItemTypes(c.get("workspaceId"), projectId),
      200,
    );
  })
  .openapi(listWorkItemTypesRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    const types = await listWorkItemTypes(workspaceId);
    return c.json(types, 200);
  })
  .openapi(updateWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const assertedVersion = Number(ifMatch.replaceAll('"', ""));
    const {
      title,
      description,
      priority,
      startDate,
      dueDate,
      labelIds,
      customFields,
      requesterId,
      customerVisibility,
    } = c.req.valid("json");

    // Field-level authority, on top of the route's `work_item:update` gate above: rbac.md
    // scopes `priority` specifically to `work_item:set_priority`, not `work_item:update` --
    // see `assertCallerHasCapability`'s own doc comment for why this cannot be a second
    // `middleware` entry (the body isn't parsed yet when `middleware` runs). Runs BEFORE
    // `updateWorkItem` so a caller who fails it writes nothing -- no partial update of the
    // other fields.
    if (priority !== undefined) {
      await assertCallerHasCapability(
        workspaceId,
        c.get("userId"),
        "work_item:set_priority",
        capabilityCredential(c.get("apiKey")),
      );
    }

    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const updated = await updateWorkItem(
        key,
        workspaceId,
        assertedVersion,
        actorId,
        actorType,
        {
          title,
          description,
          priority,
          startDate,
          dueDate,
          labelIds,
          customFields,
          requesterId,
          customerVisibility,
        },
        {
          apiKeyId: c.get("apiKey")?.id ?? null,
          origin: auditOriginForApiKey(c.get("apiKey")),
        },
      );
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(listRequesterCandidatesRoute, async (c) =>
    c.json(
      await listProjectRequesterCandidates(db, c.req.valid("param").projectId),
      200,
    ),
  )
  .openapi(listAssignablePeopleRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");

    const liveProject = await findLiveProject(db, workspaceId, projectId);
    if (!liveProject) {
      throw new HTTPException(404, { message: "Project not found" });
    }
    if (liveProject.archivedAt !== null) {
      return c.json([], 200);
    }

    // The caller's personal id -- resolved as the STAFF person for this user who is on
    // THIS PROJECT'S roster, deterministically. Written this way on the PR #362
    // review's L4 ask, with one correction the review's premise needed: the reviewer
    // read `person_userId_idx` as a plain index and concluded an unordered `LIMIT 1`
    // could pick the wrong row for a user with two person rows. The schema also carries
    // `person_user_unique` (a partial UNIQUE index, migration 0053) whose own comment
    // says "one `user_id` may back at most one `person` row anywhere" precisely so
    // resolveIdentity cannot resolve arbitrarily -- so the multi-row tie is not
    // reachable today. The resolution above is kept anyway, because it makes the id the
    // self branch uses the SAME fact the roster is built from (staff, on this roster),
    // instead of relying on a constraint defined in another file to stay deterministic.
    // PR-2: a member of an ancestor project is on this project's roster too.
    const rosterProjectIds = [
      projectId,
      ...(await loadProjectAncestorIds(db, workspaceId, projectId)),
    ];
    const [callerPerson] = await db
      .select({ id: personTable.id })
      .from(personTable)
      .innerJoin(membershipTable, eq(membershipTable.personId, personTable.id))
      .where(
        and(
          eq(personTable.userId, userId),
          eq(personTable.side, "staff"),
          eq(membershipTable.scope, "project"),
          inArray(membershipTable.scopeId, rosterProjectIds),
        ),
      )
      .orderBy(personTable.createdAt)
      .limit(1);

    // Match write authority: effective project role (including ancestors) and key ceiling.
    const authority = await resolveWorkItemProjectAuthority(
      c,
      userId,
      workspaceId,
      projectId,
    );
    const canAssignAnyone = authority?.can("work_item:assign") ?? false;
    const canSelfAssign = authority?.can("work_item:update") ?? false;

    let readableProjectIds: string[] = [];
    if (authority && (canAssignAnyone || canSelfAssign)) {
      const reach = await callerReach(c, userId);
      const projects = await reach.projectFactsFor([workspaceId]);
      readableProjectIds = projects
        .filter((project) => {
          if (project.deleted) return false;
          const facts = {
            projectId: project.id,
            workspaceId: project.workspaceId,
            organisationId: project.organisationId,
            ancestorProjectIds: project.ancestorProjectIds,
            ownerTeamId: project.ownerTeamId,
          };
          return (
            reaches(authority.identity, facts) &&
            hasProjectReadCapability(
              authority.identity,
              "work_item:read",
              "work_item",
              facts,
            )
          );
        })
        .map((project) => project.id);
    }

    const people = await listAssignablePeople({
      projectId,
      workspaceId,
      callerPersonId: callerPerson?.id ?? null,
      callerCanAssignAnyone: canAssignAnyone,
      callerCanSelfAssign: canSelfAssign,
      readableProjectIds,
    });
    return c.json(people, 200);
  })
  .openapi(assignWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const projectId = c.get("projectId");
    const workItemId = c.get("workItemId");
    const { assigneeId, expectedCurrentAssigneeId } = c.req.valid("json");
    const userId = c.get("userId");

    // `AS-2`'s self-branch: `work_item:update` covers assigning the item to the CALLER.
    // The predicate is the one `./policy.ts` declares
    // (`body.assigneeId === identity.personId`), evaluated against the effective project
    // authority (respecting `project-lead` promotions as well as project overrides).
    const authority = projectId
      ? await resolveWorkItemProjectAuthority(
          c,
          userId,
          workspaceId,
          projectId,
          workItemId,
        )
      : null;
    const allowed =
      authority !== null &&
      (authority.can("work_item:assign") ||
        (authority.identity.personId === assigneeId &&
          authority.can("work_item:update")));
    if (!allowed) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }

    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const assigned = await assignWorkItem(
        key,
        workspaceId,
        actorId,
        actorType,
        authority.identity.personId,
        {
          assigneeId,
          expectedCurrentAssigneeId,
          expectedProjectId: projectId,
          auditOrigin: auditOriginForApiKey(c.get("apiKey")),
        },
      );
      return c.json(assigned, 200);
    } catch (error) {
      if (error instanceof WorkItemAssigneeConflictError) {
        return c.json(
          {
            message: error.message,
            key: error.key,
            currentAssigneeId: error.currentAssigneeId,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(setWorkItemParentRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const assertedVersion =
      ifMatch === undefined ? undefined : Number(ifMatch.replaceAll('"', ""));
    const { parentKey } = c.req.valid("json");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const updated = await setWorkItemParent(
        key,
        workspaceId,
        parentKey,
        actorId,
        actorType,
        assertedVersion,
      );
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(detachWorkItemParentRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const assertedVersion =
      ifMatch === undefined ? undefined : Number(ifMatch.replaceAll('"', ""));
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const updated = await detachWorkItemParent(
        key,
        workspaceId,
        actorId,
        actorType,
        assertedVersion,
      );
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(setWorkItemParentV2Route, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const assertedVersion = Number(ifMatch.replaceAll('"', ""));
    const { parentKey } = c.req.valid("json");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const updated = await setWorkItemParent(
        key,
        workspaceId,
        parentKey,
        actorId,
        actorType,
        assertedVersion,
      );
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(detachWorkItemParentV2Route, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const assertedVersion = Number(ifMatch.replaceAll('"', ""));
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      const updated = await detachWorkItemParent(
        key,
        workspaceId,
        actorId,
        actorType,
        assertedVersion,
      );
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(listWorkItemTemplatesRoute, async (c) => {
    const rows = await workItemTemplateService.listLive(c.get("workspaceId"));
    return c.json(
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        typeId: row.typeId,
        title: row.title,
        hasChecklist: row.checklistTemplateId !== null,
      })),
      200,
    );
  })
  .openapi(manageWorkItemTemplatesRoute, async (c) => {
    const { includeArchived } = c.req.valid("query");
    return c.json(
      await workItemTemplateService.listForManagement(
        c.get("workspaceId"),
        includeArchived === "true",
      ),
      200,
    );
  })
  .openapi(createWorkItemTemplateRoute, async (c) =>
    c.json(
      await workItemTemplateService.create(
        c.get("workspaceId"),
        c.req.valid("json"),
      ),
      200,
    ),
  )
  .openapi(updateWorkItemTemplateRoute, async (c) =>
    c.json(
      await workItemTemplateService.update(
        c.get("workspaceId"),
        c.req.valid("param").id,
        c.req.valid("json"),
      ),
      200,
    ),
  )
  .openapi(archiveWorkItemTemplateRoute, async (c) =>
    c.json(
      await workItemTemplateService.archive(
        c.get("workspaceId"),
        c.req.valid("param").id,
      ),
      200,
    ),
  )
  .openapi(listChecklistTemplatesRoute, async (c) =>
    c.json(
      await checklistTemplateService.list(
        c.get("workspaceId"),
        c.req.valid("query").includeArchived === "true",
      ),
      200,
    ),
  )
  .openapi(createChecklistTemplateRoute, async (c) => {
    const { name, items } = c.req.valid("json");
    return c.json(
      await checklistTemplateService.create(c.get("workspaceId"), name, items),
      200,
    );
  })
  .openapi(updateChecklistTemplateRoute, async (c) =>
    c.json(
      await checklistTemplateService.update(
        c.get("workspaceId"),
        c.req.valid("param").id,
        c.req.valid("json"),
      ),
      200,
    ),
  )
  .openapi(archiveChecklistTemplateRoute, async (c) =>
    c.json(
      await checklistTemplateService.archive(
        c.get("workspaceId"),
        c.req.valid("param").id,
      ),
      200,
    ),
  )
  .openapi(moveWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const { targetProjectId, moveChildren } = c.req.valid("json");
    const userId = c.get("userId");
    const { actorId, actorType } = resolveActor(userId, c.get("apiKey"));
    const target = await authoriseMoveTarget(
      c,
      userId,
      workspaceId,
      targetProjectId,
    );
    try {
      const moved = await moveWorkItem({
        key,
        workspaceId,
        authorisedSourceProjectId: c.get("projectId"),
        target,
        moveChildren,
        assertedVersion: Number(ifMatch.replaceAll('"', "")),
        actorId,
        actorType,
      });
      return c.json(moved, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(archiveWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );
    try {
      const archived = await archiveWorkItem(
        key,
        workspaceId,
        actorId,
        actorType,
        { assertedVersion: Number(ifMatch.replaceAll('"', "")) },
      );
      return c.json(archived, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(restoreWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { "if-match": ifMatch } = c.req.valid("header");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );
    try {
      const restored = await restoreWorkItem(
        key,
        workspaceId,
        Number(ifMatch.replaceAll('"', "")),
        actorId,
        actorType,
      );
      return c.json(restored, 200);
    } catch (error) {
      if (error instanceof WorkItemVersionConflictError) {
        return c.json(
          {
            message: error.message,
            assertedVersion: error.assertedVersion,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(hierarchyChildrenRoute, async (c) => {
    const { key } = c.req.valid("param");
    const userId = c.get("userId");
    if (!userId) throw new HTTPException(401, { message: "Unauthorized" });
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const identity = await resolveRequestIdentity({
      userId,
      apiKey: c.get("apiKey"),
      impersonatedBy: session?.impersonatedBy,
    });
    if (!identity)
      throw new HTTPException(403, { message: "Insufficient permissions" });
    const result = await listHierarchyChildren(
      identity,
      key,
      c.get("workspaceId"),
      { ...c.req.valid("query"), allowArchivedForRead: true },
    );
    return c.json(result, 200);
  })
  .openapi(getWorkItemTreeRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const tree = await getWorkItemTree(key, workspaceId);
    return c.json(tree, 200);
  })
  .openapi(deleteWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    const apiKey = c.get("apiKey");
    const session = c.get("session");
    const requesterPersonId = await requirePendingActionRequesterIdentity(
      userId,
      apiKey,
    );
    const pending = await createPendingAction({
      requesterPersonId,
      credentialType: apiKey ? "api_key" : "session",
      credentialId: apiKey?.id ?? session?.id ?? null,
      origin: apiKey ? "api" : "web",
      action: "delete",
      routeKey: "DELETE /api/work-items/{key}",
      targetType: "work_item",
      targetIds: [key],
      workspaceId,
      actorId: userId,
      actorType: apiKey ? "api_key" : "person",
      actorIp: clientIpForContext(c),
      userAgent: c.req.header("user-agent") ?? null,
    });
    return c.json(pendingDeletionRequestSchema.parse(pending), 202);
  })
  .openapi(rankWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { beforeId, afterId } = c.req.valid("json");
    const ranked = await rankWorkItem(key, workspaceId, {
      beforeId,
      afterId,
    });
    return c.json(ranked, 200);
  })
  .openapi(watchWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    const state = await watchWorkItem(key, workspaceId, userId);
    return c.json(state, 200);
  })
  .openapi(unwatchWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    const state = await unwatchWorkItem(key, workspaceId, userId);
    return c.json(state, 200);
  })
  .openapi(bulkWorkItemsRoute, async (c) => {
    // F3, Opus security review of PR #433: `workspaceId` here is read straight from
    // the request body, which `assertCallerHasCapability`'s own contract note (see
    // `require-workspace-capability.ts`) says never to do -- it can only check
    // authority IN the workspace it is given, not whether that's the workspace the
    // write actually lands in. Safe because every per-item controller independently
    // re-filters on this same `workspaceId` (a mismatched id finds no row and 404s per item).
    const {
      workspaceId,
      workItemKeys,
      operation,
      assigneeId,
      priority,
      toStateTemplateId,
      expectedCurrentAssigneeIds,
      labelId,
      dueDate,
      customerVisibility,
    } = c.req.valid("json");
    const userId = c.get("userId");

    const authority = await assertBulkWorkItemsRequestAuthority(c, {
      workspaceId,
      operation,
      workItemKeys,
    });
    const operationCapability = authority.capability;

    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    // MC-7: an MCP key assigning more than 50 work items does not write directly --
    // the request opens a pending action the key's owner approves in the agent UI.
    const apiKey = c.get("apiKey") as ApiKey | undefined;
    if (authority.pendingMcpAssign) {
      const mcpApiKey = requiredBulkAuthorityValue(apiKey, "apiKey");
      const requesterPersonId = requiredBulkAuthorityValue(
        authority.requesterPersonId,
        "requesterPersonId",
      );
      const result = await requestBulkWorkItemAssign({
        requesterPersonId,
        credentialType: "api_key",
        credentialId: mcpApiKey.id,
        origin: "api",
        action: "mcp_destructive",
        routeKey: "POST /api/work-items/bulk",
        targetType: BULK_WORK_ITEM_ASSIGN_TARGET,
        targetIds: authority.uniqueWorkItemKeys,
        workspaceId,
        bulkAssign: {
          assigneeId: assigneeId as string,
          ...(expectedCurrentAssigneeIds !== undefined
            ? { expectedCurrentAssigneeIds }
            : {}),
        },
        actorId,
        actorType: "api_key",
        actorIp: clientIpForContext(c),
        userAgent: c.req.header("user-agent") ?? null,
      });
      if (result.kind === "empty") return c.json(result.data, 200);
      return c.json(pendingMcpActionRequestSchema.parse(result.data), 202);
    }

    if (operation === "delete") {
      const apiKey = c.get("apiKey");
      const requesterPersonId = requiredBulkAuthorityValue(
        authority.requesterPersonId,
        "requesterPersonId",
      );
      const result = await requestBulkWorkItemDeletion({
        requesterPersonId,
        credentialType: apiKey ? "api_key" : "session",
        credentialId: apiKey?.id ?? c.get("session")?.id ?? null,
        origin: apiKey ? "api" : "web",
        action: "bulk_delete",
        routeKey: "POST /api/work-items/bulk",
        targetType: "work_item",
        targetIds: workItemKeys,
        workspaceId,
        actorId,
        actorType: apiKey ? "api_key" : "person",
        actorIp: clientIpForContext(c),
        userAgent: c.req.header("user-agent") ?? null,
      });
      if (result.kind === "empty") return c.json(result.data, 200);
      return c.json(pendingBulkDeletionRequestSchema.parse(result.data), 202);
    }

    const bulkAudit = auditRequestContext(c);
    let bulkOp: Parameters<typeof bulkWorkItems>[4];
    if (operation === "assign") {
      bulkOp = {
        operation: "assign",
        assigneeId: assigneeId as string,
        expectedCurrentAssigneeIds,
        auditOrigin: auditOriginForApiKey(c.get("apiKey")),
      };
    } else if (operation === "set_priority") {
      bulkOp = {
        operation: "set_priority",
        priority: priority ?? null,
      };
    } else if (operation === "add_label" || operation === "remove_label") {
      bulkOp = { operation, labelId: labelId as string };
    } else if (operation === "set_due_date") {
      bulkOp = { operation, dueDate: dueDate ?? null };
    } else if (operation === "set_customer_visibility") {
      bulkOp = {
        operation,
        customerVisibility: customerVisibility as "private" | "organisation",
      };
    } else if (operation === "archive") {
      bulkOp = { operation: "archive" };
    } else {
      bulkOp = {
        operation: "transition",
        toStateTemplateId: toStateTemplateId as string,
        identity: requiredBulkAuthorityValue(
          authority.transitionIdentity,
          "transitionIdentity",
        ),
        // P2R1-16: the same request facts the single-item transition route records.
        request: {
          auditOrigin: auditOriginForApiKey(c.get("apiKey")),
          apiKey: c.get("apiKey"),
          audit: bulkAudit,
        },
      };
    }

    const result = await bulkWorkItems(
      workspaceId,
      actorId,
      actorType,
      workItemKeys,
      bulkOp,
      await workItemBulkAuthoriser(c, userId, workspaceId, operationCapability),
      bulkAudit,
    );
    return c.json(result, 200);
  })
  .openapi(listWorkItemActivityRoute, async (c) => {
    const { key } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { cursor, limit, comment } = c.req.valid("query");
    const activity = await listWorkItemActivity(key, workspaceId, {
      cursor,
      limit,
      comment,
      allowArchivedForRead: true,
      viewer: {
        userId: c.get("userId"),
        apiKey: c.get("apiKey"),
        impersonated: Boolean(
          (c.get("session") as { impersonatedBy?: string | null } | null)
            ?.impersonatedBy,
        ),
      },
    });
    return c.json(activity, 200);
  })
  .openapi(unassignWorkItemRoute, async (c) => {
    const { key } = c.req.valid("param");
    const { expectedAssigneeId } = c.req.valid("query");
    const workspaceId = c.get("workspaceId");
    const projectId = c.get("projectId");
    const workItemId = c.get("workItemId");
    const userId = c.get("userId");

    if (!projectId) {
      throw new HTTPException(404, { message: "Work item not found" });
    }
    // `AS-2`'s row branch: `work_item:update` covers clearing the CALLER'S OWN
    // assignment. The predicate is the one `./policy.ts` declares
    // (`row.assignee_id === identity.personId`) and the fact lives on the LOADED ROW,
    // evaluated against the effective project authority after middleware reach/404.
    const [current] = await db
      .select({ assigneeId: workItemTable.assigneeId })
      .from(workItemTable)
      .where(
        and(
          eq(workItemTable.key, key),
          eq(workItemTable.workspaceId, workspaceId),
          eq(workItemTable.projectId, projectId),
          isNull(workItemTable.archivedAt),
          isNull(workItemTable.deletedAt),
        ),
      )
      .limit(1);
    if (current === undefined) {
      throw new HTTPException(404, { message: "Work item not found" });
    }
    const authority = projectId
      ? await resolveWorkItemProjectAuthority(
          c,
          userId,
          workspaceId,
          projectId,
          workItemId,
        )
      : null;
    const allowed =
      authority !== null &&
      (authority.can("work_item:assign") ||
        (current.assigneeId !== null &&
          authority.identity.personId === current.assigneeId &&
          authority.can("work_item:update")));
    if (!allowed) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }

    await assertProjectStillLive(db, projectId);

    // #723: a caller-supplied expected holder that is not the holder now is a stale screen.
    // Refused AFTER the capability decision (so the holder is never disclosed to a caller who may not act) and BEFORE the write, naming who holds it now, so a
    // stale view can never clear a holder someone else just set. (The controller's own
    // conditional UPDATE still closes the window after this read.)
    if (
      expectedAssigneeId !== undefined &&
      expectedAssigneeId !== current.assigneeId
    ) {
      const stale = new WorkItemAssigneeConflictError(key, current.assigneeId);
      return c.json(
        {
          message: stale.message,
          key: stale.key,
          currentAssigneeId: stale.currentAssigneeId,
        },
        409,
      );
    }

    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );

    try {
      // `current.assigneeId` -- the SAME value the branch above decided against -- is
      // what the controller pins its write to. Passing a fresh read instead was the
      // ordinary review's F1: a reassignment between the two made the pin name the new
      // holder, letting a `work_item:update` caller clear the wrong assignment.
      const cleared = await unassignWorkItem(
        key,
        workspaceId,
        actorId,
        actorType,
        current.assigneeId,
        projectId,
      );
      return c.json(cleared, 200);
    } catch (error) {
      if (error instanceof WorkItemAssigneeConflictError) {
        return c.json(
          {
            message: error.message,
            key: error.key,
            currentAssigneeId: error.currentAssigneeId,
          },
          409,
        );
      }
      throw error;
    }
  })
  .openapi(transitionWorkItemRoute, async (c) => {
    const workItemId = c.get("workItemId");
    const userId = c.get("userId");
    const { toStateTemplateId, note } = c.req.valid("json");
    const { actorId, actorType } = resolveActor(userId, c.get("apiKey"));
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const identity = await resolveRequestIdentity({
      userId,
      apiKey: c.get("apiKey"),
      impersonatedBy: session?.impersonatedBy,
    });
    if (!identity) throw new HTTPException(403, { message: "Forbidden" });

    try {
      const transitioned = await transitionWorkItem(
        workItemId,
        identity,
        identity.personId,
        actorId,
        actorType,
        {
          toStateTemplateId,
          note,
          auditOrigin: auditOriginForApiKey(c.get("apiKey")),
          apiKey: c.get("apiKey"),
          audit: auditRequestContext(c),
        },
      );
      return c.json(transitioned, 200);
    } catch (error) {
      if (error instanceof NoMatchingTransitionError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof TransitionConflictError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof SlaPauseConflictError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof TransitionBlockedError) {
        return c.json(
          { message: error.message, blockedBy: error.blockedBy },
          422,
        );
      }
      throw error;
    }
  })
  .openapi(listWorkItemTransitionsRoute, async (c) => {
    const workItemId = c.get("workItemId");
    const userId = c.get("userId");
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const identity = await resolveRequestIdentity({
      userId,
      apiKey: c.get("apiKey"),
      impersonatedBy: session?.impersonatedBy,
    });
    if (!identity) throw new HTTPException(403, { message: "Forbidden" });
    const offers = await listWorkItemTransitions(
      workItemId,
      identity,
      identity.personId,
      identity.side,
    );
    return c.json(offers, 200);
  })
  .openapi(createCommentRoute, async (c) => {
    const workItemId = c.get("workItemId");
    const workspaceId = c.get("workspaceId");
    const { body, visibility } = c.req.valid("json");
    const { actorId, actorType } = resolveActor(
      c.get("userId"),
      c.get("apiKey"),
    );
    const created = await createComment(
      workItemId,
      workspaceId,
      actorId,
      actorType,
      { body, visibility },
      c.get("apiKey"),
      auditRequestContext(c),
    );
    return c.json(created, 200);
  })
  .openapi(commentMentionCandidatesRoute, async (c) => {
    const { visibility } = c.req.valid("query");
    const candidates = await db.transaction(async (tx) => {
      const context = await findWorkItemMentionContext(
        tx,
        c.get("workItemId"),
        { allowArchivedForRead: true },
      );
      if (!context || context.workspaceId !== c.get("workspaceId")) {
        throw new HTTPException(404, { message: "Work item not found" });
      }
      return classifyWorkItemMentionPeople(tx, context, undefined, visibility);
    });
    return c.json(
      candidates.map(({ personId, name, image, side, reachable }) => ({
        personId,
        name,
        image,
        side,
        reachable,
      })),
      200,
    );
  })
  .openapi(commentMentionPreflightRoute, async (c) => {
    const { personIds, visibility } = c.req.valid("json");
    const requestedIds = [...new Set(personIds)];
    const candidates = await db.transaction(async (tx) => {
      const context = await findWorkItemMentionContext(tx, c.get("workItemId"));
      if (!context || context.workspaceId !== c.get("workspaceId")) {
        throw new HTTPException(404, { message: "Work item not found" });
      }
      return classifyWorkItemMentionPeople(
        tx,
        context,
        requestedIds,
        visibility,
        { includeUnreachableCustomers: true },
      );
    });
    const reachable = new Set(
      candidates
        .filter((candidate) => candidate.reachable)
        .map((candidate) => candidate.personId),
    );
    return c.json(
      {
        reachablePersonIds: requestedIds.filter((id) => reachable.has(id)),
        unreachablePersonIds: requestedIds.filter((id) => !reachable.has(id)),
      },
      200,
    );
  })
  .openapi(updateCommentRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const { body } = c.req.valid("json");
    const updated = await updateComment(
      id,
      workspaceId,
      c.get("userId"),
      body,
      c.get("apiKey"),
      Boolean(
        (c.get("session") as { impersonatedBy?: string | null } | null)
          ?.impersonatedBy,
      ),
    );
    return c.json(updated, 200);
  })
  .openapi(deleteCommentRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    const apiKey = c.get("apiKey");
    const requesterPersonId = await requirePendingActionRequesterIdentity(
      userId,
      apiKey,
    );
    const pending = await createPendingAction({
      requesterPersonId,
      credentialType: apiKey ? "api_key" : "session",
      credentialId: apiKey?.id ?? c.get("session")?.id ?? null,
      origin: apiKey ? "api" : "web",
      action: "delete",
      routeKey: "DELETE /api/comments/{id}",
      targetType: "comment",
      targetIds: [id],
      workspaceId,
      actorId: userId,
      actorType: apiKey ? "api_key" : "person",
      actorIp: clientIpForContext(c),
      userAgent: c.req.header("user-agent") ?? null,
    });
    return c.json(pendingDeletionRequestSchema.parse(pending), 202);
  });

export default workItem;
