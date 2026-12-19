import { and, eq } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import { importRunTable } from "../../database/schema-imports";

export async function loadEngineRunCreateReplayRun(
  tx: Transaction,
  runId: string,
  workspaceId: string,
) {
  const [run] = await tx
    .select({
      id: importRunTable.id,
      workspaceId: importRunTable.workspaceId,
      projectId: importRunTable.projectId,
      pluginId: importRunTable.pluginId,
      sourceRef: importRunTable.sourceRef,
      sourceConnectionId: importRunTable.sourceConnectionId,
      createdAt: importRunTable.createdAt,
    })
    .from(importRunTable)
    .where(
      and(
        eq(importRunTable.id, runId),
        eq(importRunTable.workspaceId, workspaceId),
      ),
    )
    .for("share")
    .limit(1);
  return run ?? null;
}
