import { asc, eq } from "drizzle-orm";
import db from "../database";
import { workspaceTable, workspaceUserTable } from "../database/schema";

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
