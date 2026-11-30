import db from "../database";
import type { Executor } from "../database/executor";
import type { McpOAuthAuditActor } from "./audit";
import { notifyAuditFailure } from "./audit";
import {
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
  tx: Executor,
  ids: string[],
  reason: PersonRevokeReason | InstanceRevokeReason,
  actor?: McpOAuthAuditActor,
) {
  let count = 0;
  let auditFailures = 0;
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
  }
  return { count, auditFailures };
}

/**
 * Revokes every active grant of one person inside the caller's transaction, so a failure here
 * rolls the caller's change back. The caller alerts on `auditFailures` after it commits.
 */
export async function revokeAllGrantsForPersonIn(
  tx: Executor,
  personId: string,
  reason: PersonRevokeReason,
) {
  return revokeIds(tx, await listActiveGrantIdsForPerson(tx, personId), reason);
}

/** Same, for the person (if any) behind a Better Auth user id. */
export async function revokeAllGrantsForUserIn(
  tx: Executor,
  userId: string,
  reason: PersonRevokeReason,
) {
  let count = 0;
  let auditFailures = 0;
  for (const personId of await listPersonIdsForUser(tx, userId)) {
    const r = await revokeAllGrantsForPersonIn(tx, personId, reason);
    count += r.count;
    auditFailures += r.auditFailures;
  }
  return { count, auditFailures };
}

export async function revokeAllGrantsForPerson(
  personId: string,
  reason: PersonRevokeReason,
  tx?: Executor,
): Promise<number> {
  if (tx) return (await revokeAllGrantsForPersonIn(tx, personId, reason)).count;
  const result = await db.transaction((inner) =>
    revokeAllGrantsForPersonIn(inner, personId, reason),
  );
  await notifyAuditFailure(result.auditFailures > 0);
  return result.count;
}

/** Instance-wide, in one transaction: the kill switch never leaves a half-revoked set. */
export async function revokeAllGrantsForInstanceIn(
  tx: Executor,
  reason: InstanceRevokeReason,
  actor?: McpOAuthAuditActor,
) {
  // Exclusive lock first: in-flight token transactions (shared) finish before the list is
  // read, and later ones see the setting after this transaction commits.
  await lockMcpOAuthSettings(tx, "update");
  return revokeIds(tx, await listActiveGrantIds(tx), reason, actor);
}

export async function revokeAllGrantsForInstance(
  reason: InstanceRevokeReason,
  actor?: McpOAuthAuditActor,
): Promise<number> {
  const result = await db.transaction((tx) =>
    revokeAllGrantsForInstanceIn(tx, reason, actor),
  );
  await notifyAuditFailure(result.auditFailures > 0);
  return result.count;
}
