import { asc, eq, inArray } from "drizzle-orm";
import type { Transaction } from "../database/executor";
import { workItemRelationTable, workItemTable } from "../database/schema";

/**
 * Read-only loaders for the create-relation replay guard. Rows are taken `FOR SHARE`
 * inside the revalidation transaction: `assertWorkItemStillLive` only closes the
 * soft-delete/archive window when the row it judges is read under a lock the same
 * transaction holds (apps/api/src/work-item/assert-work-item-live.ts).
 */
export async function loadRelationReplayRow(
  tx: Transaction,
  relationId: string,
) {
  const [row] = await tx
    .select({
      id: workItemRelationTable.id,
      sourceId: workItemRelationTable.sourceId,
      targetId: workItemRelationTable.targetId,
      type: workItemRelationTable.type,
      createdAt: workItemRelationTable.createdAt,
    })
    .from(workItemRelationTable)
    .where(eq(workItemRelationTable.id, relationId))
    .for("share")
    .limit(1);
  return row ?? null;
}

export async function loadRelationReplayEndpoints(
  tx: Transaction,
  ids: readonly string[],
) {
  return tx
    .select({
      id: workItemTable.id,
      key: workItemTable.key,
      projectId: workItemTable.projectId,
      workspaceId: workItemTable.workspaceId,
      deletedAt: workItemTable.deletedAt,
      archivedAt: workItemTable.archivedAt,
    })
    .from(workItemTable)
    .where(inArray(workItemTable.id, [...new Set(ids)]))
    .orderBy(asc(workItemTable.id))
    .for("share");
}
