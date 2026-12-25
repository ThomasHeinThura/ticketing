/**
 * Query ownership for the `resolved` SLA pause lifecycle (WF-17/WF-18, SLA-9). Every function runs
 * in the caller's transaction, under its work-item lock.
 */
import { SLA_METRICS } from "@taskdesk/domain";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Transaction } from "../database/executor";
import { slaPauseTable } from "../database/migration-schema";
import { workItemSlaCacheTable } from "../database/schema";

/**
 * Completion: hand off each automatic pause at a shared, primary-key-safe instant.
 * An open manual pause stays, so the insert hits the one-open unique index (409).
 */
export async function openResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
): Promise<void> {
  for (const metric of SLA_METRICS) {
    const result = await tx.execute<{ at: string }>(sql`
      SELECT GREATEST(w.resolved_at, COALESCE(
        (SELECT max(p.started_at) + interval '1 millisecond' FROM sla_pause p
         WHERE p.work_item_id = w.id AND p.metric = ${metric}), w.resolved_at
      ))::text AS at FROM work_item w WHERE w.id = ${workItemId}
    `);
    const at = result.rows[0]?.at;
    if (!at) throw new Error("Resolved SLA handoff unavailable");
    await tx
      .update(slaPauseTable)
      .set({ endedAt: sql`${at}::timestamptz` })
      .where(
        and(
          eq(slaPauseTable.workItemId, workItemId),
          eq(slaPauseTable.metric, metric),
          eq(slaPauseTable.reason, "waiting_customer"),
          isNull(slaPauseTable.endedAt),
        ),
      );
    await tx.insert(slaPauseTable).values({
      workItemId,
      metric,
      startedAt: sql`${at}::timestamptz`,
      reason: "resolved",
    });
  }
}

/**
 * Reopen: closes the open `resolved` pauses (none on an item closed without them) and drops the
 * cached `resolution` state because its settled outcome no longer holds.
 */
export async function closeResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
  handoffToWaiting: boolean,
): Promise<Map<string, string>> {
  const result = await tx.execute<{ metric: string; at: string }>(sql`
    WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS at)
    SELECT m.metric, GREATEST(clock.at, COALESCE(
      (SELECT max(p.started_at) + ${handoffToWaiting ? sql`interval '1 millisecond'` : sql`interval '0 millisecond'`}
       FROM sla_pause p WHERE p.work_item_id = ${workItemId} AND p.metric = m.metric),
      clock.at
    ))::text AS at
    FROM (VALUES ('first_response'), ('resolution')) AS m(metric) CROSS JOIN clock
  `);
  const handoffs = new Map(result.rows.map((row) => [row.metric, row.at]));
  for (const [metric, at] of handoffs) {
    await tx
      .update(slaPauseTable)
      .set({ endedAt: sql`${at}::timestamptz` })
      .where(
        and(
          eq(slaPauseTable.workItemId, workItemId),
          eq(slaPauseTable.metric, metric),
          eq(slaPauseTable.reason, "resolved"),
          isNull(slaPauseTable.endedAt),
        ),
      );
  }
  await tx
    .delete(workItemSlaCacheTable)
    .where(
      and(
        eq(workItemSlaCacheTable.workItemId, workItemId),
        eq(workItemSlaCacheTable.metric, "resolution"),
      ),
    );
  return handoffs;
}

export async function openWaitingCustomerSlaPauses(
  tx: Transaction,
  workItemId: string,
  handoffs?: Map<string, string>,
): Promise<void> {
  await tx.insert(slaPauseTable).values(
    SLA_METRICS.map((metric) => {
      const at = handoffs?.get(metric);
      return {
        workItemId,
        metric,
        startedAt: at ? sql`${at}::timestamptz` : sql`clock_timestamp()`,
        reason: "waiting_customer",
      };
    }),
  );
}
