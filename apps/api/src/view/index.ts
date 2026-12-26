import { HTTPException } from "hono/http-exception";
import { clientIpForContext } from "../api-key/enforce";
import { staffQueueRowSchema } from "../intake/response";
import {
  type ApiKey,
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import {
  createPendingAction,
  requirePendingActionRequesterIdentity,
} from "../pending-action/service";
import { callerReach } from "../utils/caller-reach";
import {
  listReachOf,
  requireReachContext,
  requireReachFilteredList,
} from "../utils/reach-filtered-list";
import type { ApiKeyPermissionScope } from "../utils/require-api-key-permission-scope";
import { requireWorkspaceCapability } from "../utils/require-workspace-capability";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { workItemListResponseSchema } from "../work-item/response";
import {
  assertCanDeleteView,
  savedViewEditGrants,
} from "./assert-can-edit-view";
import type { SavedViewAuditActor } from "./audit";
import createView from "./controllers/create-view";
import getView from "./controllers/get-view";
import listViews from "./controllers/list-views";
import pinView from "./controllers/pin-view";
import { countSavedView, runSavedView } from "./controllers/run-view";
import updateView from "./controllers/update-view";
import {
  assertSavedViewQueryReach,
  requireSavedViewQueryReach,
  savedViewQueryFilter,
} from "./query-reach";
import {
  revalidateCreateViewReplay,
  revalidateUpdateViewReplay,
} from "./replay";
import {
  findSavedViewById,
  listShareableViewTeamsForWorkspace,
  lockSavedViewByIdInTransaction,
} from "./repository";
import { requireSavedViewEditAccess } from "./require-saved-view-edit-access";
import { resolveCallerPersonId } from "./resolve-person-id";
import {
  pinnedViewIdsSchema,
  reachableSavedViewListSchema,
  savedViewSchema,
} from "./response";
import {
  createViewBody,
  listViewsQuery,
  listViewTeamAudiencesQuery,
  savedViewIdParam,
  updateViewBody,
} from "./schema";

const runViewQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(4096).optional(),
});

const submissionSavedViewResponseSchema = z.object({
  submissions: z.array(staffQueueRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
  meta: z.object({ total: z.number() }),
});
const runSavedViewResponseSchema = z.union([
  workItemListResponseSchema,
  submissionSavedViewResponseSchema,
]);

function savedViewAuditActor(
  userId: string,
  apiKeyId: string | undefined,
): SavedViewAuditActor {
  return {
    actorId: userId,
    actorType: apiKeyId ? "api_key" : "person",
    apiKeyId: apiKeyId ?? null,
  };
}

const listViewsRoute = createRoute({
  method: "get",
  operationId: "listViews",
  path: "/",
  tags: ["Views"],
  summary: "List saved views",
  description:
    "Every saved view the caller can reach in this workspace: their own, workspace-visible " +
    "views, and team views for teams they belong to (search-and-saved-views.md SV-15..18). " +
    "Each result includes the caller's restored pin state; pinned views are first (SV-20).",
  middleware: [
    workspaceAccess.fromQuery(),
    requireWorkspaceCapability("saved_view:read"),
    requireReachFilteredList,
  ] as const,
  request: { query: listViewsQuery },
  responses: {
    200: jsonResponse(
      "Reachable saved views with caller pin state",
      reachableSavedViewListSchema,
    ),
    400: errorResponse("workspaceId could not be determined"),
    403: errorResponse("Missing saved_view:read permission"),
  },
});

const listViewTeamAudiencesRoute = createRoute({
  method: "get",
  operationId: "listViewTeamAudiences",
  path: "/team-audiences",
  tags: ["Views"],
  summary: "List teams the caller can share views with",
  middleware: [
    workspaceAccess.fromQuery(),
    requireWorkspaceCapability("saved_view:share"),
  ] as const,
  request: { query: listViewTeamAudiencesQuery },
  responses: {
    200: jsonResponse(
      "Teams the caller belongs to in this workspace",
      z.object({
        data: z.array(z.object({ id: z.string(), name: z.string() })),
      }),
    ),
    400: errorResponse("workspaceId could not be determined"),
    403: errorResponse("Missing saved_view:share permission"),
  },
});

const createViewRoute = createRoute({
  method: "post",
  operationId: "createView",
  path: "/",
  tags: ["Views"],
  summary: "Create saved view",
  description:
    "A saved view is a stored search plus a presentation choice " +
    "(search-and-saved-views.md). A workspace-visible view additionally requires " +
    "workspace:manage_settings (SV-18); publishing a team view requires " +
    "saved_view:share and membership in that team.",
  middleware: [
    workspaceAccess.fromBody(),
    requireWorkspaceCapability("saved_view:create"),
    requireReachContext,
    revalidateCreateViewReplay,
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createViewBody } },
    },
  },
  responses: {
    200: jsonResponse("Saved view created", savedViewSchema),
    400: errorResponse(
      "Invalid body, workspaceId could not be determined, or scopeId does not belong to it",
    ),
    403: errorResponse(
      "Missing saved_view:create, saved_view:share, or workspace:manage_settings " +
        "permission, or missing membership in the target team",
    ),
  },
});

