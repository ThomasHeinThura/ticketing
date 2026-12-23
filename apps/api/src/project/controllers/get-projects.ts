import type { SQL } from "drizzle-orm";
import { and, eq, inArray, isNull } from "drizzle-orm";
import db from "../../database";
import { projectTable } from "../../database/schema";
import { loadVisibleProjectSubtrees } from "../descendants.repository";
import { getProjectListVisibleEditTimestamps } from "../list-recency.repository";
import { listWorkItemProjectStatistics } from "../statistics.repository";

type ProjectStatistics = {
  completionPercentage: number;
  totalTasks: number;
  dueDate: Date | null;
};

const EMPTY_STATISTICS: ProjectStatistics = {
  completionPercentage: 0,
  totalTasks: 0,
  dueDate: null,
};

type ProjectStatisticsWithCompleted = ProjectStatistics & {
  completedTasks: number;
  openTasks: number;
};

/** Completion over live non-cancelled work; 100 is reserved for genuinely empty open work. */
export function projectCompletionPercentage(
  completedTasks: number,
  totalTasks: number,
): number {
  if (totalTasks === 0) return 0;
  const openTasks = totalTasks - completedTasks;
  if (openTasks === 0 && completedTasks > 0) return 100;
  return Math.min(99, Math.round((completedTasks / totalTasks) * 100));
}

/** Pure reach-filtered aggregation of the visible subtree, including its root. */
export function aggregateVisibleTreeStatistics(
  subtrees: ReadonlyMap<string, readonly string[]>,
  workItemReadableProjectIds: readonly string[],
  statisticsByProject: ReadonlyMap<string, ProjectStatisticsWithCompleted>,
) {
  const result = new Map<string, ProjectStatistics>();
  const readable = new Set(workItemReadableProjectIds);
  for (const [rootId, ids] of subtrees) {
    // Do not emit an aggregate that would reveal that hidden/unreachable descendants exist.
    if (!ids.some((id) => id !== rootId && readable.has(id))) continue;
    let totalTasks = 0;
    let completedTasks = 0;
    let openTasks = 0;
    let dueDate: Date | null = null;
    for (const id of ids) {
      if (!readable.has(id)) continue;
      const statistics = statisticsByProject.get(id);
      if (!statistics) continue;
      totalTasks += statistics.totalTasks;
      completedTasks += statistics.completedTasks;
      openTasks += statistics.openTasks;
      if (statistics.dueDate && (!dueDate || statistics.dueDate < dueDate))
        dueDate = statistics.dueDate;
    }
    result.set(rootId, {
      totalTasks,
      completionPercentage: projectCompletionPercentage(
        completedTasks,
        completedTasks + openTasks,
      ),
      dueDate,
    });
  }
  return result;
}

async function getProjectStatistics(
  workspaceId: string,
  includeArchived: boolean,
  reachFilter: SQL | undefined,
  reachableProjectIds: readonly string[] | null,
) {
  const rollups = await listWorkItemProjectStatistics({
    workspaceId,
    projectIds: reachableProjectIds,
    includeArchived,
    reachFilter,
  });
  const statisticsByProject = new Map<string, ProjectStatistics>();
  for (const [projectId, row] of rollups)
    statisticsByProject.set(projectId, {
      totalTasks: row.completedTasks + row.openTasks,
      completionPercentage: projectCompletionPercentage(
        row.completedTasks,
        row.completedTasks + row.openTasks,
      ),
      dueDate: row.dueDate,
    });
  return statisticsByProject;
}

async function getVisibleTreeStatistics(
  workspaceId: string,
  roots: readonly string[],
  workItemReadableProjectIds: readonly string[],
) {
  const result = new Map<string, ProjectStatistics>();
  if (roots.length === 0 || workItemReadableProjectIds.length === 0)
    return result;

  const subtrees = await loadVisibleProjectSubtrees(db, workspaceId, roots);
  const readable = new Set(workItemReadableProjectIds);
  const visibleIds = new Set<string>();
  for (const ids of subtrees.values()) {
    for (const id of ids) if (readable.has(id)) visibleIds.add(id);
  }
  if (visibleIds.size === 0) return result;

  const rollups = await listWorkItemProjectStatistics({
    workspaceId,
    projectIds: [...visibleIds],
    includeArchived: false,
  });
  const statisticsByProject = new Map<string, ProjectStatisticsWithCompleted>();
  for (const [projectId, row] of rollups)
    statisticsByProject.set(projectId, {
      completedTasks: row.completedTasks,
      openTasks: row.openTasks,
      totalTasks: row.completedTasks + row.openTasks,
      completionPercentage: projectCompletionPercentage(
        row.completedTasks,
        row.completedTasks + row.openTasks,
      ),
      dueDate: row.dueDate,
    });

  return aggregateVisibleTreeStatistics(
    subtrees,
    workItemReadableProjectIds,
    statisticsByProject,
  );
}

/**
 * `reachableProjectIds` (#740) restricts the list to projects the caller reaches. It is
 * required, not optional, so a new caller cannot forget it: pass `null` only for a trusted,
 * non-request context that has no caller (none exists today).
 */
async function getProjects(
  workspaceId: string,
  includeArchived: boolean,
  reachableProjectIds: readonly string[] | null,
  includeDeleted = false,
  workItemReadableProjectIds: readonly string[] = [],
) {
  if (reachableProjectIds !== null && reachableProjectIds.length === 0) {
    return [];
  }
  const reachFilter =
    reachableProjectIds === null
      ? undefined
      : inArray(projectTable.id, [...reachableProjectIds]);
  const projects = await db.query.projectTable.findMany({
    // #187 / PR-16: `archivedAt` and `deletedAt` are independent. The default list excludes
    // both; `includeArchived` reveals archived rows and `includeDeleted` reveals rows still
    // inside their 30-day soft-delete window, each on its own. Statistics (below) never
    // cover a deleted project, so a revealed deleted project shows empty statistics.
    where: and(
      eq(projectTable.workspaceId, workspaceId),
      includeArchived ? undefined : isNull(projectTable.archivedAt),
      includeDeleted ? undefined : isNull(projectTable.deletedAt),
      reachFilter,
    ),
    // `id` is the deterministic tie-breaker: without it, rows sharing both a
    // position and a createdAt come back in an unspecified order.
    orderBy: (project, { asc }) => [
      asc(project.position),
      asc(project.createdAt),
      asc(project.id),
    ],
  });

  const projectIds = projects.map((project) => project.id);
  const statisticsByProject = await getProjectStatistics(
    workspaceId,
    includeArchived,
    reachFilter,
    reachableProjectIds,
  );
  const descendantStatisticsByProject = await getVisibleTreeStatistics(
    workspaceId,
    projectIds,
    workItemReadableProjectIds,
  );
  const lastProjectEditAtByProject = await getProjectListVisibleEditTimestamps(
    workspaceId,
    projectIds,
  );

  return projects.map((project) => ({
    ...project,
    statistics: statisticsByProject.get(project.id) ?? EMPTY_STATISTICS,
    lastProjectEditAt:
      lastProjectEditAtByProject.get(project.id) ?? project.createdAt,
    ...(descendantStatisticsByProject.has(project.id)
      ? {
          descendantStatistics: descendantStatisticsByProject.get(project.id),
        }
      : {}),
    archivedTasks: [],
    plannedTasks: [],
    columns: [],
  }));
}

export default getProjects;
