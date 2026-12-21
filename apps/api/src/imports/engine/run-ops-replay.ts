import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { IMPORT_PLUGIN_IDS } from "../../database/schema-imports";
import { sameJson } from "../../middleware/replay-200";
import { z } from "../../openapi";
import { importActor } from "../access";
import { authorizedRun, type RouteKey } from "./run-ops";

export type ImportRunOperation = "discover" | "dry_run" | "execute";

const count = z.number().int().nonnegative().safe();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveVersion = z.number().int().positive().safe();
const jobSchema = z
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
  .strict();
const runSchema = z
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
    job: jobSchema.nullable(),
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
const acknowledgementSchema = z
  .object({
    status: z.enum(["accepted", "running", "started"]),
    runId: z.string().min(1).optional(),
    job: jobSchema.optional(),
    run: runSchema,
  })
  .strict();

// The exact shape `executeRun` emits when execution needs approval first
// (`apps/api/src/imports/engine/service.ts`): a pending status, the approval
// id and the run projection — and nothing else. Only `execute` can produce it;
// discover and dry-run never request approval.
const pendingApprovalSchema = z
  .object({
    status: z.literal("pending_approval"),
    pendingActionId: z.string().min(1),
    run: runSchema,
  })
  .strict();

type RunReceipt = z.infer<typeof runSchema>;
type AcknowledgementReceipt = z.infer<typeof acknowledgementSchema>;
type LiveRun = Awaited<ReturnType<typeof authorizedRun>>;

function unavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

function routeKey(operation: ImportRunOperation): RouteKey {
  if (operation === "discover") return "POST /api/imports/{id}/discover";
  if (operation === "dry_run") return "POST /api/imports/{id}/dry-run-all";
  return "POST /api/imports/{id}/execute";
}

function bindRunReceipt(receipt: RunReceipt, live: LiveRun) {
  if (
    receipt.id !== live.id ||
    receipt.workspaceId !== live.workspaceId ||
    receipt.projectId !== live.projectId ||
    receipt.pluginId !== live.pluginId ||
    receipt.sourceRef !== live.sourceRef ||
    receipt.sourceConnectionId !== live.sourceConnectionId ||
    receipt.createdAt !== live.createdAt.toISOString() ||
    receipt.version > live.version
  )
    unavailable();
}

function bindAcknowledgement(
  receipt: AcknowledgementReceipt,
  live: LiveRun,
  operation: ImportRunOperation,
) {
  if (receipt.runId !== undefined && receipt.runId !== live.id) unavailable();
  bindRunReceipt(receipt.run, live);
  if (operation === "execute") {
    if (
      receipt.status !== "started" ||
      receipt.job !== undefined ||
      receipt.run.state !== "running" ||
      receipt.run.phase !== "executing"
    )
      unavailable();
    return;
  }
  if (
    (receipt.status !== "accepted" && receipt.status !== "running") ||
    !receipt.job ||
    receipt.job.kind !== operation ||
    receipt.job.status !== "running" ||
    !sameJson(receipt.job, receipt.run.job)
  )
    unavailable();
}

/**
 * Read-only post-terminal check for parked 202 run operation receipts. The live run is always
 * resolved from the path first (so a deleted run keeps the ordinary 404), then the same
 * destination authority helper as the fresh discover/dry-run/execute services runs before any
 * parked metadata is shaped or served. Pending-action envelopes are left to the strict
 * terminal's existing redaction; run/job acknowledgments must still bind to that live run.
 */
export async function revalidateImportRunOperationReplay(
  c: Context,
  receipt: unknown,
  operation: ImportRunOperation,
) {
  const runId = z.string().min(1).safeParse(c.req.param("id"));
  if (!runId.success) unavailable();
  const live = await db.transaction(async (tx) =>
    authorizedRun(
      tx,
      importActor(c),
      runId.data,
      routeKey(operation),
      "work_item:create",
      "share",
    ),
  );

  if (
    receipt !== null &&
    typeof receipt === "object" &&
    !Array.isArray(receipt) &&
    typeof (receipt as { pendingActionId?: unknown }).pendingActionId ===
      "string"
  ) {
    // Only `execute` can produce a pending-approval receipt; a parked discover or
    // dry-run acknowledgment carrying one is malformed. The strict producer shape
    // is required, and the approval id must bind both ways: to the embedded run's
    // own approval projection and to the live run's outstanding approval pointer.
    if (operation !== "execute") unavailable();
    const parsed = pendingApprovalSchema.safeParse(receipt);
    if (!parsed.success) unavailable();
    bindRunReceipt(parsed.data.run, live);
    if (
      parsed.data.run.approval.pendingActionId !==
        parsed.data.pendingActionId ||
      live.approvalPendingActionId !== parsed.data.pendingActionId
    )
      unavailable();
    return;
  }

  const parsed = acknowledgementSchema.safeParse(receipt);
  if (!parsed.success) unavailable();
  bindAcknowledgement(parsed.data, live, operation);
}
