import { eq } from "drizzle-orm";
import { schema } from "../database";
import type { Transaction } from "../database/executor";
import { importRunTable } from "../database/schema-imports";

export async function lockImportWorkspaceShare(
  tx: Transaction,
  workspaceId: string,
) {
  await tx
    .select({ id: schema.workspaceTable.id })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId))
    .for("share");
}

/**
 * Workspace -> import_run: share the run's workspace before locking the run, so an import writer
 * cannot cross workspace deletion (workspace, then projects and runs). A missing run locks
 * nothing; the caller keeps its own 403/404 order.
 */
export async function lockImportRunWorkspaceShare(
  tx: Transaction,
  runId: string,
) {
  const [run] = await tx
    .select({ workspaceId: importRunTable.workspaceId })
    .from(importRunTable)
    .where(eq(importRunTable.id, runId))
    .limit(1);
  if (run) await lockImportWorkspaceShare(tx, run.workspaceId);
  return run?.workspaceId;
}
