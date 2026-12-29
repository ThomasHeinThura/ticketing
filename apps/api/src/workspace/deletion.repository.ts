import { asc, inArray } from "drizzle-orm";
import { schema } from "../database";
import type { Transaction } from "../database/executor";

export async function lockWorkspaceProjectsForDeletion(
  tx: Transaction,
  workspaceIds: string[],
) {
  return tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(inArray(schema.projectTable.workspaceId, workspaceIds))
    .orderBy(asc(schema.projectTable.id))
    .for("update");
}
