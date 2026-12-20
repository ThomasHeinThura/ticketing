import { and, eq } from "drizzle-orm";
import db from "../database";
import { taskActivityTable, taskTable } from "../database/schema";

export type LegacyMoveEvidence = {
  taskCreatedAt: Date | undefined;
  moveEvents: readonly { eventData: unknown }[];
};

/** Read-only immutable evidence for a parked legacy move replay. */
export async function loadLegacyMoveEvidence(
  taskId: string,
): Promise<LegacyMoveEvidence> {
  const [task, moveEvents] = await Promise.all([
    db
      .select({ createdAt: taskTable.createdAt })
      .from(taskTable)
      .where(eq(taskTable.id, taskId))
      .limit(1)
      .then((rows) => rows[0]),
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
  return { taskCreatedAt: task?.createdAt, moveEvents };
}