const getViewRoute = createRoute({
  method: "get",
  operationId: "getView",
  path: "/{id}",
  tags: ["Views"],
  summary: "Get saved view",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
    requireWorkspaceCapability("saved_view:read"),
  ] as const,
  request: { params: savedViewIdParam },
  responses: {
    200: jsonResponse("The saved view", savedViewSchema),
    400: errorResponse("id must not contain a NUL (\\u0000) byte"),
    403: errorResponse("Missing saved_view:read permission"),
    404: errorResponse("Saved view not found, or out of reach for this viewer"),
  },
});

const updateViewRoute = createRoute({
  method: "patch",
  operationId: "updateView",
  path: "/{id}",
  tags: ["Views"],
  summary: "Update saved view",
  description:
    "A caller with workspace:manage_settings, or the owner with saved_view:create, may " +
    "edit a view. A lead of the team a view is shared with may edit its name, layout and " +
    "query in a browser session with saved_view:create, but not its audience. " +
    "Changing a view's team audience additionally requires saved_view:share and " +
    "membership in the target team. Paired intake queue views must be edited through their queue.",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
    requireSavedViewEditAccess({ allowTeamLead: true }),
    revalidateUpdateViewReplay,
  ] as const,
  request: {
    params: savedViewIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateViewBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated saved view", savedViewSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Missing workspace:manage_settings and not the owner with saved_view:create or a " +
        "lead of the shared team, a team lead changing the audience, or missing " +
        "saved_view:share permission / membership in the target team",
    ),
    409: errorResponse(
      "Paired intake queue views must be edited through their queue",
    ),
    404: errorResponse("Saved view not found"),
  },
});

const pinViewRoute = createRoute({
  method: "post",
  operationId: "pinView",
  path: "/{id}/pin",
  tags: ["Views"],
  summary: "Toggle pinning a saved view",
  description: "SV-20. Toggles: pinning an already-pinned view unpins it.",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
  ] as const,
  request: { params: savedViewIdParam },
  responses: {
    200: jsonResponse(
      "The caller's pinned view ids for this workspace",
      pinnedViewIdsSchema,
    ),
    404: errorResponse("Saved view not found"),
  },
});

const runViewRoute = createRoute({
  method: "post",
  operationId: "runSavedView",
  path: "/{id}/run",
  tags: ["Views"],
  summary: "Run a saved view for the current viewer",
  description:
    "Executes the stored query for its entity with current work-item reach or intake triage capability.",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
    requireWorkspaceCapability("saved_view:read"),
  ] as const,
  request: { params: savedViewIdParam, query: runViewQuery },
  responses: {
    200: jsonResponse(
      "A page of reachable matching work items or submissions",
      runSavedViewResponseSchema,
    ),
    404: errorResponse("Saved view not found or out of reach"),
    422: errorResponse("Saved query contains unsupported filters or scope"),
  },
});

