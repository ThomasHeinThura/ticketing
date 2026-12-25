import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  approveImportChunk,
  approveImportRun,
} from "../imports/pending-action";
import {
  type ApiKey,
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { normaliseTraceId } from "../permissions/shadow-middleware";
import { requireSessionOnly } from "../utils/require-session-only";
import { resolvePendingActionApprovalContract } from "./approval-contract";
import { approveAttachmentDeletion } from "./attachment-deletion-target";
import { approveBulkWorkItemAssign } from "./bulk-work-item-assign-target";
import { approveBulkWorkItemDeletion } from "./bulk-work-item-deletion-target";
import { approveCommentDeletion } from "./comment-deletion-target";
import {
  approveRegisteredDeletion,
  approveSavedViewDeletion,
  approveServiceCalendarDeletion,
  getPendingActionExecutionTarget,
} from "./deletion-targets";
import { withPendingActionFailureOutcome } from "./execution-failure";
import { approveHardPurge } from "./hard-purge-executor";
import { approveMcpApprovalDecision } from "./mcp-approval-decision";
import { approveMcpWorkspaceAccess } from "./mcp-workspace-access";
import { approveRelationDeletion } from "./relation-deletion-target";
import {
  revalidateApprovePendingActionReplay,
  revalidateCancelPendingActionReplay,
  revalidateDenyPendingActionReplay,
} from "./replay";
import {
  pendingActionApprovalSchema,
  pendingActionDecisionSchema,
  pendingActionListResponseSchema,
  pendingActionReadSchema,
} from "./response";
import {
  pendingActionListQuerySchema,
  pendingActionParamSchema,
} from "./schema";
import {
  approveUserDeactivation,
  decideOwnPendingAction,
  getOwnPendingAction,
  getOwnPendingActions,
  requirePendingActionRequesterIdentity,
} from "./service";
import { approveWorkItemDeletion } from "./work-item-deletion-target";

function readAuditContext(c: Context) {
  return {
    apiKeyId: (c.get("apiKey") as ApiKey | undefined)?.id ?? null,
    traceId: normaliseTraceId(c.req.header("x-request-id")),
  };
}

const listPendingActionsRoute = createRoute({
  method: "get",
  operationId: "listOwnPendingActions",
  path: "/pending-actions",
  tags: ["Pending actions"],
  summary: "List the caller's pending actions",
  description:
    "Returns pending actions owned by the authenticated caller, newest first.",
  request: { query: pendingActionListQuerySchema },
  responses: {
    200: jsonResponse(
      "The caller's pending actions",
      pendingActionListResponseSchema,
    ),
    401: errorResponse("The caller has no current valid identity"),
    400: errorResponse("Invalid cursor or limit"),
  },
});

const getPendingActionRoute = createRoute({
  method: "get",
  operationId: "getOwnPendingAction",
  path: "/pending-actions/{id}",
  tags: ["Pending actions"],
  summary: "Get one of the caller's pending actions",
  description:
    "Returns the caller's action in any state so API and MCP clients can poll its outcome.",
  request: { params: pendingActionParamSchema },
  responses: {
    200: jsonResponse("The caller's pending action", pendingActionReadSchema),
    401: errorResponse("The caller has no current valid identity"),
    404: errorResponse("Pending action not found"),
  },
});

const denyPendingActionRoute = createRoute({
  method: "post",
  operationId: "denyOwnPendingAction",
  path: "/pending-actions/{id}/deny",
  tags: ["Pending actions"],
  summary: "Deny a pending action",
  description:
    "Records the requester's denial. Requires the requester's browser session.",
  middleware: [
    requireSessionOnly(),
    revalidateDenyPendingActionReplay,
  ] as const,
  request: { params: pendingActionParamSchema },
  responses: {
    200: jsonResponse(
      "The terminal pending-action state",
      pendingActionDecisionSchema,
    ),
    401: errorResponse("The caller has no current valid identity"),
    403: errorResponse("A browser session is required"),
    404: errorResponse("Pending action not found"),
    409: errorResponse("Pending action is already terminal"),
  },
});

const approvePendingActionRoute = createRoute({
  method: "post",
  operationId: "approveOwnPendingAction",
  path: "/pending-actions/{id}/approve",
  tags: ["Pending actions"],
  summary: "Approve a pending action",
  description:
    "Executes a pending action owned by the authenticated requester after its server-selected confirmation. Missing PA-15 proof returns 403 step_up_required; expired, consumed, malformed, or mismatched proof returns 403 step_up_expired.",
  middleware: [
    requireSessionOnly(),
    revalidateApprovePendingActionReplay,
  ] as const,
  request: {
    params: pendingActionParamSchema,
    // A missing or malformed token is not a validation error: it is an unavailable PA-15
    // proof (403 step_up_required when absent, 403 step_up_expired otherwise), audited like
    // any other denied consumption.
    headers: z.object({
      "x-taskdesk-step-up-token": z.string().max(256).optional(),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              typedName: z.string().max(320).optional(),
              typedCount: z.string().max(3).optional(),
            })
            .strict(),
        },
      },
    },
  },
  responses: {
    200: jsonResponse("Deactivation executed", pendingActionApprovalSchema),
    400: errorResponse("The typed target name does not match"),
    401: errorResponse("The current session is unavailable"),
    403: errorResponse("Current authority or PA-15 proof is unavailable"),
    404: errorResponse("Pending action not found"),
    409: errorResponse("Pending action is stale, terminal, or unsupported"),
    429: {
      description: "Approval is rate limited; retry after the returned delay",
      headers: z.object({
        "Retry-After": z
          .string()
          .optional()
          .openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            code: z.string().optional(),
            message: z.string(),
          }),
        },
        "text/plain": {
          schema: z.string(),
        },
      },
    },
  },
});

