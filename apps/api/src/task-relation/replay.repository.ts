import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import type { Transaction } from "../database/executor";
import { currentProjectReachPredicate } from "../database/repositories/identity-scope.repository";
import { projectTable, taskRelationTable, taskTable } from "../database/schema";

/**
 * Read-only loaders for the create-task-relation replay guard, locked `FOR SHARE`
 * inside the revalidation transaction so a concurrent freeze cannot invalidate the
 * facts the guard just proved (the same TOCTOU class apps/api/src/work-item/
 * assert-work-item-live.ts documents).
 */
export async function loadTaskRelationReplayRow(
  tx: Transaction,
  relationId: string,
) {
  const [row] = await tx
    .select({
      id: taskRelationTable.id,
      sourceTaskId: taskRelationTable.sourceTaskId,
      targetTaskId: taskRelationTable.targetTaskId,
      relationType: taskRelationTable.relationType,
      createdAt: taskRelationTable.createdAt,
    })
    .from(taskRelationTable)
    .where(eq(taskRelationTable.id, relationId))
    .for("share")
    .limit(1);
  return row ?? null;
}

export async function loadTaskRelationReplayTask(
  tx: Transaction,
  identity: ResolvedIdentity,
  taskId: string,
  workspaceId: string,
) {
  const [task] = await tx
    .select({
      id: taskTable.id,
      projectId: taskTable.projectId,
      workspaceId: projectTable.workspaceId,
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .where(
      and(
        eq(taskTable.id, taskId),
        eq(projectTable.workspaceId, workspaceId),
        isNull(projectTable.deletedAt),
        currentProjectReachPredicate(
          identity,
          projectTable.id,
          projectTable.workspaceId,
          projectTable.organisationId,
          tx,
        ),
      ),
    )
    .for("share", { of: taskTable })
    .limit(1);
  return task ?? null;
}
