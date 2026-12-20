import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { projectTable } from "../database/schema";

/** Live workspace projects in canonical sidebar order, optionally restricted to reachable ids. */
export async function listLiveWorkspaceProjectsInOrder(
  executor: Executor,
  workspaceId: string,
  projectIds?: readonly string[],
): Promise<Array<typeof projectTable.$inferSelect>> {
  if (projectIds !== undefined && projectIds.length === 0) return [];
  const conditions = [
    eq(projectTable.workspaceId, workspaceId),
    isNull(projectTable.deletedAt),
  ];
  if (projectIds !== undefined)
    conditions.push(inArray(projectTable.id, [...projectIds]));
  return executor
    .select()
    .from(projectTable)
    .where(and(...conditions))
    .orderBy(
      asc(projectTable.position),
      asc(projectTable.createdAt),
      asc(projectTable.id),
    );
}
