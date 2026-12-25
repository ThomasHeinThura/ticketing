import { eq } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import { importRunTable } from "../../database/schema-imports";

/** Locks the run row until `tx` ends; taken before the worker lease, never after it. */
export async function lockImportRunRow(
  tx: Transaction,
  runId: string,
): Promise<void> {
  await tx
    .select({ id: importRunTable.id })
    .from(importRunTable)
    .where(eq(importRunTable.id, runId))
    .for("update");
}