const cancelPendingActionRoute = createRoute({
  method: "post",
  operationId: "cancelOwnPendingAction",
  path: "/pending-actions/{id}/cancel",
  tags: ["Pending actions"],
  summary: "Cancel a pending action",
  description:
    "Cancels the requester's pending action from any authenticated credential.",
  middleware: [revalidateCancelPendingActionReplay] as const,
  request: { params: pendingActionParamSchema },
  responses: {
    200: jsonResponse(
      "The terminal pending-action state",
      pendingActionDecisionSchema,
    ),
    401: errorResponse("The caller has no current valid identity"),
    404: errorResponse("Pending action not found"),
    409: errorResponse("Pending action is already terminal"),
  },
});

async function decidePendingAction(
  c: Context,
  id: string,
  outcome: "denied" | "cancelled",
) {
  const apiKey = c.get("apiKey") as ApiKey | undefined;
  const requesterPersonId = await requirePendingActionRequesterIdentity(
    c.get("userId"),
    apiKey,
  );
  const session = c.get("session") as { id?: string } | null;
  const result = await decideOwnPendingAction({
    id,
    requesterPersonId,
    outcome,
    sessionId: session?.id ?? null,
  });
  return c.json(pendingActionDecisionSchema.parse(result), 200);
}

const pendingAction = apiRouter()
  .openapi(listPendingActionsRoute, async (c) => {
    const result = await getOwnPendingActions(
      c.get("userId"),
      c.req.valid("query"),
      c.get("apiKey"),
      readAuditContext(c),
    );
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(result, 200);
  })
  .openapi(getPendingActionRoute, async (c) =>
    c.json(
      await getOwnPendingAction(
        c.get("userId"),
        c.req.valid("param").id,
        c.get("apiKey"),
        readAuditContext(c),
      ),
      200,
    ),
  )
  .openapi(approvePendingActionRoute, async (c) => {
    const apiKey = c.get("apiKey") as ApiKey | undefined;
    const requesterPersonId = await requirePendingActionRequesterIdentity(
      c.get("userId"),
      apiKey,
    );
    const session = c.get("session") as { id?: string } | null;
    if (!session?.id) throw new HTTPException(401, { message: "Unauthorized" });
    const id = c.req.valid("param").id;
    const executionTarget = await getPendingActionExecutionTarget({
      id,
      requesterPersonId,
    });
    const contract = resolvePendingActionApprovalContract({
      ...executionTarget,
    });
    if (!contract) {
      throw new HTTPException(409, {
        message: "pending_action_kind_unsupported",
      });
    }
    const executionInput = {
      id,
      requesterPersonId,
      userId: c.get("userId"),
      sessionId: session.id,
      traceId: normaliseTraceId(c.req.header("x-request-id")),
    };
    // PA-6 step 5: an executor that throws leaves a terminal `failed` action, not a pending one.
    const result = await withPendingActionFailureOutcome(executionInput, () =>
      contract.executor === "attachment_deletion"
        ? approveAttachmentDeletion(executionInput)
        : contract.executor === "comment_deletion"
          ? approveCommentDeletion(executionInput)
          : contract.executor === "user_deactivation"
            ? approveUserDeactivation({
                ...executionInput,
                typedName: c.req.valid("json").typedName ?? "",
                stepUpToken:
                  c.req.valid("header")["x-taskdesk-step-up-token"] ?? "",
              })
            : contract.executor === "service_calendar_deletion"
              ? approveServiceCalendarDeletion(executionInput)
              : contract.executor === "relation_deletion"
                ? approveRelationDeletion(executionInput)
                : contract.executor === "bulk_work_item_deletion"
                  ? approveBulkWorkItemDeletion({
                      ...executionInput,
                      typedCount: c.req.valid("json").typedCount,
                      stepUpToken:
                        c.req.valid("header")["x-taskdesk-step-up-token"],
                    })
                  : contract.executor === "work_item_deletion"
                    ? approveWorkItemDeletion(executionInput)
                    : contract.executor === "registered_deletion"
                      ? approveRegisteredDeletion({
                          ...executionInput,
                          typedName: c.req.valid("json").typedName,
                          stepUpToken:
                            c.req.valid("header")["x-taskdesk-step-up-token"],
                        })
                      : contract.executor === "hard_purge"
                        ? approveHardPurge({
                            ...executionInput,
                            typedName: c.req.valid("json").typedName,
                            stepUpToken:
                              c.req.valid("header")["x-taskdesk-step-up-token"],
                          })
                        : contract.executor === "mcp_bulk_work_item_assign"
                          ? approveBulkWorkItemAssign(executionInput)
                          : contract.executor === "mcp_approval_decision"
                            ? approveMcpApprovalDecision(executionInput)
                            : contract.executor === "mcp_workspace_access"
                              ? approveMcpWorkspaceAccess({
                                  ...executionInput,
                                  targetType: executionTarget.targetType,
                                  routeKey: executionTarget.routeKey,
                                })
                              : contract.executor === "import_run"
                                ? approveImportRun({
                                    ...executionInput,
                                    typedCount: c.req.valid("json").typedCount,
                                    stepUpToken:
                                      c.req.valid("header")[
                                        "x-taskdesk-step-up-token"
                                      ],
                                  })
                                : contract.executor === "import_chunk"
                                  ? approveImportChunk({
                                      ...executionInput,
                                      routeKey: executionTarget.routeKey as
                                        | "POST /api/imports/{id}/records"
                                        | "POST /api/imports/{id}/links",
                                      typedCount:
                                        c.req.valid("json").typedCount,
                                      stepUpToken:
                                        c.req.valid("header")[
                                          "x-taskdesk-step-up-token"
                                        ],
                                    })
                                  : approveSavedViewDeletion(executionInput),
    );
    setShadowLegacyAuthorization(c, "allowed");
    const isRedacted =
      "summary" in result &&
      result.summary !== null &&
      typeof result.summary === "object" &&
      !Array.isArray(result.summary) &&
      (result.summary as Record<string, unknown>).redacted === true;
    return c.json(
      {
        id: result.id,
        state: result.state as "executed" | "expired",
        ...(!isRedacted && "result" in result && result.result
          ? { result: result.result }
          : {}),
      },
      200,
    );
  })
  .openapi(denyPendingActionRoute, (c) =>
    decidePendingAction(c, c.req.valid("param").id, "denied"),
  )
  .openapi(cancelPendingActionRoute, (c) =>
    decidePendingAction(c, c.req.valid("param").id, "cancelled"),
  );

export default pendingAction;
