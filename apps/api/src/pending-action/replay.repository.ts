import { eq } from "drizzle-orm";
import db from "../database";
import { pendingActionTable } from "../database/schema";

export type PendingActionReplayRow = typeof pendingActionTable.$inferSelect;

export async function findPendingActionReplayRow(
  id: string,
): Promise<PendingActionReplayRow | undefined> {
  const [row] = await db
    .select()
    .from(pendingActionTable)
    .where(eq(pendingActionTable.id, id))
    .limit(1);
  return row;
}
