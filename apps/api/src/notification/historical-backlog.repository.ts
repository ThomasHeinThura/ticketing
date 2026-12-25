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

/**
 * The audit writer replaces a payload over 64 KiB with a marker, so delivery IDs are split into
 * audit rows whose ID list stays far below that, leaving room for the reason and counts.
 */
const AUDIT_ID_BYTES = 32 * 1024;

function auditBatches(ids: readonly string[]): string[][] {
  const batches: string[][] = [[]];
  let bytes = 0;
  for (const id of ids) {
    const size = Buffer.byteLength(JSON.stringify(id), "utf8") + 1;
    if (bytes + size > AUDIT_ID_BYTES) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1]?.push(id);
    bytes += size;
  }
  return batches;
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
 * than the validated cutoff. The suppression and its `bulk.performed` audit rows commit or
 * roll back together, so an audit failure can never leave an unexplained bulk suppression.
 * A string cutoff reaches SQL as given, keeping PostgreSQL's microseconds.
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
): Promise<{
  suppressed: number;
  deliveryIds: string[];
  auditId: string;
  auditIds: string[];
}> {
  const cutoff =
    typeof input.cutoff === "string"
      ? input.cutoff
      : Number.isFinite(input.cutoff.getTime())
        ? input.cutoff.toISOString()
        : "";
  // The strict parser stops at milliseconds, so validate the instant without the extra digits.
  if (!parseStrictIso8601Instant(cutoff.replace(/(\.\d{3})\d{1,6}/u, "$1")))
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
         AND (d.created_at AT TIME ZONE 'UTC') < ${cutoff}::timestamptz
         AND o.kind = ANY(${sql.param([...NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS])}::text[])
         AND (${eventKind}::text IS NULL OR o.kind = ${eventKind})
       RETURNING d.id
    `);
    const suppressedIds = rows<{ id: string }>(updated).map(({ id }) => id);
    const suppressed = new Set(suppressedIds);
    const batches = auditBatches(deliveryIds);
    const auditIds: string[] = [];
    for (const [index, batch] of batches.entries()) {
      const batchSuppressed = batch.filter((id) => suppressed.has(id));
      const position = {
        operation: "suppress_historical_immediate_email_backlog",
        batch: index + 1,
        batches: batches.length,
      };
      const audit = await appendAuditLog(tx, {
        actorId,
        actorType: "person",
        traceId: input.traceId ?? null,
        action: "bulk.performed",
        entityType: "notification_delivery",
        entityId: "immediate-email-historical-backlog",
        before: {
          ...position,
          manifestDeliveryIds: batch,
          requestedTotal: deliveryIds.length,
          pending: batchSuppressed.length,
        },
        after: {
          ...position,
          suppressedDeliveryIds: batchSuppressed,
          suppressed: batchSuppressed.length,
          suppressedTotal: suppressedIds.length,
          eventKind,
          cutoff,
          reason,
        },
      });
      auditIds.push(audit.id);
    }
    return {
      suppressed: suppressedIds.length,
      deliveryIds: suppressedIds,
      auditId: auditIds[0] as string,
      auditIds,
    };
  };
  return executor ? apply(executor) : db.transaction(apply);
}
