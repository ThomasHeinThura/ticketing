import { createHash, randomBytes } from "node:crypto";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import { sql } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { executorOrDefault } from "../database/executor";
import type {
  PreferenceLinkClaims,
  PreferenceSelector,
} from "./preference-link";
import { preferenceSelectorCurrentlyReachable } from "./preference-scope.repository";

function hash(handle: string) {
  return createHash("sha256").update(handle).digest();
}
export async function createPreferenceHandoff(
  claims: PreferenceLinkClaims,
): Promise<string> {
  const handle = randomBytes(32).toString("base64url");
  const s = claims.selector;
  await db.execute(sql`INSERT INTO notification_preference_handoff
    (handle_hash, audience, recipient_person_id, event_kind, channel, scope, scope_id, created_at, expires_at)
    SELECT ${hash(handle)}, ${claims.audience}, ${claims.recipientPersonId}, ${s.eventKind}, ${s.channel}, ${s.scope}, ${s.scopeId}, stamp, stamp + interval '10 minutes'
    FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS stamp) clock
    WHERE EXISTS (SELECT 1 FROM person WHERE id = ${claims.recipientPersonId} AND active)`);
  return handle;
}
/**
 * Read the still-valid persisted handoff without judging resource reach. Write callers pass
 * their transaction so the selector they bind is the same database generation they revalidate
 * under the recipient's person lock.
 */
export async function readStoredPreferenceHandoff(
  handle: string,
  audience: "agent" | "customer",
  identity: ResolvedIdentity,
  executor?: Executor,
): Promise<PreferenceSelector | null> {
  const personId = identity.personId;
  if (!/^[A-Za-z0-9_-]{43}$/u.test(handle)) return null;
  const result = await executorOrDefault(
    executor,
  ).execute(sql`SELECT event_kind AS "eventKind", channel, scope, scope_id AS "scopeId"
    FROM notification_preference_handoff h JOIN person p ON p.id = h.recipient_person_id
    WHERE h.handle_hash = ${hash(handle)} AND h.audience = ${audience}
      AND h.recipient_person_id = ${personId} AND p.active
      AND h.expires_at > clock_timestamp() AT TIME ZONE 'UTC'`);
  return (result.rows[0] as PreferenceSelector | undefined) ?? null;
}
export async function readPreferenceHandoff(
  handle: string,
  audience: "agent" | "customer",
  identity: ResolvedIdentity,
): Promise<PreferenceSelector | null> {
  const selector = await readStoredPreferenceHandoff(
    handle,
    audience,
    identity,
  );
  if (
    !selector ||
    !(await preferenceSelectorCurrentlyReachable(identity, selector))
  )
    return null;
  return selector;
}

/** Expired selector handoffs are short-lived credentials, exempt from legal holds. */
export async function deleteExpiredPreferenceHandoffs(): Promise<number> {
  const result =
    await db.execute(sql`DELETE FROM notification_preference_handoff
    WHERE expires_at <= clock_timestamp() AT TIME ZONE 'UTC'`);
  return result.rowCount ?? 0;
}