const countViewRoute = createRoute({
  method: "get",
  operationId: "countSavedView",
  path: "/{id}/count",
  tags: ["Views"],
  summary: "Count reachable items matching a saved view",
  description:
    "The count uses current work-item reach or intake triage capability. When Valkey is configured, an authorized count may be cached for up to 30 seconds.",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
    requireWorkspaceCapability("saved_view:read"),
  ] as const,
  request: { params: savedViewIdParam },
  responses: {
    200: jsonResponse(
      "Reachable matching work-item count",
      z.object({ count: z.number().int().nonnegative() }),
    ),
    404: errorResponse("Saved view not found or out of reach"),
    422: errorResponse("Saved query contains unsupported filters or scope"),
  },
});

const deleteViewRoute = createRoute({
  method: "delete",
  operationId: "requestDeleteView",
  path: "/{id}",
  tags: ["Views"],
  summary: "Request saved-view deletion",
  description:
    "Creates a pending action and returns 202. The saved view remains available until the requester approves it in a browser session (pending-actions.md PA-1..PA-6).",
  middleware: [
    workspaceAccess.fromSavedView(),
    requireSavedViewQueryReach,
    requireSavedViewEditAccess(),
  ] as const,
  request: { params: savedViewIdParam },
  responses: {
    202: jsonResponse(
      "Pending approval; no saved-view data is deleted yet",
      z.object({
        pendingActionId: z.string(),
        action: z.literal("delete"),
        summary: z.record(z.string(), z.unknown()),
        confirmation: z.literal("click"),
        expiresAt: z.string().datetime(),
        approveUrl: z.string(),
      }),
    ),
    403: errorResponse(
      "Missing workspace:manage_settings and not the owner with saved_view:create",
    ),
    404: errorResponse("Saved view not found"),
    409: errorResponse("A pending saved-view deletion already exists"),
  },
});

