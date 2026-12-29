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
 * Completion: keep `resolved_at` fixed and hand off each automatic pause at a free key.
 * An open manual pause stays, so the insert hits the one-open unique index (409).
 */
export async function openResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
): Promise<void> {
  for (const metric of SLA_METRICS) {
    const result = await tx.execute<{ at: string; cutoff: string }>(sql`
      SELECT COALESCE(
        CASE WHEN NOT EXISTS (
          SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
            AND p.metric = ${metric} AND p.reason = 'waiting_customer'
            AND p.ended_at IS NULL AND p.started_at <= w.at
        ) AND EXISTS (
          SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
            AND p.metric = ${metric} AND p.started_at = w.at AND p.ended_at IS NOT NULL
        ) THEN (
          SELECT candidate.at FROM generate_series(0, 999) n
          CROSS JOIN LATERAL (SELECT date_trunc('milliseconds', w.at)
            + n * interval '1 microsecond' AS at) candidate
          WHERE NOT EXISTS (SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
            AND p.metric = ${metric} AND p.started_at = candidate.at)
          ORDER BY (candidate.at < w.at),
            CASE WHEN candidate.at >= w.at THEN candidate.at END ASC,
            candidate.at DESC LIMIT 1
        ) END,
        (SELECT w.at + n * interval '1 microsecond'
          FROM generate_series(0, (SELECT count(*)::int FROM sla_pause p
            WHERE p.work_item_id = ${workItemId} AND p.metric = ${metric})) n
          WHERE NOT EXISTS (SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
            AND p.metric = ${metric} AND p.started_at = w.at + n * interval '1 microsecond')
          ORDER BY n LIMIT 1)
      )::text AS at,
      w.at::text AS cutoff
      FROM (
        SELECT resolved_at AT TIME ZONE 'UTC' AS at FROM work_item WHERE id = ${workItemId}
      ) w
    `);
    const row = result.rows[0];
    if (!row) throw new Error("Resolved SLA handoff unavailable");
    const { at, cutoff } = row;
    await tx
      .update(slaPauseTable)
      .set({
        endedAt: sql`CASE WHEN ${slaPauseTable.startedAt} > ${cutoff}::timestamptz THEN ${slaPauseTable.startedAt} ELSE ${at}::timestamptz END`,
      })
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
    SELECT m.metric, (CASE WHEN ${handoffToWaiting}::boolean AND EXISTS (
        SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
          AND p.metric = m.metric AND p.started_at = c.at
      ) THEN (
        SELECT c.at + n * interval '1 microsecond'
        FROM generate_series(0, (SELECT count(*)::int FROM sla_pause p
          WHERE p.work_item_id = ${workItemId} AND p.metric = m.metric)) n
        WHERE NOT EXISTS (SELECT 1 FROM sla_pause p WHERE p.work_item_id = ${workItemId}
          AND p.metric = m.metric AND p.started_at = c.at + n * interval '1 microsecond')
        ORDER BY n LIMIT 1
      ) ELSE c.at END)::text AS at
    FROM (VALUES ('first_response'), ('resolution')) AS m(metric)
    CROSS JOIN clock
    CROSS JOIN LATERAL (
      SELECT GREATEST(clock.at, max(p.started_at)) AS at FROM sla_pause p
      WHERE p.work_item_id = ${workItemId} AND p.metric = m.metric
        AND p.reason = 'resolved' AND p.ended_at IS NULL
    ) c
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
