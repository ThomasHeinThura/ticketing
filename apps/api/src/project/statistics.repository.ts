import { and, count, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import db from "../database";
import {
  projectTable,
  stateTable,
  stateTemplateTable,
  workItemTable,
} from "../database/schema";

export type WorkItemProjectStatistics = {
  projectId: string;
  completedTasks: number;
  openTasks: number;
  dueDate: Date | null;
};

/** Counts live work from the same grouped snapshot as its earliest open due date. */
export async function listWorkItemProjectStatistics({
  workspaceId,
  projectIds,
  includeArchived,
  reachFilter,
}: {
  workspaceId: string;
  projectIds: readonly string[] | null;
  includeArchived: boolean;
  reachFilter?: SQL;
}): Promise<Map<string, WorkItemProjectStatistics>> {
  if (projectIds !== null && projectIds.length === 0) return new Map();
  const rows = await db
    .select({
      projectId: workItemTable.projectId,
      completedTasks: count(
        sql`case when ${stateTemplateTable.group} = 'completed' then 1 end`,
      ),
      openTasks: count(
        sql`case when ${stateTemplateTable.group} NOT IN ('completed', 'cancelled') then 1 end`,
      ),
      dueDate:
        sql<Date | null>`min(case when ${stateTemplateTable.group} NOT IN ('completed', 'cancelled') then ${workItemTable.dueDate} end)`.mapWith(
          workItemTable.dueDate,
        ),
    })
    .from(workItemTable)
    .innerJoin(projectTable, eq(workItemTable.projectId, projectTable.id))
    .innerJoin(stateTable, eq(workItemTable.stateId, stateTable.id))
    .innerJoin(
      stateTemplateTable,
      eq(stateTable.stateTemplateId, stateTemplateTable.id),
    )
    .where(
      and(
        eq(projectTable.workspaceId, workspaceId),
        projectIds === null
          ? undefined
          : inArray(workItemTable.projectId, [...projectIds]),
        isNull(workItemTable.archivedAt),
        isNull(workItemTable.deletedAt),
        includeArchived ? undefined : isNull(projectTable.archivedAt),
        isNull(projectTable.deletedAt),
        reachFilter,
      ),
    )
    .groupBy(workItemTable.projectId);
  return new Map(
    rows.map((row) => [
      row.projectId,
      {
        projectId: row.projectId,
        completedTasks: Number(row.completedTasks),
        openTasks: Number(row.openTasks),
        dueDate: row.dueDate ?? null,
      },
    ]),
  );
}