const view = apiRouter()
  .openapi(listViewTeamAudiencesRoute, async (c) => {
    const { workspaceId } = c.req.valid("query");
    const data = await listShareableViewTeamsForWorkspace(
      workspaceId,
      c.get("userId"),
    );
    return c.json({ data }, 200);
  })
  .openapi(listViewsRoute, async (c) => {
    const { workspaceId } = c.req.valid("query");
    const personId = await resolveCallerPersonId(c.get("userId"));
    const reach = listReachOf(c);
    const response: z.infer<typeof reachableSavedViewListSchema> =
      await listViews(
        workspaceId,
        personId,
        c.get("userId"),
        await reach.reachableProjectIds([workspaceId]),
        c.get("apiKey") as ApiKeyPermissionScope | undefined,
      );
    const freshReach = await callerReach(c, c.get("userId") as string);
    const currentIds = new Set(
      await freshReach.reachableProjectIds([workspaceId]),
    );
    const visible = await savedViewQueryFilter(freshReach, workspaceId);
    return c.json(
      response.filter(
        (row) =>
          (row.scope !== "project" || currentIds.has(row.scopeId)) &&
          visible(row.query),
      ),
      200,
    );
  })
  .openapi(createViewRoute, async (c) => {
    const body = c.req.valid("json");
    const userId = c.get("userId") as string;
    const personId = await resolveCallerPersonId(userId);
    const actor = savedViewAuditActor(userId, c.get("apiKey")?.id);
    const response: z.infer<typeof savedViewSchema> = await createView(
      body,
      personId,
      userId,
      actor,
      c.get("apiKey") as ApiKeyPermissionScope | undefined,
      listReachOf(c),
    );
    return c.json({ ...response, canEdit: true }, 200);
  })
  .openapi(getViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId");
    const personId = await resolveCallerPersonId(userId);
    const response: z.infer<typeof savedViewSchema> = await getView(
      id,
      personId,
      userId,
    );
    await assertSavedViewQueryReach(c, response);
    const grantFor = await savedViewEditGrants(
      response.workspaceId,
      personId,
      userId,
      c.get("apiKey") as ApiKeyPermissionScope | undefined,
    );
    return c.json(
      {
        ...response,
        canEdit: !response.queuePairId && grantFor(response) !== null,
      },
      200,
    );
  })
  .openapi(updateViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const userId = c.get("userId");
    const personId = await resolveCallerPersonId(userId);
    const actor = savedViewAuditActor(userId, c.get("apiKey")?.id);
    const response: z.infer<typeof savedViewSchema> = await updateView(
      id,
      body,
      personId,
      userId,
      actor,
      c.get("apiKey") as ApiKeyPermissionScope | undefined,
      (row, tx) => assertSavedViewQueryReach(c, row, tx),
    );
    return c.json({ ...response, canEdit: true }, 200);
  })
  .openapi(pinViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId");
    const personId = await resolveCallerPersonId(userId);
    const actor = savedViewAuditActor(userId, c.get("apiKey")?.id);
    return c.json(
      await pinView(id, personId, userId, actor, (row, tx) =>
        assertSavedViewQueryReach(c, row, tx),
      ),
      200,
    );
  })
  .openapi(runViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const userId = c.get("userId") as string;
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const personId = await resolveCallerPersonId(userId);
    const result: z.infer<typeof runSavedViewResponseSchema> =
      await runSavedView({
        id,
        personId,
        userId,
        apiKey: c.get("apiKey") as ApiKey | undefined,
        impersonatedBy: session?.impersonatedBy,
        assertQueryReach: (row) => assertSavedViewQueryReach(c, row),
        limit: query.limit,
        cursor: query.cursor,
      });
    return c.json(result, 200);
  })
  .openapi(countViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const personId = await resolveCallerPersonId(userId);
    const result = await countSavedView({
      id,
      personId,
      userId,
      apiKey: c.get("apiKey") as ApiKey | undefined,
      impersonatedBy: session?.impersonatedBy,
      assertQueryReach: (row) => assertSavedViewQueryReach(c, row),
    });
    return c.json(result, 200);
  })
  .openapi(deleteViewRoute, async (c) => {
    const { id } = c.req.valid("param");
    const existing = await findSavedViewById(id);
    if (existing) await assertSavedViewQueryReach(c, existing);
    if (existing?.queuePairId) {
      throw new HTTPException(409, {
        message:
          "This saved view belongs to an intake queue; edit the queue instead",
      });
    }
    const userId = c.get("userId") as string;
    const apiKey = c.get("apiKey") as ApiKey | undefined;
    const session = c.get("session") as { id?: string } | null;
    const requesterPersonId = await requirePendingActionRequesterIdentity(
      userId,
      apiKey,
    );
    const created = await createPendingAction(
      {
        requesterPersonId,
        credentialType: apiKey ? "api_key" : "session",
        credentialId: apiKey?.id ?? session?.id ?? null,
        origin: apiKey ? "api" : "web",
        action: "delete",
        routeKey: "DELETE /api/views/{id}",
        targetType: "saved_view",
        targetIds: [id],
        workspaceId: (c as unknown as { get(key: "workspaceId"): string }).get(
          "workspaceId",
        ),
        projectId: null,
        organisationId: null,
        actorId: userId,
        actorType: apiKey ? "api_key" : "person",
        actorIp: clientIpForContext(c),
        userAgent: c.req.header("user-agent") ?? null,
      },
      async (tx) => {
        const locked = await lockSavedViewByIdInTransaction(tx, id);
        if (!locked)
          throw new HTTPException(404, { message: "Saved view not found" });
        await assertCanDeleteView(
          locked,
          requesterPersonId,
          userId,
          apiKey,
          tx,
        );
        await assertSavedViewQueryReach(c, locked, tx);
      },
    );
    return c.json(
      z
        .object({
          pendingActionId: z.string(),
          action: z.literal("delete"),
          summary: z.record(z.string(), z.unknown()),
          confirmation: z.literal("click"),
          expiresAt: z.string().datetime(),
          approveUrl: z.string(),
        })
        .parse(created),
      202,
    );
  });

export default view;
