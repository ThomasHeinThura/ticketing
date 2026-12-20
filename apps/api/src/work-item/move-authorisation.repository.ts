import { and, eq, isNull } from "drizzle-orm";
import db from "../database";
import { projectTable } from "../database/schema";

export type AuthorisedMoveProject = {
  id: string;
  workspaceId: string;
  organisationId: string | null;
};

/** Loads a live (neither deleted nor archived) move endpoint project inside the route workspace. */
export async function loadActiveMoveProject(
  workspaceId: string,
  projectId: string,
): Promise<AuthorisedMoveProject | undefined> {
  const [project] = await db
    .select({
      id: projectTable.id,
      workspaceId: projectTable.workspaceId,
      organisationId: projectTable.organisationId,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
        isNull(projectTable.archivedAt),
      ),
    )
    .limit(1);
  return project;
}
