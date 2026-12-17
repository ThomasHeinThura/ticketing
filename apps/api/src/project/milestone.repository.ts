import { and, eq } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { milestoneTable } from "../database/schema";

/** The scope of one milestone of one project: another project's milestone is never matched. */
export function milestoneScope(projectId: string, milestoneId: string) {
  return and(
    eq(milestoneTable.id, milestoneId),
    eq(milestoneTable.projectId, projectId),
  );
}

export async function findMilestone(
  executor: Executor,
  projectId: string,
  id: string,
) {
  const [milestone] = await executor
    .select({ id: milestoneTable.id })
    .from(milestoneTable)
    .where(milestoneScope(projectId, id))
    .limit(1);
  return milestone;
}

export async function lockMilestoneForUpdate(
  executor: Executor,
  projectId: string,
  milestoneId: string,
) {
  const [before] = await executor
    .select({
      name: milestoneTable.name,
      date: milestoneTable.date,
      reachedAt: milestoneTable.reachedAt,
      customerVisible: milestoneTable.customerVisible,
    })
    .from(milestoneTable)
    .where(milestoneScope(projectId, milestoneId))
    .for("update")
    .limit(1);
  return before;
}
