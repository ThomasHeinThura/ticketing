/**
 * Query ownership for the `resolved` SLA pause lifecycle (WF-17/WF-18, SLA-9). Every function runs
 * in the caller's transaction, under its work-item lock.
 */
import { SLA_METRICS } from "@taskdesk/domain";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Transaction } from "../database/executor";
import { slaPauseTable } from "../database/migration-schema";
import { workItemSlaCacheTable, workItemTable } from "../database/schema";

/**
 * Completion: hand off each automatic pause at `resolved_at`, moved on only when that key is
 * taken or an open waiting pause starts later. With no waiting pause to cover the step,
 * `resolved_at` moves with it and is returned.
 * An open manual pause stays, so the insert hits the one-open unique index (409).
 */
export async function openResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
): Promise<Date | undefined> {
  let resolvedAt: Date | undefined;
  for (const metric of SLA_METRICS) {
    const result = await tx.execute<{
      at: string;
      bumped: boolean;
      waiting: boolean;
    }>(sql`
      SELECT (CASE WHEN m.bumped
          THEN GREATEST(w.at, m.last) + interval '1 microsecond' ELSE w.at END)::text AS at,
        m.bumped, m.waiting
      FROM (
        SELECT resolved_at AT TIME ZONE 'UTC' AS at FROM work_item WHERE id = ${workItemId}
      ) w
      CROSS JOIN LATERAL (
        SELECT max(p.started_at) AS last,
          COALESCE(bool_or(p.started_at = w.at OR (p.started_at > w.at
            AND p.reason = 'waiting_customer' AND p.ended_at IS NULL)), false) AS bumped,
          COALESCE(bool_or(p.reason = 'waiting_customer' AND p.ended_at IS NULL), false) AS waiting
        FROM sla_pause p WHERE p.work_item_id = ${workItemId} AND p.metric = ${metric}
      ) m
    `);
    const row = result.rows[0];
    if (!row) throw new Error("Resolved SLA handoff unavailable");
    const { at } = row;
    if (row.bumped && !row.waiting) {
      const [moved] = await tx
        .update(workItemTable)
        .set({
          resolvedAt: sql`GREATEST(${workItemTable.resolvedAt}, ${at}::timestamptz AT TIME ZONE 'UTC')`,
        })
        .where(eq(workItemTable.id, workItemId))
        .returning({ resolvedAt: workItemTable.resolvedAt });
      resolvedAt = moved?.resolvedAt ?? undefined;
    }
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
  return resolvedAt;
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
        SELECT max(p.started_at) FROM sla_pause p
        WHERE p.work_item_id = ${workItemId} AND p.metric = m.metric
      ) + interval '1 microsecond' ELSE c.at END)::text AS at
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
