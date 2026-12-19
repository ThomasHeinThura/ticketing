import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { schema } from "../database";
import type { Transaction } from "../database/executor";
import { readWorkItemContentHash } from "./content";
import type { ImportLinkEntry } from "./links";

const LINK = schema.importRecordLinkTable;

export async function assertPersistedImportLinkReplay(
  tx: Transaction,
  run: {
    workspaceId: string;
    projectId: string | null;
    pluginId: string;
    sourceRef: string;
  },
  entry: ImportLinkEntry,
) {
  const [persisted] = await tx
    .select({ targetId: LINK.targetId })
    .from(LINK)
    .where(
      and(
        eq(LINK.workspaceId, run.workspaceId),
        eq(LINK.pluginId, run.pluginId),
        eq(LINK.sourceRef, run.sourceRef),
        eq(LINK.sourceType, entry.sourceType),
        eq(LINK.sourceId, entry.sourceId),
        eq(LINK.targetType, entry.targetType),
      ),
    )
    .limit(1);
  if (persisted?.targetId !== entry.targetId)
    throw new HTTPException(409, {
      message: "Import link retry result is unavailable",
    });
  const target = run.projectId
    ? await readWorkItemContentHash(tx, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        targetId: entry.targetId,
      })
    : null;
  if (!target)
    throw new HTTPException(404, { message: "Target work item not found" });
}
