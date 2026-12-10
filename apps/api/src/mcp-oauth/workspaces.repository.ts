import { asc, eq, inArray } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import {
  projectTable,
  workspaceTable,
  workspaceUserTable,
} from "../database/schema";

/** Workspaces the user is a member of (membership only, no instance-admin bypass). */
export async function listMemberWorkspaces(userId: string) {
  return db
    .selectDistinct({ id: workspaceTable.id, name: workspaceTable.name })
    .from(workspaceUserTable)
    .innerJoin(
      workspaceTable,
      eq(workspaceUserTable.workspaceId, workspaceTable.id),
    )
    .where(eq(workspaceUserTable.userId, userId))
    .orderBy(asc(workspaceTable.name), asc(workspaceTable.id));
}

/** Distinct parent workspace IDs for the given project IDs. */
export async function listProjectWorkspaceIds(
  projectIds: string[],
  executor: Executor = db,
): Promise<string[]> {
  if (projectIds.length === 0) return [];
  const rows = await executor
    .select({ workspaceId: projectTable.workspaceId })
    .from(projectTable)
    .where(inArray(projectTable.id, projectIds));
  return rows.map((row) => row.workspaceId);
}
