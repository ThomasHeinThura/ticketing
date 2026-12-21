import { and, eq } from "drizzle-orm";
import db from "../database";
import { taskActivityTable, taskTable } from "../database/schema";

export type LegacyMoveFact = {
  fromProjectId: string;
  toProjectId: string;
  newStatus: string;
};

export type LegacyMoveEvidence = {
  taskCreatedAt: Date | undefined;
  moveEvents: readonly LegacyMoveFact[];
};

function toLegacyMoveFact(eventData: unknown): LegacyMoveFact | undefined {
  if (typeof eventData !== "object" || eventData === null) return undefined;
  const value = eventData as Record<string, unknown>;
  if (
    typeof value.fromProjectId !== "string" ||
    typeof value.toProjectId !== "string" ||
    typeof value.newStatus !== "string"
  )
    return undefined;
  return {
    fromProjectId: value.fromProjectId,
    toProjectId: value.toProjectId,
    newStatus: value.newStatus,
  };
}

/** Read-only immutable evidence for a parked legacy move replay. */
export async function loadLegacyMoveEvidence(
  taskId: string,
): Promise<LegacyMoveEvidence> {
  const [task, rows] = await Promise.all([
    db
      .select({ createdAt: taskTable.createdAt })
      .from(taskTable)
      .where(eq(taskTable.id, taskId))
      .limit(1)
      .then((result) => result[0]),
    db
      .select({ eventData: taskActivityTable.eventData })
      .from(taskActivityTable)
      .where(
        and(
          eq(taskActivityTable.taskId, taskId),
          eq(taskActivityTable.type, "moved"),
        ),
      ),
  ]);
  const moveEvents = rows.flatMap((row) => {
    const fact = toLegacyMoveFact(row.eventData);
    return fact ? [fact] : [];
  });
  return { taskCreatedAt: task?.createdAt, moveEvents };
}
