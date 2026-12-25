import { sql } from "drizzle-orm";
import { appendAuditLog } from "../audit/audit-writer";
import db from "../database";
import type { Transaction } from "../database/executor";
import { NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS } from "./email-event-contract";
import { parseStrictIso8601Instant } from "./strict-instant";

/** Finite persisted reason for rows fenced as pre-cutoff historical backlog. */
export const HISTORICAL_IMMEDIATE_EMAIL_BACKLOG_REASON =
  "historical_immediate_email_backlog";

function rows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function requireText(value: string | null | undefined, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new TypeError(`${label} is required`);
  if (value.length > 1024) throw new TypeError(`${label} is too long`);
  return value;
}

/**
 * Apply the owner-approved historical-backlog manifest. Terminal suppression is never
 * inferred from the cutoff alone: the caller must name every delivery ID, and the update
 * can touch only rows that are still pending, non-digest immediate-email deliveries older
 * than the validated cutoff. The suppression and its `bulk.performed` audit row commit or
 * roll back together, so an audit failure can never leave an unexplained bulk suppression.
 */
export async function suppressHistoricalImmediateEmailBacklog(
  input: {
    cutoff: Date | string;
    deliveryIds: readonly string[];
    actorId: string;
    reason: string;
    traceId?: string | null;
    eventKind?: string | null;
  },
  executor?: Transaction,
): Promise<{ suppressed: number; deliveryIds: string[]; auditId: string }> {
  const cutoff =
    typeof input.cutoff === "string"
      ? parseStrictIso8601Instant(input.cutoff)
      : input.cutoff;
  if (!cutoff || !Number.isFinite(cutoff.getTime()))
    throw new TypeError("Historical backlog cutoff must be a valid date");
  if (!Array.isArray(input.deliveryIds) || input.deliveryIds.length === 0)
    throw new TypeError("Historical backlog delivery manifest is required");
  const deliveryIds = [
    ...new Set(
      input.deliveryIds.map((id) =>
        requireText(id, "Historical backlog delivery ID"),
      ),
    ),
  ];
  const actorId = requireText(input.actorId, "Historical backlog actor");
  const reason = requireText(
    input.reason,
    "Historical backlog suppression reason",
  );
  const eventKind =
    input.eventKind === undefined ? "work_item.assigned" : input.eventKind;
  if (eventKind !== null)
    requireText(eventKind, "Historical backlog event kind");
  if (
    eventKind !== null &&
    !NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS.has(eventKind)
  )
    throw new TypeError("Historical backlog event kind is not eligible");
  const apply = async (tx: Transaction) => {
    const updated = await tx.execute(sql`
      UPDATE notification_delivery d
         SET state = 'suppressed',
             last_error = ${reason},
             delivered_at = NULL,
             updated_at = clock_timestamp() AT TIME ZONE 'UTC'
        FROM outbox o
       WHERE o.event_id = d.event_id
         AND d.id = ANY(${sql.param([...deliveryIds])}::text[])
         AND d.state = 'pending'
         AND d.digest_id IS NULL
         AND d.channel = 'notify.email'
         AND (d.created_at AT TIME ZONE 'UTC') < ${cutoff.toISOString()}::timestamptz
         AND o.kind = ANY(${sql.param([...NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS])}::text[])
         AND (${eventKind}::text IS NULL OR o.kind = ${eventKind})
       RETURNING d.id
    `);
    const suppressedIds = rows<{ id: string }>(updated).map(({ id }) => id);
    const audit = await appendAuditLog(tx, {
      actorId,
      actorType: "person",
      traceId: input.traceId ?? null,
      action: "bulk.performed",
      entityType: "notification_delivery",
      entityId: "immediate-email-historical-backlog",
      before: {
        operation: "suppress_historical_immediate_email_backlog",
        manifestDeliveryIds: deliveryIds,
        pending: suppressedIds.length,
      },
      after: {
        operation: "suppress_historical_immediate_email_backlog",
        suppressedDeliveryIds: suppressedIds,
        suppressed: suppressedIds.length,
        eventKind,
        cutoff: cutoff.toISOString(),
        reason,
      },
    });
    return {
      suppressed: suppressedIds.length,
      deliveryIds: suppressedIds,
      auditId: audit.id,
    };
  };
  return executor ? apply(executor) : db.transaction(apply);
}
