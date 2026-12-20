import { and, eq, inArray, isNull } from "drizzle-orm";
import db from "../database";
import { activityTable, workItemKeyAliasTable } from "../database/schema";
import type { MoveWorkItemReplayReceipt } from "./move-replay";

export type MoveActivityFact = {
  workItemId: string;
  sourceProjectId: string;
  sourceKey: string;
  targetProjectId: string;
  targetKey: string;
  moveChildren: boolean;
};

export type MoveReplayEvidence = {
  aliases: readonly {
    oldKey: string;
    workItemId: string;
  }[];
  activities: readonly MoveActivityFact[];
};

function toMoveActivityFact(row: {
  workItemId: string;
  oldValue: unknown;
  newValue: unknown;
  payload: unknown;
}): MoveActivityFact | undefined {
  if (
    typeof row.oldValue !== "object" ||
    row.oldValue === null ||
    typeof row.newValue !== "object" ||
    row.newValue === null ||
    typeof row.payload !== "object" ||
    row.payload === null
  )
    return undefined;
  const oldValue = row.oldValue as Record<string, unknown>;
  const newValue = row.newValue as Record<string, unknown>;
  const payload = row.payload as Record<string, unknown>;
  if (
    typeof oldValue.projectId !== "string" ||
    typeof oldValue.key !== "string" ||
    typeof newValue.projectId !== "string" ||
    typeof newValue.key !== "string" ||
    typeof payload.moveChildren !== "boolean"
  )
    return undefined;
  return {
    workItemId: row.workItemId,
    sourceProjectId: oldValue.projectId,
    sourceKey: oldValue.key,
    targetProjectId: newValue.projectId,
    targetKey: newValue.key,
    moveChildren: payload.moveChildren,
  };
}

/** Read-only immutable evidence for a parked move replay: retired key aliases plus native project-move journal rows. */
export async function loadMoveReplayEvidence(
  workspaceId: string,
  receipt: MoveWorkItemReplayReceipt,
): Promise<MoveReplayEvidence> {
  const ids = receipt.moved.map((entry) => entry.id);
  const fromKeys = receipt.moved.map((entry) => entry.fromKey);
  const [aliases, rows] = await Promise.all([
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
  const activities = rows.flatMap((row) => {
    const fact = toMoveActivityFact(row);
    return fact ? [fact] : [];
  });
  return { aliases, activities };
}
