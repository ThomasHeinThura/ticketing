import { eq } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import { importRunTable } from "../../database/schema-imports";
import { lockImportRunWorkspaceShare } from "../repository";

/** Locks the run row until `tx` ends; taken before the worker lease, never after it. */
export async function lockImportRunRow(
  tx: Transaction,
  runId: string,
): Promise<void> {
  const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
  const [run] = await tx
    .select({ id: importRunTable.id, workspaceId: importRunTable.workspaceId })
    .from(importRunTable)
    .where(eq(importRunTable.id, runId))
    .for("update");
  if (!run || run.workspaceId !== workspaceId)
    throw new Error("Import run not found");
}
