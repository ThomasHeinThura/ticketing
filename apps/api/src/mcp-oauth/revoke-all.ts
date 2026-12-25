import type { Transaction } from "../database/executor";
import type { McpOAuthAuditActor } from "./audit";
import {
  deleteAllPendingAuthorizations,
  deletePendingAuthorizationsForUser,
  findUserIdForPerson,
  type GrantRevokeReason,
  listActiveGrantIds,
  listActiveGrantIdsForPerson,
  listPersonIdsForUser,
} from "./grant.repository";
import { revokeGrantIn } from "./revoke";
import { lockMcpOAuthSettings } from "./settings";

export type PersonRevokeReason =
  | "deactivation"
  | "password_change"
  | "mfa_reset"
  | "sign_out_everywhere";
export type InstanceRevokeReason = "kill_switch" | "admin";

/** The `oauth_grant.revoked_reason` CHECK allows five values; the finer reason goes in the audit. */
const STORED_REASON: Record<
  PersonRevokeReason | InstanceRevokeReason,
  GrantRevokeReason
> = {
  deactivation: "deactivation",
  password_change: "security",
  mfa_reset: "security",
  sign_out_everywhere: "security",
  kill_switch: "admin",
  admin: "admin",
};

async function revokeIds(
  tx: Transaction,
  ids: string[],
  reason: PersonRevokeReason | InstanceRevokeReason,
  actor?: McpOAuthAuditActor,
) {
  let count = 0;
  let auditFailures = 0;
  let pendingActionAuditFailures = 0;
  for (const id of ids) {
    const r = await revokeGrantIn(
      tx,
      id,
      STORED_REASON[reason],
      actor,
      new Date(),
      reason,
    );
    if (r.revoked) count += 1;
    if (r.auditFailed) auditFailures += 1;
    pendingActionAuditFailures += r.pendingActionAuditFailures;
  }
  return { count, auditFailures, pendingActionAuditFailures };
}

/**
 * Revokes every active grant of one person inside the caller's transaction, so a failure here
 * rolls the caller's change back. The caller alerts on `auditFailures` after it commits.
 */
export async function revokeAllGrantsForPersonIn(
  tx: Transaction,
  personId: string,
  reason: PersonRevokeReason,
) {
  // A code or open request made before this event must not turn into a grant after it.
  const userId = await findUserIdForPerson(tx, personId);
  if (userId) await deletePendingAuthorizationsForUser(tx, userId);
  return revokeIds(tx, await listActiveGrantIdsForPerson(tx, personId), reason);
}

/** Same, for the person (if any) behind a Better Auth user id. */
export async function revokeAllGrantsForUserIn(
  tx: Transaction,
  userId: string,
  reason: PersonRevokeReason,
) {
  let count = 0;
  let auditFailures = 0;
  let pendingActionAuditFailures = 0;
  for (const personId of await listPersonIdsForUser(tx, userId)) {
    const r = await revokeAllGrantsForPersonIn(tx, personId, reason);
    count += r.count;
    auditFailures += r.auditFailures;
    pendingActionAuditFailures += r.pendingActionAuditFailures;
  }
  return { count, auditFailures, pendingActionAuditFailures };
}

/** Instance-wide, in one transaction: the kill switch never leaves a half-revoked set. */
export async function revokeAllGrantsForInstanceIn(
  tx: Transaction,
  reason: InstanceRevokeReason,
  actor?: McpOAuthAuditActor,
) {
  // Exclusive lock first: in-flight token transactions (shared) finish before the list is
  // read, and later ones see the setting after this transaction commits.
  await lockMcpOAuthSettings(tx, "update");
  // Codes and open consent requests from before the revoke must not become grants after it.
  await deleteAllPendingAuthorizations(tx);
  return revokeIds(tx, await listActiveGrantIds(tx), reason, actor);
}
