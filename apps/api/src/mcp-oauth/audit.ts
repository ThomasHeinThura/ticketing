import type { JsonValue } from "@taskdesk/domain";
import type { AppendAuditLogInput } from "../audit/audit-writer";
import type { Executor } from "../database/executor";
import { appendAuditSavepoint } from "../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";

export type McpOAuthAuditEvent =
  | "client_registered"
  | "client_updated"
  | "client_deleted"
  | "grant_created"
  | "grant_revoked"
  | "refresh_reuse_detected"
  | "authorize_denied"
  | "settings_updated"
  | "grants_revoked_all";

export type McpOAuthAuditActor = Pick<
  AppendAuditLogInput,
  "actorId" | "actorType" | "actorIp" | "userAgent" | "traceId"
>;

/**
 * Appends `mcp_oauth.<event>` inside the caller's transaction (AU-14: a failed append rolls back
 * only itself). Payloads carry ids, capability names and reasons, never a token or secret.
 * Returns true when the audit write failed, so the caller can alert administrators after its
 * own transaction commits (`notifyAuditFailure`).
 */
export async function auditMcpOAuth(
  executor: Executor,
  event: McpOAuthAuditEvent,
  input: {
    actor: McpOAuthAuditActor;
    entityType:
      | "oauth_client"
      | "oauth_grant"
      | "oauth_request"
      | "oauth_settings";
    entityId: string;
    after: JsonValue;
  },
): Promise<boolean> {
  return appendAuditSavepoint(executor, {
    ...input.actor,
    action: `mcp_oauth.${event}`,
    workspaceId: null,
    entityType: input.entityType,
    entityId: input.entityId,
    after: input.after,
  });
}

export async function notifyAuditFailure(failed: boolean): Promise<void> {
  if (failed) await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
}

/** The actor for events the authenticated person caused through the OAuth flow. */
export function personActor(userId: string): McpOAuthAuditActor {
  return { actorId: userId, actorType: "person" };
}
