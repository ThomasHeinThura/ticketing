import { and, eq, sql } from "drizzle-orm";
import { schema } from "../database";
import type { Transaction } from "../database/executor";
import { lockImportRunWorkspaceShare } from "./repository";

export async function loadRecordsReplayScope(
  tx: Transaction,
  runId: string,
  chunkId: string,
) {
  const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
  const [run] = await tx
    .select({
      id: schema.importRunTable.id,
      workspaceId: schema.importRunTable.workspaceId,
      projectId: schema.importRunTable.projectId,
      sourceConnectionId: schema.importRunTable.sourceConnectionId,
      pluginId: schema.importRunTable.pluginId,
      sourceRef: schema.importRunTable.sourceRef,
      version: schema.importRunTable.version,
      profileId: schema.importRunTable.profileId,
      statsJson: sql<string>`${schema.importRunTable.stats}::text`,
    })
    .from(schema.importRunTable)
    .where(eq(schema.importRunTable.id, runId))
    .for("share")
    .limit(1);
  if (!run || run.workspaceId !== workspaceId)
    return { run: null, chunk: null };
  const [chunk] = await tx
    .select({
      id: schema.importChunkTable.id,
      chunkId: schema.importChunkTable.chunkId,
      state: schema.importChunkTable.state,
      recordCount: schema.importChunkTable.recordCount,
      inputDigest: schema.importChunkTable.inputDigest,
      expectedRunVersion: schema.importChunkTable.expectedRunVersion,
      reportJson: sql<string>`${schema.importChunkTable.report}::text`,
    })
    .from(schema.importChunkTable)
    .where(
      and(
        eq(schema.importChunkTable.importRunId, run.id),
        eq(schema.importChunkTable.chunkId, chunkId),
      ),
    )
    .for("share")
    .limit(1);
  return { run, chunk: chunk ?? null };
}

export async function findRecordsReplayLink(
  tx: Transaction,
  scope: {
    workspaceId: string;
    pluginId: string;
    sourceRef: string;
    sourceType: string;
    sourceId: string;
  },
) {
  const [link] = await tx
    .select({ targetId: schema.importRecordLinkTable.targetId })
    .from(schema.importRecordLinkTable)
    .where(
      and(
        eq(schema.importRecordLinkTable.workspaceId, scope.workspaceId),
        eq(schema.importRecordLinkTable.pluginId, scope.pluginId),
        eq(schema.importRecordLinkTable.sourceRef, scope.sourceRef),
        eq(schema.importRecordLinkTable.sourceType, scope.sourceType),
        eq(schema.importRecordLinkTable.sourceId, scope.sourceId),
        eq(schema.importRecordLinkTable.targetType, "work_item"),
      ),
    )
    .for("share")
    .limit(1);
  return link ?? null;
}
