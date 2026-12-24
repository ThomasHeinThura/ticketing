import { TaskDeskApiError, type TaskDeskClient } from "../taskdesk/client.js";
import { explainFailure } from "../utils/mcp-result.js";
import { isSafeTimestamp, isSafeToken } from "../utils/untrusted.js";

export type WorkspaceAccessTarget =
  | "workspace_member_add"
  | "workspace_invitation";

export type PendingWorkspaceAccessResult = {
  status: "pending_human_approval";
  completed: false;
  pendingActionId: string;
  targetType: WorkspaceAccessTarget;
  expiresAt: string | null;
  humanApprovalUrl: string | null;
  summary: Record<string, unknown>;
  nextStep: string;
};

export const PENDING_WORKSPACE_ACCESS_NOTICE =
  "Read-only connections are refused; requests are audited and rate limited. TaskDesk opens a pending approval action and rechecks the requester's key scope and workspace permissions at approval. Nothing changes in the workspace and no invitation email is sent until the requester approves it in the TaskDesk web app (Profile → Pending actions). This tool cannot approve it. Poll get_pending_action with the returned pendingActionId to learn the outcome.";

/**
 * Returns only a confirmed pending-action receipt. Any other success body is uncertain and must
 * not be reported as a completed membership or invitation write.
 */
export async function requestPendingWorkspaceAccess(
  client: Pick<TaskDeskClient, "json">,
  path: string,
  targetType: WorkspaceAccessTarget,
  init: RequestInit,
): Promise<PendingWorkspaceAccessResult> {
  let body: unknown;
  try {
    body = await client.json<unknown>(path, init);
  } catch (error) {
    if (error instanceof TaskDeskApiError) {
      const refusal =
        error.status !== null && error.status < 500
          ? "TaskDesk refused the workspace access request."
          : "TaskDesk did not confirm the workspace access request.";
      throw new TaskDeskApiError(
        `${refusal} ${explainFailure(error.status, null)}`,
        null,
        error.status,
      );
    }
    throw new Error(
      "TaskDesk's response was unavailable. Check the workspace before retrying the same request with the same idempotency key.",
    );
  }

  const record =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const summary =
    record?.summary &&
    typeof record.summary === "object" &&
    !Array.isArray(record.summary)
      ? (record.summary as Record<string, unknown>)
      : null;
  if (
    !record ||
    !isSafeToken(record.pendingActionId) ||
    record.action !== "mcp_destructive" ||
    !summary ||
    summary.kind !== targetType
  )
    throw new Error(
      "TaskDesk did not confirm a pending workspace access request. Check the workspace before retrying the same request with the same idempotency key.",
    );

  const expiresAt = isSafeTimestamp(record.expiresAt) ? record.expiresAt : null;
  const humanApprovalUrl =
    typeof record.approveUrl === "string" &&
    /^\/[\w./~-]*$/.test(record.approveUrl)
      ? record.approveUrl
      : null;
  const targetLabel =
    targetType === "workspace_member_add"
      ? "add the workspace member"
      : "send the invitation";
  const beforeApproval =
    targetType === "workspace_member_add"
      ? "The member is not added yet."
      : "No invitation email is sent before approval.";

  return {
    status: "pending_human_approval",
    completed: false,
    pendingActionId: record.pendingActionId,
    targetType,
    expiresAt,
    humanApprovalUrl,
    summary,
    nextStep: `${beforeApproval} TaskDesk opened pending action ${record.pendingActionId} to ${targetLabel}. The requester must approve it in the TaskDesk web app${expiresAt ? ` before ${expiresAt}` : ""}. After the requester responds, poll get_pending_action with this pendingActionId for the outcome.`,
  };
}
