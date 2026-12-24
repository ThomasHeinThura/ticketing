import { and, eq, inArray } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { pendingActionTable } from "../database/schema";

const WORKSPACE_ACCESS_TARGETS = [
  "service_calendar",
  "saved_view",
  "workspace_member_add",
  "workspace_invitation",
] as const;

export async function listWorkspacePendingDeletionActions(
  executor: Executor,
  workspaceIds: string[],
): Promise<(typeof pendingActionTable.$inferSelect)[]> {
  const rows = await executor
    .select()
    .from(pendingActionTable)
    .where(
      and(
        inArray(pendingActionTable.workspaceId, workspaceIds),
        eq(pendingActionTable.state, "pending"),
        inArray(pendingActionTable.targetType, [...WORKSPACE_ACCESS_TARGETS]),
      ),
    )
    .orderBy(pendingActionTable.id);
  return rows;
}
