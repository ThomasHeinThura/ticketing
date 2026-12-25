/**
 * Query ownership for the `resolved` SLA pause lifecycle (WF-17/WF-18, SLA-9). Every function runs
 * in the caller's transaction, under its work-item lock.
 */
import { SLA_METRICS } from "@taskdesk/domain";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Transaction } from "../database/executor";
import { slaPauseTable } from "../database/migration-schema";
import { workItemSlaCacheTable } from "../database/schema";

/**
 * Completion: ends any open automatic pause and opens a `resolved` one per metric from
 * `resolvedAt`. An open manual pause stays, so the insert hits the one-open unique index (409).
 */
export async function openResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
  resolvedAt: Date,
): Promise<void> {
  const at = resolvedAt.toISOString();
  await tx
    .update(slaPauseTable)
    .set({
      endedAt: sql`GREATEST(${at}::timestamptz, ${slaPauseTable.startedAt})`,
    })
    .where(
      and(
        eq(slaPauseTable.workItemId, workItemId),
        ne(slaPauseTable.reason, "manual"),
        isNull(slaPauseTable.endedAt),
      ),
    );
  await tx.insert(slaPauseTable).values(
    SLA_METRICS.map((metric) => ({
      workItemId,
      metric,
      // `started_at` is part of the primary key: step past an earlier pause that began at or
      // after `resolved_at` (GREATEST ignores the NULL of no rows).
      startedAt: sql`GREATEST(${at}::timestamptz, (
        SELECT max(started_at) + interval '1 millisecond' FROM sla_pause
        WHERE work_item_id = ${workItemId} AND metric = ${metric}
      ))`,
      reason: "resolved",
    })),
  );
}

/**
 * Reopen: closes the open `resolved` pauses (none on an item closed without them) and drops the
 * cached `resolution` state. Its `met`/`missed` no longer holds, and without the row `sla-scan`
 * raises a fresh at-risk/breach edge. A first response stays stopped (or cached open).
 */
export async function closeResolvedSlaPauses(
  tx: Transaction,
  workItemId: string,
): Promise<void> {
  await tx
    .update(slaPauseTable)
    .set({
      endedAt: sql`GREATEST(clock_timestamp(), ${slaPauseTable.startedAt})`,
    })
    .where(
      and(
        eq(slaPauseTable.workItemId, workItemId),
        eq(slaPauseTable.reason, "resolved"),
        isNull(slaPauseTable.endedAt),
      ),
    );
  await tx
    .delete(workItemSlaCacheTable)
    .where(
      and(
        eq(workItemSlaCacheTable.workItemId, workItemId),
        eq(workItemSlaCacheTable.metric, "resolution"),
      ),
    );
}
