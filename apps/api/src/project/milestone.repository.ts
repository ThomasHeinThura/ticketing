import { and, eq } from "drizzle-orm";
import { milestoneTable } from "../database/schema";

/** The scope of one milestone of one project: another project's milestone is never matched. */
export function milestoneScope(projectId: string, milestoneId: string) {
  return and(
    eq(milestoneTable.id, milestoneId),
    eq(milestoneTable.projectId, projectId),
  );
}
