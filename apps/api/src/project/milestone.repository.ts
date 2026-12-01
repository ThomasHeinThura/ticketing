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

/**
 * Whether the customer portal shows the milestone now, read under a row lock so two toggles never
 * interleave their audit rows; `null` when the project has no such milestone.
 */
export async function lockMilestoneVisibility(
  tx: Executor,
  projectId: string,
  milestoneId: string,
): Promise<boolean | null> {
  const [current] = await tx
    .select({ customerVisible: milestoneTable.customerVisible })
    .from(milestoneTable)
    .where(milestoneScope(projectId, milestoneId))
    .for("update")
    .limit(1);
  return current?.customerVisible ?? null;
}
