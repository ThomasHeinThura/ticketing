import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { IMPORT_PLUGIN_IDS } from "../../database/schema-imports";
import { z } from "../../openapi";
import {
  importActor,
  requireImportInstanceAdmin,
  requireImportProjectCapability,
} from "../access";
import { lockImportRunWorkspaceShare } from "../repository";
import { loadEngineRunCreateReplayRun } from "./run-replay.repository";

const createEngineRunReplayInputSchema = z
  .object({
    projectId: z.string().min(1),
    sourceRef: z.string().min(1),
  })
  .strict();
const createEngineRunReceiptSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    projectId: z.string().min(1),
    pluginId: z.enum(IMPORT_PLUGIN_IDS),
    sourceRef: z.string().min(1),
    sourceConnectionId: z.string().min(1),
    state: z.literal("queued"),
    phase: z.literal("created"),
    pausedReason: z.null(),
    version: z.literal(1),
    mappingVersion: z.null(),
    stats: z.object({}).strict(),
    cursor: z.null(),
    job: z.null(),
    dryRun: z.null(),
    approval: z
      .object({
        required: z.literal(false),
        approved: z.literal(false),
        digest: z.null(),
        totalCount: z.null(),
        mappingVersion: z.null(),
        pendingActionId: z.null(),
      })
      .strict(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

function unavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

export async function revalidateCreateEngineRunReplay(
  c: Context,
  connectionId: string,
  receipt: unknown,
) {
  const input = createEngineRunReplayInputSchema.safeParse(await c.req.json());
  const body = createEngineRunReceiptSchema.safeParse(receipt);
  const sourceId = z.string().min(1).safeParse(connectionId);
  if (!input.success || !body.success || !sourceId.success) unavailable();
  if (
    body.data.sourceConnectionId !== sourceId.data ||
    body.data.projectId !== input.data.projectId ||
    body.data.sourceRef !== input.data.sourceRef
  )
    unavailable();

  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockImportRunWorkspaceShare(tx, body.data.id);
    await requireImportInstanceAdmin(
      tx,
      actor,
      "POST /api/import-sources/{id}/runs",
    );
    const run = await loadEngineRunCreateReplayRun(
      tx,
      body.data.id,
      body.data.workspaceId,
    );
    if (!run) unavailable();
    if (!run.projectId || !run.sourceConnectionId) unavailable();
    if (
      run.workspaceId !== body.data.workspaceId ||
      run.projectId !== body.data.projectId ||
      run.pluginId !== body.data.pluginId ||
      run.sourceRef !== body.data.sourceRef ||
      run.sourceConnectionId !== body.data.sourceConnectionId ||
      run.createdAt.toISOString() !== body.data.createdAt
    )
      unavailable();
    await requireImportProjectCapability(
      tx,
      actor,
      run.workspaceId,
      run.projectId,
      "work_item:create",
    );
  });
}
