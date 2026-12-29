import { and, eq, sql } from "drizzle-orm";
import type { Transaction } from "../../database/executor";
import {
  importMappingProfileTable,
  importRunTable,
} from "../../database/schema-imports";
import { lockImportRunWorkspaceShare } from "../repository";
import { MAPPING_PROFILE_NAME } from "./store";

export async function loadEngineMappingReplayRun(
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
    })
    .from(importRunTable)
    .where(eq(importRunTable.id, runId))
    .for("share")
    .limit(1);
  return run?.workspaceId === workspaceId ? run : null;
}

export async function loadEngineMappingReplayProfile(
  tx: Transaction,
  run: {
    workspaceId: string;
    pluginId: string;
    sourceRef: string;
  },
) {
  const [profile] = await tx
    .select({
      id: importMappingProfileTable.id,
      version: importMappingProfileTable.version,
      mappingVersion: importMappingProfileTable.mappingVersion,
      mappingJson: sql<string>`${importMappingProfileTable.mapping}::text`,
    })
    .from(importMappingProfileTable)
    .where(
      and(
        eq(importMappingProfileTable.workspaceId, run.workspaceId),
        eq(importMappingProfileTable.pluginId, run.pluginId),
        eq(importMappingProfileTable.sourceRef, run.sourceRef),
        eq(importMappingProfileTable.name, MAPPING_PROFILE_NAME),
      ),
    )
    .for("share")
    .limit(1);
  return profile ?? null;
}
