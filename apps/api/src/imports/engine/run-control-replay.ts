import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { IMPORT_PLUGIN_IDS } from "../../database/schema-imports";
import { lockInstanceAdminSerializationShared } from "../../instance/users/repository";
import { z } from "../../openapi";
import {
  importActor,
  requireImportInstanceAdmin,
  requireImportProjectCapability,
} from "../access";
import { lockImportRunWorkspaceShare } from "../repository";
import { loadEngineRunControlReplayRun } from "./run-control-replay.repository";
import { RUN_APPROVAL_THRESHOLD } from "./store";

export type ImportRunControlOperation = "pause" | "resume";

const count = z.number().int().nonnegative().safe();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveVersion = z.number().int().positive().safe();
const runControlReceiptSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    projectId: z.string().min(1),
    pluginId: z.enum(IMPORT_PLUGIN_IDS),
    sourceRef: z.string().min(1),
    sourceConnectionId: z.string().min(1),
    state: z.enum(["queued", "running", "paused", "completed", "failed"]),
    phase: z.enum([
      "created",
      "discovered",
      "dry_run_ready",
      "executing",
      "completed",
    ]),
    pausedReason: z
      .enum([
        "operator",
        "authority_lost",
        "project_reach_lost",
        "mapping_changed",
        "approval_invalid",
        "approved_count_exceeded",
        "source_error",
        "chunk_failed",
        "conflict",
      ])
      .nullable(),
    version: positiveVersion,
    mappingVersion: positiveVersion.nullable(),
    stats: z
      .object({
        created: count.optional(),
        updated: count.optional(),
        skipped: count.optional(),
        rejected: count.optional(),
        processed: count.optional(),
      })
      .strict(),
    cursor: z.object({ exhausted: z.boolean() }).strict().nullable(),
    job: z
      .object({
        kind: z.enum(["discover", "dry_run"]),
        status: z.enum(["running", "completed", "failed"]),
        startedAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        heartbeatAt: z.string().datetime().nullable(),
        pagesRead: count,
        recordsProcessed: count,
        totalRecords: count.nullable(),
        failure: z.string().min(1).nullable(),
      })
      .strict()
      .nullable(),
    dryRun: z
      .object({
        digest: sha256,
        mappingVersion: positiveVersion.nullable(),
        total: count,
        writes: count,
        at: z.string().datetime().nullable(),
      })
      .strict()
      .nullable(),
    approval: z
      .object({
        required: z.boolean(),
        approved: z.boolean(),
        digest: sha256.nullable(),
        totalCount: count.nullable(),
        mappingVersion: positiveVersion.nullable(),
        pendingActionId: z.string().min(1).nullable(),
      })
      .strict(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

type RunControlReceipt = z.infer<typeof runControlReceiptSchema>;

function unavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

function consistentControlReceipt(
  receipt: RunControlReceipt,
  operation: ImportRunControlOperation,
) {
  if (operation === "pause" && receipt.state !== "paused") return false;
  if (operation === "resume" && receipt.state !== "running") return false;
  const writes = receipt.dryRun?.writes ?? 0;
  if (
    receipt.approval.required !==
    (receipt.dryRun ? writes > RUN_APPROVAL_THRESHOLD : false)
  )
    return false;
  const approved =
    receipt.approval.digest !== null &&
    receipt.approval.digest === receipt.dryRun?.digest;
  return receipt.approval.approved === approved;
}

export async function revalidateImportRunControlReplay(
  c: Context,
  receipt: unknown,
  operation: ImportRunControlOperation,
) {
  const runId = z.string().min(1).safeParse(c.req.param("id"));
  if (!runId.success) unavailable();

  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockInstanceAdminSerializationShared(tx);
    await lockImportRunWorkspaceShare(tx, runId.data);
    await requireImportInstanceAdmin(
      tx,
      actor,
      `POST /api/imports/{id}/${operation}`,
    );
    const run = await loadEngineRunControlReplayRun(tx, runId.data);
    if (!run?.projectId || !run.sourceConnectionId)
      throw new HTTPException(404, { message: "Import run not found" });

    const body = runControlReceiptSchema.safeParse(receipt);
    if (
      !body.success ||
      body.data.id !== runId.data ||
      !consistentControlReceipt(body.data, operation)
    )
      unavailable();
    if (
      run.workspaceId !== body.data.workspaceId ||
      run.projectId !== body.data.projectId ||
      run.pluginId !== body.data.pluginId ||
      run.sourceRef !== body.data.sourceRef ||
      run.sourceConnectionId !== body.data.sourceConnectionId ||
      run.createdAt.toISOString() !== body.data.createdAt ||
      run.version < body.data.version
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
