import type { SlaMetric } from "@taskdesk/domain";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { workItemTable } from "../database/schema";

type StoredPause = {
  metric: SlaMetric;
  startedAt: string;
  endedAt: string | null;
  reason: string;
};

async function readSlaFacts(executor: Executor, where: SQL) {
  const rows = await executor
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      workspaceId: workItemTable.workspaceId,
      projectId: workItemTable.projectId,
      typeId: workItemTable.typeId,
      priority: workItemTable.priority,
      slaStartedAt: workItemTable.slaStartedAt,
      slaPolicyVersionId: workItemTable.slaPolicyVersionId,
      firstResponseAt: workItemTable.firstResponseAt,
      resolvedAt: workItemTable.resolvedAt,
      createdAt: workItemTable.createdAt,
      pauses: sql<StoredPause[]>`COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'metric', p.metric, 'startedAt', p.started_at,
          'endedAt', p.ended_at, 'reason', p.reason
        ) ORDER BY p.started_at)
        FROM sla_pause p WHERE p.work_item_id = ${workItemTable.id}
      ), '[]'::jsonb)`,
    })
    .from(workItemTable)
    .where(where);
  return rows.map((row) => ({
    ...row,
    pauses: row.pauses.map((pause) => ({
      ...pause,
      startedAt: new Date(pause.startedAt),
      endedAt: pause.endedAt === null ? null : new Date(pause.endedAt),
    })),
  }));
}

export async function readStaffSlaFacts(
  executor: Executor,
  key: string,
  workspaceId: string,
) {
  return (
    await readSlaFacts(
      executor,
      and(
        eq(workItemTable.key, key),
        eq(workItemTable.workspaceId, workspaceId),
      ) as SQL,
    )
  )[0];
}

export async function readPortalSlaFacts(
  executor: Executor,
  id: string,
  requesterId: string,
) {
  return (
    await readSlaFacts(
      executor,
      and(
        eq(workItemTable.id, id),
        eq(workItemTable.requesterId, requesterId),
        isNull(workItemTable.deletedAt),
      ) as SQL,
    )
  )[0];
}

export async function readRowSlaFacts(executor: Executor, ids: string[]) {
  if (ids.length === 0) return [];
  return readSlaFacts(executor, inArray(workItemTable.id, ids));
}
