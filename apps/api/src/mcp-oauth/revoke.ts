import { disableApiKey, lockApiKey } from "../api-key/repository";
import db from "../database";
import type { Transaction } from "../database/executor";
import {
  lockPendingActionLifecycle,
  reportPendingActionAuditFailures,
} from "../pending-action/lifecycle-invalidation";
import {
  auditMcpOAuth,
  type McpOAuthAuditActor,
  notifyAuditFailure,
} from "./audit";
import { findClient } from "./client.repository";
import {
  deleteAccessTokensForGrant,
  findGrant,
  findGrantByTokenHash,
  type GrantRevokeReason,
  insertReuseNotifications,
  listReuseNotificationTargets,
  markGrantRevoked,
} from "./grant.repository";
import { hashToken } from "./tokens";

const SYSTEM_ACTOR: McpOAuthAuditActor = { actorId: null, actorType: "system" };

/**
 * Ends a grant: marks it revoked, disables its hidden key, invalidates its pending actions and
 * deletes its access tokens in one transaction. Idempotent: a
 * second call returns false and changes nothing. A `reuse` revocation also writes the
 * high-severity audit event and notifies the owner and every instance administrator.
 */
export async function revokeGrant(
  grantId: string,
  reason: GrantRevokeReason,
  actor: McpOAuthAuditActor = SYSTEM_ACTOR,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await db.transaction((tx) =>
    revokeGrantIn(tx, grantId, reason, actor, now),
  );
  await notifyAuditFailure(result.auditFailed);
  await reportPendingActionAuditFailures(result.pendingActionAuditFailures);
  return result.revoked;
}

/** `revokeGrant` inside the caller's transaction; callers report audit failures after commit. */
export async function revokeGrantIn(
  tx: Transaction,
  grantId: string,
  reason: GrantRevokeReason,
  actor: McpOAuthAuditActor = SYSTEM_ACTOR,
  now: Date = new Date(),
  detail?: string,
): Promise<{
  revoked: boolean;
  auditFailed: boolean;
  pendingActionAuditFailures: number;
}> {
  let auditFailed = false;
  await lockPendingActionLifecycle(tx);
  // Lock order across the codebase is apikey before oauth_grant (burst auto-disable already
  // holds the key row): read the grant unlocked, lock its key, then revoke it.
  const existing = await findGrant(tx, grantId);
  if (!existing || existing.revokedAt)
    return {
      revoked: false,
      auditFailed,
      pendingActionAuditFailures: 0,
    };
  await lockApiKey(tx, existing.apiKeyId);
  const grant = await markGrantRevoked(tx, grantId, reason, now);
  if (!grant)
    return {
      revoked: false,
      auditFailed,
      pendingActionAuditFailures: 0,
    };
  await disableApiKey(tx, grant.apiKeyId, `oauth_grant_${reason}`);
  await deleteAccessTokensForGrant(tx, grant.id);
  const { invalidatePendingActionsForCredential } = await import(
    "../pending-action/credential-invalidation"
  );
  const pendingActionAuditFailures =
    await invalidatePendingActionsForCredential(tx, {
      type: "api_key",
      id: grant.apiKeyId,
    });
  const subject = {
    grantId: grant.id,
    clientId: grant.clientId,
    personId: grant.personId,
  };
  auditFailed =
    (await auditMcpOAuth(tx, "grant_revoked", {
      actor,
      entityType: "oauth_grant",
      entityId: grant.id,
      after: { ...subject, reason, ...(detail ? { detail } : {}) },
    })) || auditFailed;
  if (reason === "reuse") {
    auditFailed =
      (await auditMcpOAuth(tx, "refresh_reuse_detected", {
        actor,
        entityType: "oauth_grant",
        entityId: grant.id,
        after: { ...subject, severity: "high" },
      })) || auditFailed;
    const client = await findClient(grant.clientId);
    await insertReuseNotifications(tx, {
      targets: await listReuseNotificationTargets(tx, grant.personId),
      grantId: grant.id,
      clientName: client?.clientName ?? "A connected app",
      now,
    });
  }
  return { revoked: true, auditFailed, pendingActionAuditFailures };
}

/**
 * RFC 7009. The client has already authenticated. Revoking either token of a grant ends the
 * whole grant; an unknown token, or one issued to another client, is a silent no-op.
 */
export async function revokeByToken(
  token: string,
  clientId: string,
): Promise<void> {
  const hash = hashToken(token);
  const grant = token.startsWith("tdr_")
    ? await findGrantByTokenHash(db, "refresh", hash)
    : token.startsWith("tdo_")
      ? await findGrantByTokenHash(db, "access", hash)
      : null;
  if (grant && grant.clientId === clientId) await revokeGrant(grant.id, "user");
}
