import { and, eq, sql } from "drizzle-orm";
import type { Executor, Transaction } from "../database/executor";
import {
  prerequisiteReminderSentTable,
  prerequisiteTable,
} from "../database/schema";

export type PrerequisiteUpdate = {
  title?: string;
  ownerSide?: "us" | "customer" | "both";
  dueDate?: Date | null;
  isBlocking?: boolean;
  completed?: boolean;
};

export async function findPrerequisiteByProjectAndId(
  executor: Executor,
  projectId: string,
  prerequisiteId: string,
) {
  const [row] = await executor
    .select({ id: prerequisiteTable.id })
    .from(prerequisiteTable)
    .where(
      and(
        eq(prerequisiteTable.id, prerequisiteId),
        eq(prerequisiteTable.projectId, projectId),
      ),
    )
    .limit(1);
  return row;
}

export async function lockPrerequisiteForUpdate(
  tx: Transaction,
  projectId: string,
  prerequisiteId: string,
) {
  const [row] = await tx
    .select()
    .from(prerequisiteTable)
    .where(
      and(
        eq(prerequisiteTable.id, prerequisiteId),
        eq(prerequisiteTable.projectId, projectId),
      ),
    )
    .for("update")
    .limit(1);
  return row;
}

export async function savePrerequisiteUpdate(
  tx: Transaction,
  projectId: string,
  prerequisiteId: string,
  changes: PrerequisiteUpdate,
  previous: { dueDate: Date | null; completedAt: Date | null },
) {
  const [updated] = await tx
    .update(prerequisiteTable)
    .set({
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.ownerSide !== undefined
        ? { ownerSide: changes.ownerSide }
        : {}),
      ...(changes.dueDate !== undefined ? { dueDate: changes.dueDate } : {}),
      ...(changes.isBlocking !== undefined
        ? { isBlocking: changes.isBlocking }
        : {}),
      ...(changes.completed !== undefined
        ? { completedAt: changes.completed ? new Date() : null }
        : {}),
      updatedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp())::timestamp, ${prerequisiteTable.updatedAt} + interval '1 millisecond')`,
    })
    .where(
      and(
        eq(prerequisiteTable.id, prerequisiteId),
        eq(prerequisiteTable.projectId, projectId),
      ),
    )
    .returning();
  if (
    updated &&
    ((changes.dueDate !== undefined &&
      changes.dueDate?.getTime() !== previous.dueDate?.getTime()) ||
      (changes.completed === false && previous.completedAt !== null))
  ) {
    await tx
      .delete(prerequisiteReminderSentTable)
      .where(eq(prerequisiteReminderSentTable.prerequisiteId, prerequisiteId));
  }
  return updated;
}
