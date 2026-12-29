import { eq } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import { importRunTable } from "../../database/schema-imports";
import { lockImportRunWorkspaceShare } from "../repository";

export async function loadEngineRunControlReplayRun(
  tx: Transaction,
  runId: string,
) {
  const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
  const [run] = await tx
    .select({
      id: importRunTable.id,
      workspaceId: importRunTable.workspaceId,
      projectId: importRunTable.projectId,
      pluginId: importRunTable.pluginId,
      sourceRef: importRunTable.sourceRef,
      sourceConnectionId: importRunTable.sourceConnectionId,
      version: importRunTable.version,
      createdAt: importRunTable.createdAt,
    })
    .from(importRunTable)
    .where(eq(importRunTable.id, runId))
    .for("share")
    .limit(1);
  return run?.workspaceId === workspaceId ? run : null;
}
