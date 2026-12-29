import { and, eq } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { pendingActionTable } from "../database/schema";

/** False when a conflicting row, normally an outstanding identical request, stopped the insert. */
export async function insertPendingActionUnlessConflicting(
  executor: Executor,
  values: typeof pendingActionTable.$inferInsert,
): Promise<boolean> {
  const rows = await executor
    .insert(pendingActionTable)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: pendingActionTable.id });
  return rows.length > 0;
}

export async function findOutstandingPendingActionId(
  executor: Executor,
  request: {
    requestedByPersonId: string;
    action: (typeof pendingActionTable.$inferSelect)["action"];
    targetIds: string[];
    targetType: string;
    routeKey: string;
  },
): Promise<string | undefined> {
  const [row] = await executor
    .select({ id: pendingActionTable.id })
    .from(pendingActionTable)
    .where(
      and(
        eq(pendingActionTable.requestedByPersonId, request.requestedByPersonId),
        eq(pendingActionTable.action, request.action),
        eq(pendingActionTable.targetIds, request.targetIds),
        eq(pendingActionTable.targetType, request.targetType),
        eq(pendingActionTable.routeKey, request.routeKey),
        eq(pendingActionTable.state, "pending"),
      ),
    )
    .limit(1);
  return row?.id;
}
