import { and, eq, inArray, isNull } from "drizzle-orm";
import db from "../database";
import { activityTable, workItemKeyAliasTable } from "../database/schema";
import type { MoveWorkItemReplayReceipt } from "./move-replay";

export type MoveReplayEvidence = {
  aliases: readonly {
    oldKey: string;
    workItemId: string;
  }[];
  activities: readonly {
    workItemId: string;
    oldValue: unknown;
    newValue: unknown;
    payload: unknown;
  }[];
};

/** Read-only immutable evidence for a parked move replay: retired key aliases plus native project-move journal rows. */
export async function loadMoveReplayEvidence(
  workspaceId: string,
  receipt: MoveWorkItemReplayReceipt,
): Promise<MoveReplayEvidence> {
  const ids = receipt.moved.map((entry) => entry.id);
  const fromKeys = receipt.moved.map((entry) => entry.fromKey);
  const [aliases, activities] = await Promise.all([
    db
      .select({
        oldKey: workItemKeyAliasTable.oldKey,
        workItemId: workItemKeyAliasTable.workItemId,
      })
      .from(workItemKeyAliasTable)
      .where(inArray(workItemKeyAliasTable.oldKey, fromKeys)),
    db
      .select({
        workItemId: activityTable.workItemId,
        oldValue: activityTable.oldValue,
        newValue: activityTable.newValue,
        payload: activityTable.payload,
      })
      .from(activityTable)
      .where(
        and(
          eq(activityTable.workspaceId, workspaceId),
          inArray(activityTable.workItemId, ids),
          eq(activityTable.verb, "updated"),
          eq(activityTable.field, "project"),
          isNull(activityTable.origin),
        ),
      ),
  ]);
  return { aliases, activities };
}
