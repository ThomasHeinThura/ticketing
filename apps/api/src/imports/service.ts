import { createId } from "@paralleldrive/cuid2";
import { can } from "@taskdesk/permissions";
import { and, asc, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { clientIpForContext } from "../api-key/enforce";
import {
  type AppendAuditLogInput,
  appendAuditLog,
} from "../audit/audit-writer";
import db, { schema } from "../database";
import type { Executor, Transaction } from "../database/executor";
import { isRetryableTransactionError } from "../database/retryable-error";
import {
  type ImportPluginId,
  importLossTable,
} from "../database/schema-imports";
import { enqueueOutboxEvent, eventScope } from "../events/outbox";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { recordAuditWriteFailure } from "../instance/observability/runtime";
import { lockInstanceAdminSerialization } from "../instance/users/repository";
import { lockWorkspaceLabelNames } from "../label/repository";
import { idempotentWriteReservation } from "../middleware/idempotency";
import { completeIdempotentWrite } from "../middleware/idempotency.repository";
import { z } from "../openapi";
import { lockPendingActionLifecycle } from "../pending-action/lifecycle-invalidation";
import { JobExecutionReservationLostError } from "../scheduler/leader-lock";
import { isUniqueViolation } from "../utils/is-unique-violation";
import {
  type CreatedWorkItemTransactionResult,
  createWorkItemInTransaction,
  publishCreatedWorkItem,
} from "../work-item/controllers/create-work-item";
import type { DeferredAudits } from "../work-item/create-initial-fields";
import {
  lockCreationScope,
  prepareWorkItemCreation,
  withCreationTransaction,
} from "../work-item/create-preparation";
import { WORK_ITEM_HIERARCHY_LOCK_NAMESPACE } from "../work-item/hierarchy-lock";
import {
  workItemDatePairIsInvalid,
  workItemDatePairValidationMessage,
} from "../work-item/schema";
import {
  type ImportActor,
  importActor,
  importOrigin,
  requireImportInstanceAdmin,
  requireImportProjectCapability,
  requireImportWorkspaceRead,
} from "./access";
import {
  normalizeImportItemAgainstCurrent,
  readWorkItemContentHash,
  sha256Canonical,
} from "./content";
import { loadImportCreateReplayRun } from "./create-replay.repository";
import { engineAttachmentAuth } from "./engine/attachment-auth";
import {
  completeRecordsImportRun,
  countCommittedImportChunks,
  countPendingAttachmentLedgers,
  findDeferredImportProvenance,
  findUnresolvedFinishChunk,
  importRunLossTotals,
  listImportCollisionSourceLinks,
  listNormalizedTitleTargetRows,
  lockImportRunById,
  shareImportRunById,
} from "./finish.repository";
import {
  publishImportedWorkItemUpdate,
  updateImportedWorkItemInTransaction,
} from "./reconcile";
import {
  findRecordsReplayLink,
  loadRecordsReplayScope,
} from "./records-replay.repository";
import {
  lockImportRunWorkspaceShare,
  lockImportWorkspaceShare,
} from "./repository";
import {
  createImportRunBody,
  executeImportBody,
  finishImportRunBody,
  type ImportRecord,
  type ImportRunRequest,
  importItemDatePairIsInvalid,
  importRecordsSchema,
  normalizeImportTitleForCollision,
} from "./schema";
import {
  createImportWriterContext,
  findStaffPersonByEmail,
  type ImportAttachmentAuth,
  type ImportAttachmentJob,
  type ImportLoss,
  importAttachmentJobKey,
  importLossInsertBatches,
  isImportLossCode,
  listPendingImportAttachmentJobs,
  MAX_ATTACHMENT_ATTEMPTS,
  MAX_REPORTED_LOSSES,
  pendingAttachmentKeysByChunk,
  processImportAttachmentJobs,
  resolveCreatedActivityImport,
  resolveDeferredImportLinks,
  resolveImportedAssigneeId,
  settleChunkAttachments,
  tallyLosses,
  writeImportedRecordExtras,
} from "./writer";
import { lockProjectHierarchy } from "./writer/relations.repository";

const RUN = schema.importRunTable;
const CHUNK = schema.importChunkTable;
const PROFILE = schema.importMappingProfileTable;
const LINK = schema.importRecordLinkTable;
const MAX_PREVIEW_AGE_MS = 30 * 60 * 1000;
type RecordsReplayRun = Omit<
  Pick<
    typeof RUN.$inferSelect,
    | "id"
    | "workspaceId"
    | "projectId"
    | "sourceConnectionId"
    | "pluginId"
    | "sourceRef"
    | "version"
    | "profileId"
  >,
  "stats"
> & { stats: Record<string, number> };
type RecordsReplayChunk = Omit<
  Pick<
    typeof CHUNK.$inferSelect,
    | "id"
    | "chunkId"
    | "state"
    | "recordCount"
    | "inputDigest"
    | "expectedRunVersion"
  >,
  "report"
> & { report: Record<string, unknown> };

function parseReplayJsonObject(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  }
  const object = z.record(z.string(), z.unknown()).safeParse(parsed);
  if (!object.success)
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  return object.data;
}

function parseReplayStats(value: string): Record<string, number> {
  const parsed = z
    .record(z.string(), z.number().finite())
    .safeParse(parseReplayJsonObject(value));
  if (!parsed.success)
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  return parsed.data;
}

export type ImportApprovalRequest = (
  tx: Transaction,
  input: {
    runId: string;
    chunkId: string;
    expectedRunVersion: number;
    operation: "records" | "links";
    routeKey: string;
    digest: string;
    recordCount: number;
    requesterPersonId: string;
    credentialType: "session" | "api_key";
    credentialId: string | null;
    origin: "web" | "api" | "mcp";
    actorId: string;
    actorType: "person" | "api_key";
    ip: string | null;
    userAgent: string | null;
  },
) => Promise<{
  pendingActionId: string;
  expiresAt: Date;
  auditFailure?: boolean;
}>;

export type ImportAccessContext = { context: Context; actor: ImportActor };

export async function appendImportAudit(
  tx: Transaction,
  input: AppendAuditLogInput,
  options: { propagateRetryable?: boolean } = {},
): Promise<boolean> {
  try {
    await tx.transaction(async (auditTx) => appendAuditLog(auditTx, input));
    return false;
  } catch (error) {
    if (options.propagateRetryable && isRetryableTransactionError(error))
      throw error;
    return true;
  }
}

export async function reportImportAuditWriteFailure(
  failed: boolean,
  alertKey?: string,
) {
  if (!failed) return;
  recordAuditWriteFailure("mutation");
  if (alertKey)
    await notifyCurrentInstanceAdminsOfAuditFailure(
      "mutation",
      new Date(),
      alertKey,
    );
  else await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
}

export function canonicalRecords(records: ImportRecord[]) {
  return records.map((record) => ({
    ...record,
    item: {
      ...record.item,
      startDate: record.item.startDate?.toISOString() ?? null,
      dueDate: record.item.dueDate?.toISOString() ?? null,
    },
  }));
}

type DigestRun = {
  id: string;
  workspaceId: string;
  projectId: string | null;
  pluginId: string;
  sourceRef: string;
  profileId: string | null;
  stats: Record<string, number>;
};

/**
 * The one chunk digest formula: run identity, the run's own `pluginId`, profile binding, chunk id and
 * the canonical record list. `dryRunImport`, `stageImportChunk` (engine) and `commitImportChunk` all
 * call this, so a preview and its commit can never disagree. For MCP runs `pluginId` is always
 * `import.mcp`, so every digest produced before the engine existed is unchanged.
 */
export function importChunkDigest(
  run: DigestRun,
  chunkId: string,
  records: ImportRecord[],
): string {
  return sha256Canonical({
    runId: run.id,
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    pluginId: run.pluginId,
    sourceRef: run.sourceRef,
    profileId: run.profileId,
    profileVersion: run.profileId ? run.stats.profileVersion : null,
    mappingVersion: run.profileId ? run.stats.mappingVersion : null,
    chunkId,
    records: canonicalRecords(records),
  });
}

function fixedRejectCode(error: unknown): string {
  if (error instanceof HTTPException) {
    if (error.status === 404) return "target_not_available";
    if (error.status === 403) return "target_permission_denied";
  }
  return "invalid_target_record";
}

async function assertProfile(tx: Transaction, request: ImportRunRequest) {
  if (!request.profileId) return { id: null, version: 0, mappingVersion: 0 };
  const [profile] = await tx
    .select()
    .from(PROFILE)
    .where(
      and(
        eq(PROFILE.id, request.profileId),
        eq(PROFILE.workspaceId, request.workspaceId),
        eq(PROFILE.pluginId, request.pluginId),
        eq(PROFILE.sourceRef, request.sourceRef),
      ),
    )
    .for("share")
    .limit(1);
  if (!profile)
    throw new HTTPException(404, { message: "Mapping profile not found" });
  const mapping = profile.mapping;
  if (
    profile.mappingVersion !== 1 ||
    !mapping ||
    typeof mapping !== "object" ||
    Array.isArray(mapping) ||
    Object.keys(mapping).length !== 2 ||
    mapping.version !== 1 ||
    mapping.mode !== "canonical"
  )
    throw new HTTPException(400, { message: "Unsupported mapping profile" });
  return {
    id: profile.id,
    version: profile.version,
    mappingVersion: profile.mappingVersion,
  };
}

async function profileVersionStillMatches(
  tx: Transaction,
  run: Pick<
    typeof RUN.$inferSelect,
    "profileId" | "workspaceId" | "pluginId" | "sourceRef" | "stats"
  >,
) {
  if (!run.profileId) return run.profileId === null;
  const [profile] = await tx
    .select({
      version: PROFILE.version,
      mappingVersion: PROFILE.mappingVersion,
      mapping: PROFILE.mapping,
    })
    .from(PROFILE)
    .where(
      and(
        eq(PROFILE.id, run.profileId),
        eq(PROFILE.workspaceId, run.workspaceId),
        eq(PROFILE.pluginId, run.pluginId),
        eq(PROFILE.sourceRef, run.sourceRef),
      ),
    )
    .for("share")
    .limit(1);
  return (
    !!profile &&
    profile.version === (run.stats.profileVersion ?? -1) &&
    profile.mappingVersion === 1 &&
    profile.mapping?.version === 1 &&
    profile.mapping?.mode === "canonical"
  );
}

export async function createImportRun(c: Context, request: ImportRunRequest) {
  const actor = importActor(c);
  const outcome = await db.transaction(async (tx) => {
    await lockInstanceAdminSerialization(tx);
    await lockImportWorkspaceShare(tx, request.workspaceId);
    await requireImportInstanceAdmin(tx, actor, "POST /api/imports");
    await requireImportProjectCapability(
      tx,
      actor,
      request.workspaceId,
      request.projectId,
      "work_item:create",
    );
    const origin = await importOrigin(tx, actor);
    const profile = await assertProfile(tx, request);
    const [person] = await tx
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(
        and(
          eq(schema.personTable.userId, actor.userId),
          eq(schema.personTable.active, true),
          eq(schema.personTable.side, "staff"),
        ),
      )
      .limit(1);
    if (!person) throw new HTTPException(403, { message: "Forbidden" });
    const [inserted] = await tx
      .insert(RUN)
      .values({
        workspaceId: request.workspaceId,
        projectId: request.projectId,
        pluginId: request.pluginId,
        sourceRef: request.sourceRef,
        profileId: profile.id,
        startedBy: person.id,
        startedByApiKeyId: actor.apiKeyId,
        state: "running",
        stats: {
          profileVersion: profile.version,
          mappingVersion: profile.mappingVersion,
        },
        log: [],
      })
      .returning();
    if (!inserted)
      throw new HTTPException(500, {
        message: "Import run could not be created",
      });
    const auditFailure = await appendImportAudit(tx, {
      actorId: actor.userId,
      actorType: actor.actorType,
      apiKeyId: actor.apiKeyId,
      workspaceId: request.workspaceId,
      projectId: request.projectId,
      action: "import.run",
      entityType: "import_run",
      entityId: inserted.id,
      before: null,
      after: {
        operation: "created",
        runId: inserted.id,
        pluginId: "import.mcp",
        ...(origin ? { origin } : {}),
      },
    });
    return { run: inserted, auditFailure };
  });
  await reportImportAuditWriteFailure(outcome.auditFailure);
  return safeRun(outcome.run);
}

const createImportRunReceiptSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    projectId: z.string().min(1),
    pluginId: z.literal("import.mcp"),
    sourceRef: z.string().min(1),
    profileId: z.string().min(1).nullable(),
    state: z.literal("running"),
    stats: z.object({}).strict(),
    log: z.array(z.never()).length(0),
    version: z.literal(1),
    nextCursor: z.null(),
    lastCommittedChunk: z.literal(-1),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

function importCreateReplayUnavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

export async function revalidateCreateImportRunReplay(
  c: Context,
  receipt: unknown,
) {
  const input = createImportRunBody.safeParse(await c.req.json());
  const body = createImportRunReceiptSchema.safeParse(receipt);
  if (!input.success || !body.success) importCreateReplayUnavailable();
  if (
    body.data.workspaceId !== input.data.workspaceId ||
    body.data.projectId !== input.data.projectId ||
    body.data.pluginId !== input.data.pluginId ||
    body.data.sourceRef !== input.data.sourceRef ||
    body.data.profileId !== (input.data.profileId ?? null)
  )
    importCreateReplayUnavailable();

  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockImportRunWorkspaceShare(tx, body.data.id);
    await requireImportInstanceAdmin(tx, actor, "POST /api/imports");
    const run = await loadImportCreateReplayRun(tx, body.data.id);
    if (!run) importCreateReplayUnavailable();
    const projectId = run.projectId;
    if (projectId === null) importCreateReplayUnavailable();
    if (
      run.workspaceId !== body.data.workspaceId ||
      projectId !== body.data.projectId ||
      run.pluginId !== body.data.pluginId ||
      run.sourceRef !== body.data.sourceRef ||
      run.profileId !== body.data.profileId ||
      run.sourceConnectionId !== null ||
      run.createdAt.toISOString() !== body.data.createdAt
    )
      importCreateReplayUnavailable();
    await requireImportProjectCapability(
      tx,
      actor,
      run.workspaceId,
      projectId,
      "work_item:create",
    );
  });
}

type RunReceiptRow = Pick<
  typeof RUN.$inferSelect,
  | "id"
  | "workspaceId"
  | "projectId"
  | "pluginId"
  | "sourceRef"
  | "profileId"
  | "state"
  | "stats"
  | "log"
  | "version"
  | "nextCursor"
  | "lastCommittedChunk"
  | "createdAt"
  | "updatedAt"
>;

function safeRun(run: RunReceiptRow) {
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    pluginId: run.pluginId as ImportPluginId,
    sourceRef: run.sourceRef,
    profileId: run.profileId,
    state: run.state,
    stats: safeCounts(run.stats),
    log: safeLog(run.log),
    version: run.version,
    nextCursor: run.nextCursor,
    lastCommittedChunk: run.lastCommittedChunk,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

function safeCounts(value: Record<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of [
    "created",
    "updated",
    "skipped",
    "rejected",
    "processed",
  ]) {
    const count = value[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
      result[key] = count;
  }
  return result;
}

/** Fixed-code losses of a chunk (IM-4), allowlisted so an unknown code can never leak free text. */
function safeLossReport(report: Record<string, unknown>) {
  const stored = Array.isArray(report.losses)
    ? (report.losses as Array<Record<string, unknown>>)
    : [];
  const losses = stored
    .filter(
      (loss) =>
        isImportLossCode(loss.code) &&
        typeof loss.sourceType === "string" &&
        typeof loss.sourceId === "string",
    )
    .slice(0, MAX_REPORTED_LOSSES)
    .map((loss) => ({
      code: loss.code as string,
      entity: typeof loss.entity === "string" ? loss.entity : "work_item",
      sourceType: loss.sourceType as string,
      sourceId: loss.sourceId as string,
      ...(typeof loss.entitySourceId === "string"
        ? { entitySourceId: loss.entitySourceId }
        : {}),
      ...(typeof loss.sourceUrl === "string"
        ? { sourceUrl: loss.sourceUrl }
        : {}),
    }));
  const lossCounts: Record<string, number> = {};
  if (
    typeof report.lossCounts === "object" &&
    report.lossCounts !== null &&
    !Array.isArray(report.lossCounts)
  )
    for (const [code, count] of Object.entries(report.lossCounts))
      if (
        isImportLossCode(code) &&
        typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0
      )
        lossCounts[code] = count;
  return losses.length || Object.keys(lossCounts).length
    ? { losses, lossCounts }
    : {};
}

function safeLog(value: { code: string; at: string; chunkId?: string }[]) {
  const allowed = new Set([
    "chunk_previewed",
    "chunk_committed",
    "chunk_rejected",
    "approval_requested",
    "run_finished",
    "target_project_purged",
  ]);
  return value
    .filter((entry) => allowed.has(entry.code))
    .slice(-100)
    .map((entry) => ({
      code: entry.code,
      at: entry.at,
      ...(entry.chunkId ? { chunkId: entry.chunkId } : {}),
    }));
}

export async function listImportRuns(
  c: Context,
  input: {
    workspaceId: string;
    projectId?: string;
    state?: string;
    cursor?: string;
    limit: number;
  },
) {
  const actor = importActor(c);
  return db.transaction(async (tx) => {
    if (input.projectId) {
      await requireImportProjectCapability(
        tx,
        actor,
        input.workspaceId,
        input.projectId,
        "work_item:read",
      );
    } else {
      await requireImportWorkspaceRead(tx, actor, input.workspaceId);
    }
    const filters = [eq(RUN.workspaceId, input.workspaceId)];
    if (input.projectId) filters.push(eq(RUN.projectId, input.projectId));
    if (input.state)
      filters.push(eq(RUN.state, input.state as typeof RUN.$inferSelect.state));
    if (input.cursor) {
      const [cursor] = await tx
        .select({ id: RUN.id, createdAt: RUN.createdAt })
        .from(RUN)
        .where(
          and(eq(RUN.id, input.cursor), eq(RUN.workspaceId, input.workspaceId)),
        )
        .limit(1);
      if (!cursor) throw new HTTPException(400, { message: "Invalid cursor" });
      const afterCursor = or(
        lt(RUN.createdAt, cursor.createdAt),
        and(eq(RUN.createdAt, cursor.createdAt), lt(RUN.id, cursor.id)),
      );
      if (afterCursor) filters.push(afterCursor);
    }
    const rows = await tx
      .select()
      .from(RUN)
      .where(and(...filters))
      .orderBy(desc(RUN.createdAt), desc(RUN.id))
      .limit(input.limit + 1);
    const selected = rows.slice(0, input.limit);
    const visible = input.projectId
      ? selected
      : await Promise.all(
          selected.map(async (run) => {
            if (!run.projectId) return run;
            try {
              await requireImportProjectCapability(
                tx,
                actor,
                run.workspaceId,
                run.projectId,
                "work_item:read",
              );
              return run;
            } catch {
              return null;
            }
          }),
        );
    return {
      runs: visible.filter((run) => run !== null).map(safeRun),
      nextCursor:
        rows.length > input.limit ? (selected.at(-1)?.id ?? null) : null,
    };
  });
}

export async function getImportReport(c: Context, runId: string) {
  const actor = importActor(c);
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(RUN).where(eq(RUN.id, runId)).limit(1);
    if (!run) throw new HTTPException(404, { message: "Import run not found" });
    if (run.projectId) {
      await requireImportProjectCapability(
        tx,
        actor,
        run.workspaceId,
        run.projectId,
        "work_item:read",
      );
    } else {
      await requireImportWorkspaceRead(tx, actor, run.workspaceId);
    }
    const chunks = await tx
      .select({
        sequence: CHUNK.sequence,
        chunkId: CHUNK.chunkId,
        state: CHUNK.state,
        recordCount: CHUNK.recordCount,
        report: CHUNK.report,
        createdAt: CHUNK.createdAt,
        committedAt: CHUNK.committedAt,
      })
      .from(CHUNK)
      .where(eq(CHUNK.importRunId, run.id))
      .orderBy(asc(CHUNK.sequence));
    return {
      runId: run.id,
      counts: safeCounts(run.stats),
      log: safeLog(run.log),
      chunks: chunks.map((chunk) => {
        const rows = Array.isArray(chunk.report.rows)
          ? (chunk.report.rows as Array<{ outcome?: string; code?: string }>)
          : [];
        const rejectionCodes = safeRejectionCodes(
          chunk.report.rejectionCodes,
          rows,
        );
        return {
          sequence: chunk.sequence,
          chunkId: chunk.chunkId,
          state: chunk.state,
          recordCount: chunk.recordCount,
          counts: isSafeCountsObject(chunk.report.counts)
            ? safeCounts(chunk.report.counts)
            : countOutcomes(
                rows.map((row) => ({ outcome: row.outcome ?? "reject" })),
              ),
          rejectionCodes,
          ...safeLossReport(chunk.report),
          ...(Array.isArray(chunk.report.pendingAttachments) &&
          chunk.report.pendingAttachments.length
            ? { pendingAttachments: chunk.report.pendingAttachments.length }
            : {}),
          ...(isSafeCountsObject(chunk.report.plan)
            ? { plan: chunk.report.plan }
            : {}),
          createdAt: chunk.createdAt.toISOString(),
          committedAt: chunk.committedAt?.toISOString() ?? null,
        };
      }),
    };
  });
}

export async function getImportRun(c: Context, runId: string) {
  const actor = importActor(c);
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(RUN).where(eq(RUN.id, runId)).limit(1);
    if (!run) throw new HTTPException(404, { message: "Import run not found" });
    if (run.projectId) {
      await requireImportProjectCapability(
        tx,
        actor,
        run.workspaceId,
        run.projectId,
        "work_item:read",
      );
    } else {
      await requireImportWorkspaceRead(tx, actor, run.workspaceId);
    }
    if (run.pluginId !== "import.mcp" || run.state !== "running")
      return safeRun(run);
    const [liveChunk, pendingAttachments, committedChunks] = await Promise.all([
      findUnresolvedFinishChunk(tx, run.id),
      countPendingAttachmentLedgers(tx, run.id),
      countCommittedImportChunks(tx, run.id),
    ]);
    return {
      ...safeRun(run),
      finishEligible:
        !liveChunk &&
        pendingAttachments === 0 &&
        committedChunks > 0 &&
        committedChunks === run.lastCommittedChunk + 1 &&
        (await profileVersionStillMatches(tx, run)),
    };
  });
}

/**
 * The retained chunk routes (`/dry-run`, `/records`, `/links`) belong to MCP runs. A run created for
 * an engine source (`source_connection_id` set) is staged and committed only by the runner, which
 * binds every chunk to the approved whole-run dry run; letting a caller stage or commit a chunk on it
 * would bypass that approval.
 */
export function assertRetainedChunkRun(run: {
  sourceConnectionId: string | null;
}) {
  if (run.sourceConnectionId)
    throw new HTTPException(409, {
      message: "Import run is managed by the import engine",
    });
}

export type ClassifiedRow = {
  sourceType: string;
  sourceId: string;
  outcome: "create" | "update" | "skip" | "reject";
  code?: string;
};

type ClassifyRun = Pick<
  typeof RUN.$inferSelect,
  "id" | "workspaceId" | "pluginId" | "sourceRef"
> & { projectId: string };

/** Per-record decision (create / update / skip / reject) against live target configuration. */
export async function classifyImportRecords(
  tx: Transaction,
  run: ClassifyRun,
  actor: ImportActor,
  records: ImportRecord[],
): Promise<ClassifiedRow[]> {
  if (records.some((record) => record.item.labelIds !== undefined))
    await lockWorkspaceLabelNames(tx, run.workspaceId, []);
  const rows: ClassifiedRow[] = [];
  for (const record of records) {
    const base = { sourceType: record.sourceType, sourceId: record.sourceId };
    if (importItemDatePairIsInvalid(record.item)) {
      rows.push({ ...base, outcome: "reject", code: "invalid_date_pair" });
      continue;
    }
    try {
      await prepareWorkItemCreation(tx, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        typeId: record.item.typeId,
        priority: record.item.priority,
        startDate: record.item.startDate,
        dueDate: record.item.dueDate,
        labelIds: record.item.labelIds,
        assigneeId: record.item.assigneeId,
        authorization: {
          userId: actor.userId,
          ...(actor.apiKey ? { apiKey: actor.apiKey } : {}),
          impersonatedBy: actor.impersonatedBy,
        },
      });
    } catch (error) {
      rows.push({ ...base, outcome: "reject", code: fixedRejectCode(error) });
      continue;
    }
    const [link] = await tx
      .select()
      .from(LINK)
      .where(
        and(
          eq(LINK.workspaceId, run.workspaceId),
          eq(LINK.pluginId, run.pluginId),
          eq(LINK.sourceRef, run.sourceRef),
          eq(LINK.sourceType, record.sourceType),
          eq(LINK.sourceId, record.sourceId),
          eq(LINK.targetType, "work_item"),
        ),
      )
      .for("share")
      .limit(1);
    if (!link) {
      rows.push({ ...base, outcome: "create" });
      continue;
    }
    const current = await readWorkItemContentHash(tx, {
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      targetId: link.targetId,
    });
    if (!current) {
      rows.push({
        ...base,
        outcome: "reject",
        code: "linked_target_unavailable",
      });
      continue;
    }
    const mergedStartDate =
      record.item.startDate !== undefined
        ? record.item.startDate
        : current.row.startDate;
    const mergedDueDate =
      record.item.dueDate !== undefined
        ? record.item.dueDate
        : current.row.dueDate;
    if (
      (record.item.startDate !== undefined ||
        record.item.dueDate !== undefined) &&
      workItemDatePairIsInvalid(mergedStartDate, mergedDueDate)
    ) {
      rows.push({ ...base, outcome: "reject", code: "invalid_date_pair" });
      continue;
    }
    if (
      record.item.assigneeId !== undefined &&
      record.item.assigneeId !== current.row.assigneeId
    ) {
      rows.push({
        ...base,
        outcome: "reject",
        code: "assignment_update_requires_manual_action",
      });
      continue;
    }
    const candidate = sha256Canonical(
      normalizeImportItemAgainstCurrent(record.item, current),
    );
    rows.push({
      ...base,
      outcome: current.hash === candidate ? "skip" : "update",
    });
  }
  return rows;
}

type ImportTitleCollisionWarning = {
  code: "title_collision";
  severity: "info";
  normalizedTitle: string;
  sourceRefs: Array<{ sourceType: string; sourceId: string }>;
  importedRecordCount: number;
  existingTargetCount: number;
};

/**
 * Informational preview warning only. Titles are not identity in TaskDesk: recurring source groups
 * legitimately repeat a title under distinct source ids, so collision detection never changes the
 * row outcome and never blocks a write.
 */
async function detectImportTitleCollisions(
  tx: Transaction,
  run: ClassifyRun,
  records: ImportRecord[],
): Promise<ImportTitleCollisionWarning[]> {
  const byNormalized = new Map<string, ImportRecord[]>();
  for (const record of records) {
    const normalized = normalizeImportTitleForCollision(record.item.title);
    if (!normalized) continue;
    byNormalized.set(normalized, [
      ...(byNormalized.get(normalized) ?? []),
      record,
    ]);
  }
  if (!byNormalized.size) return [];

  const sourceIds = [...new Set(records.map((record) => record.sourceId))];
  const linkRows = await listImportCollisionSourceLinks(tx, {
    workspaceId: run.workspaceId,
    pluginId: run.pluginId,
    sourceRef: run.sourceRef,
    sourceIds,
  });
  const ownTarget = new Map(
    linkRows.map((row) => [
      JSON.stringify([row.sourceType, row.sourceId]),
      row.targetId,
    ]),
  );

  const normalizedKeys = [...byNormalized.keys()];
  const existingRows = await listNormalizedTitleTargetRows(
    tx,
    run.projectId,
    normalizedKeys,
  );

  const warnings: ImportTitleCollisionWarning[] = [];
  for (const [normalized, group] of byNormalized) {
    const sourceRefs = group.map((record) => ({
      sourceType: record.sourceType,
      sourceId: record.sourceId,
    }));
    const ownTargetIds = new Set(
      group.map((record) =>
        ownTarget.get(JSON.stringify([record.sourceType, record.sourceId])),
      ),
    );
    const existingTargetCount = existingRows.filter(
      (row) =>
        normalizeImportTitleForCollision(row.title) === normalized &&
        !ownTargetIds.has(row.id),
    ).length;
    if (group.length > 1 || existingTargetCount > 0)
      warnings.push({
        code: "title_collision",
        severity: "info",
        normalizedTitle: normalized.slice(0, 200),
        sourceRefs,
        importedRecordCount: group.length,
        existingTargetCount,
      });
  }
  return warnings;
}

/**
 * Stages one chunk inside the caller's transaction: the `previewed` chunk row (digest, canonical
 * payload, row outcomes, v2 plan) and the run's bound dry-run digest and expiry. `run` must be the row
 * just locked FOR UPDATE by the caller. Used by `dryRunImport` (MCP) and by the engine runner, which
 * stages and commits in one transaction so a crash leaves no orphan preview. Does not authorise: the
 * caller has already checked the actor's authority.
 */
export async function stageImportChunk(
  tx: Transaction,
  input: {
    actor: ImportActor;
    run: typeof RUN.$inferSelect & { projectId: string };
    chunkId: string;
    records: ImportRecord[];
    /** Row outcomes already classified by the caller (same order as `records`). */
    rows?: ClassifiedRow[];
    sourceCursor?: string | null;
  },
) {
  const { run } = input;
  const rows =
    input.rows ??
    (await classifyImportRecords(tx, run, input.actor, input.records));
  const normalized = canonicalRecords(input.records);
  const digest = importChunkDigest(run, input.chunkId, input.records);
  const plan = await planImportRecords(tx, run, input.records, rows);
  const warnings = await detectImportTitleCollisions(tx, run, input.records);
  const report = {
    runId: run.id,
    chunkId: input.chunkId,
    operation: "records" as const,
    previewDigest: digest,
    counts: countOutcomes(rows),
    rejectionCodes: safeRejectionCodes(null, rows),
    plan,
    rows,
    ...(warnings.length ? { warnings } : {}),
  };
  const sequence =
    (
      await tx
        .select({ max: sql<number>`coalesce(max(${CHUNK.sequence}), -1)` })
        .from(CHUNK)
        .where(eq(CHUNK.importRunId, run.id))
    )[0]?.max ?? -1;
  const expiresAt = new Date(Date.now() + MAX_PREVIEW_AGE_MS);
  const [chunk] = await tx
    .insert(CHUNK)
    .values({
      importRunId: run.id,
      chunkId: input.chunkId,
      sequence: sequence + 1,
      state: "previewed",
      expectedRunVersion: run.version + 1,
      inputDigest: digest,
      inputPayload: { operation: "records", records: normalized },
      report,
      recordCount: input.records.length,
      sourceCursor: input.sourceCursor ?? null,
      expiresAt,
    })
    .returning({ id: CHUNK.id });
  await tx
    .update(RUN)
    .set({
      version: run.version + 1,
      dryRunDigest: digest,
      dryRunExpiresAt: expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(RUN.id, run.id));
  return {
    digest,
    chunkRowId: chunk?.id ?? null,
    expectedVersion: run.version + 1,
    expiresAt,
    report,
  };
}

export async function dryRunImport(
  c: Context,
  runId: string,
  input: { chunkId: string; expectedVersion: number; records: ImportRecord[] },
) {
  const actor = importActor(c);
  const outcome = await withCreationTransaction(
    async (tx) => {
      await lockInstanceAdminSerialization(tx);
      const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
      await requireImportInstanceAdmin(
        tx,
        actor,
        "POST /api/imports/{id}/dry-run",
      );
      const origin = await importOrigin(tx, actor);
      const [run] = await tx
        .select()
        .from(RUN)
        .where(eq(RUN.id, runId))
        .for("update")
        .limit(1);
      if (!run?.projectId || run.workspaceId !== workspaceId)
        throw new HTTPException(404, { message: "Import run not found" });
      if (input.records.some((record) => record.item.labelIds !== undefined))
        await lockWorkspaceLabelNames(tx, run.workspaceId, []);
      await lockProjectHierarchy(
        tx,
        WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
        run.projectId,
      );
      await requireImportProjectCapability(
        tx,
        actor,
        run.workspaceId,
        run.projectId,
        "work_item:create",
      );
      assertRetainedChunkRun(run);
      if (run.version !== input.expectedVersion)
        throw new HTTPException(409, {
          message: "Import run version conflict",
        });
      if (run.state !== "running")
        throw new HTTPException(409, { message: "Import run is not writable" });
      if (!(await profileVersionStillMatches(tx, run)))
        throw new HTTPException(409, { message: "Mapping profile changed" });
      const [active] = await tx
        .select({ id: CHUNK.id })
        .from(CHUNK)
        .innerJoin(
          schema.pendingActionTable,
          eq(CHUNK.pendingActionId, schema.pendingActionTable.id),
        )
        .where(
          and(
            eq(CHUNK.importRunId, run.id),
            eq(CHUNK.state, "pending_approval"),
            eq(schema.pendingActionTable.state, "pending"),
          ),
        )
        .limit(1);
      if (active)
        throw new HTTPException(409, {
          message: "An import chunk is awaiting approval",
        });
      const stored = await tx
        .select({ id: CHUNK.id, expiresAt: CHUNK.expiresAt })
        .from(CHUNK)
        .where(
          and(
            eq(CHUNK.importRunId, run.id),
            eq(CHUNK.state, "previewed"),
            gt(CHUNK.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .limit(1);
      if (stored.length)
        throw new HTTPException(409, {
          message: "An import preview is still active",
        });

      const staged = await stageImportChunk(tx, {
        actor,
        run: { ...run, projectId: run.projectId },
        chunkId: input.chunkId,
        records: input.records,
      });
      const { report, expiresAt } = staged;
      const rows = report.rows;
      const auditFailure = await appendImportAudit(
        tx,
        {
          actorId: actor.userId,
          actorType: actor.actorType,
          apiKeyId: actor.apiKeyId,
          workspaceId: run.workspaceId,
          projectId: run.projectId,
          action: "import.run",
          entityType: "import_run",
          entityId: run.id,
          before: null,
          after: {
            operation: "previewed",
            runId: run.id,
            chunkId: input.chunkId,
            counts: countOutcomes(rows),
            ...(origin ? { origin } : {}),
          },
        },
        { propagateRetryable: true },
      );
      return {
        result: {
          ...report,
          runVersion: run.version + 1,
          expiresAt: expiresAt.toISOString(),
        },
        auditFailure,
      };
    },
    { isolationLevel: "read committed" },
  );
  await reportImportAuditWriteFailure(outcome.auditFailure);
  return outcome.result;
}

/**
 * Dry-run summary of what the v2 members of the records would write (IM-2). Nothing is written:
 * author addresses are looked up read-only, so the report says how many placeholder people a
 * commit would create. Rejected rows are excluded.
 */
async function planImportRecords(
  tx: Transaction,
  run: typeof RUN.$inferSelect,
  records: ImportRecord[],
  rows: Array<{ outcome: string }>,
) {
  const plan = {
    comments: 0,
    attachments: 0,
    relations: 0,
    history: 0,
    customFields: 0,
    parents: 0,
    authorAddresses: 0,
    placeholdersToCreate: 0,
  };
  const emails = new Set<string>();
  records.forEach((record, index) => {
    if (rows[index]?.outcome === "reject") return;
    plan.comments += record.comments?.length ?? 0;
    plan.attachments += record.attachments?.length ?? 0;
    plan.relations += record.relations?.length ?? 0;
    plan.history += record.history?.length ?? 0;
    plan.customFields += record.customFields?.length ?? 0;
    if (record.parent) plan.parents += 1;
    for (const email of [
      record.sourceAuthorEmail,
      ...(record.comments ?? []).map((comment) => comment.authorEmail),
      ...(record.history ?? []).map((entry) => entry.authorEmail),
      ...(record.attachments ?? []).map((entry) => entry.authorEmail),
    ])
      if (email) emails.add(email.trim().toLowerCase());
  });
  plan.authorAddresses = emails.size;
  if (emails.size === 0 || !run.projectId) return plan;
  const writerContext = await createImportWriterContext(tx, {
    id: run.id,
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    pluginId: run.pluginId,
    sourceRef: run.sourceRef,
  });
  for (const email of emails) {
    const match = await findStaffPersonByEmail(
      tx,
      writerContext.organisationId,
      email,
    );
    if (!match) plan.placeholdersToCreate += 1;
  }
  return plan;
}

export function countOutcomes(rows: Array<{ outcome: string }>) {
  return {
    created: rows.filter((row) => row.outcome === "create").length,
    updated: rows.filter((row) => row.outcome === "update").length,
    skipped: rows.filter((row) => row.outcome === "skip").length,
    rejected: rows.filter((row) => row.outcome === "reject").length,
    processed: rows.length,
  };
}

const committedCountsSchema = z
  .object({
    created: z.number().int().nonnegative().safe(),
    updated: z.number().int().nonnegative().safe(),
    skipped: z.number().int().nonnegative().safe(),
    rejected: z.number().int().nonnegative().safe(),
    processed: z.number().int().nonnegative().safe(),
  })
  .strict();

function isSafeCountsObject(value: unknown): value is Record<string, number> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (count) =>
        typeof count === "number" && Number.isSafeInteger(count) && count >= 0,
    )
  );
}

function verifiedCommittedCounts(
  raw: unknown,
  rows: Array<{ outcome: string }>,
) {
  const parsed = committedCountsSchema.safeParse(raw);
  const actual = countOutcomes(rows);
  if (
    !parsed.success ||
    sha256Canonical(parsed.data) !== sha256Canonical(actual)
  )
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  return parsed.data;
}

function safeRejectionCodes(
  stored: unknown,
  rows: Array<{ code?: string }>,
): Record<string, number> {
  const allowed = new Set([
    "unsupported_authorship_or_timestamp",
    "invalid_date_pair",
    "invalid_target_record",
    "target_not_available",
    "target_permission_denied",
    "linked_target_unavailable",
    "assignment_update_requires_manual_action",
    "target_project_purged",
  ]);
  const result: Record<string, number> = {};
  if (typeof stored === "object" && stored !== null && !Array.isArray(stored)) {
    for (const [code, count] of Object.entries(stored))
      if (
        allowed.has(code) &&
        typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0
      )
        result[code] = count;
    return result;
  }
  for (const row of rows)
    if (row.code && allowed.has(row.code))
      result[row.code] = (result[row.code] ?? 0) + 1;
  return result;
}

const committedRowSchema = z
  .object({
    sourceType: z.string(),
    sourceId: z.string(),
    outcome: z.enum(["create", "update", "skip", "reject"]),
    targetId: z.string().optional(),
    key: z.string().optional(),
    code: z.string().optional(),
  })
  .strict()
  .refine(
    (row) =>
      row.outcome !== "reject" ||
      (row.targetId === undefined &&
        row.key === undefined &&
        [
          "invalid_date_pair",
          "invalid_target_record",
          "target_not_available",
          "target_permission_denied",
          "linked_target_unavailable",
          "assignment_update_requires_manual_action",
        ].includes(row.code ?? "")),
    "Invalid rejected import row",
  );
const committedReceiptSchema = z
  .object({
    kind: z.literal("committed"),
    runId: z.string(),
    chunkId: z.string(),
    runVersion: z.number().int().positive().safe(),
    counts: committedCountsSchema,
    rows: z.array(committedRowSchema),
    lossCounts: z
      .record(
        z.string().refine(isImportLossCode),
        z.number().int().nonnegative().safe(),
      )
      .optional(),
  })
  .strict();
const committedAuthorizationSchema = z.array(
  z
    .object({
      startDate: z.boolean(),
      dueDate: z.boolean(),
      labelIds: z.boolean(),
      priority: z.boolean(),
      assigneeId: z
        .string()
        .min(1)
        .refine((value) => !value.includes("\u0000"))
        .nullable(),
    })
    .strict(),
);

function replayAuthorizationFacts(
  raw: unknown,
  records: ImportRecord[],
  rows: z.infer<typeof committedRowSchema>[],
  legacy: boolean,
) {
  const parsed = committedAuthorizationSchema.safeParse(raw);
  let facts: z.infer<typeof committedAuthorizationSchema>;
  if (legacy) {
    facts = records.map((record, index) => ({
      startDate: record.item.startDate !== undefined,
      dueDate: record.item.dueDate !== undefined,
      labelIds: record.item.labelIds !== undefined,
      priority: record.item.priority !== undefined,
      assigneeId:
        rows[index]?.outcome === "create"
          ? (record.item.assigneeId ?? null)
          : null,
    }));
  } else {
    if (!parsed.success || parsed.data.length !== records.length)
      throw new HTTPException(409, {
        message: "Import retry result is unavailable",
      });
    facts = parsed.data;
  }
  for (const [index, fact] of facts.entries()) {
    const item = records[index]?.item;
    const outcome = rows[index]?.outcome;
    if (
      !item ||
      !outcome ||
      fact.priority !== (item.priority !== undefined) ||
      fact.labelIds !== (item.labelIds !== undefined) ||
      (item.startDate !== undefined && fact.startDate !== true) ||
      (item.dueDate !== undefined && fact.dueDate !== true) ||
      (outcome === "create" &&
        item.assigneeId !== undefined &&
        fact.assigneeId !== item.assigneeId) ||
      (outcome !== "create" && fact.assigneeId !== null)
    )
      throw new HTTPException(409, {
        message: "Import retry result is unavailable",
      });
  }
  return facts;
}

async function verifyCommittedChunkReceipt(
  tx: Transaction,
  actor: ImportActor,
  run: RecordsReplayRun & { projectId: string },
  chunk: RecordsReplayChunk,
  records: ImportRecord[],
  receipt?: z.infer<typeof committedReceiptSchema>,
) {
  const rows = z.array(committedRowSchema).safeParse(chunk.report.rows);
  if (
    chunk.state !== "committed" ||
    chunk.recordCount !== records.length ||
    !rows.success ||
    rows.data.length !== records.length
  )
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  const legacy = chunk.report.authorization === undefined;
  const authorization = replayAuthorizationFacts(
    chunk.report.authorization,
    records,
    rows.data,
    legacy,
  );
  const counts = verifiedCommittedCounts(chunk.report.counts, rows.data);
  if (
    receipt &&
    (sha256Canonical(rows.data) !== sha256Canonical(receipt.rows) ||
      sha256Canonical(counts) !== sha256Canonical(receipt.counts) ||
      receipt.runVersion < chunk.expectedRunVersion + 1 ||
      receipt.runVersion > run.version)
  )
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  const storedVersion = chunk.report.runVersion;
  if (
    storedVersion !== undefined &&
    (typeof storedVersion !== "number" ||
      !Number.isSafeInteger(storedVersion) ||
      storedVersion < chunk.expectedRunVersion + 1 ||
      storedVersion > run.version)
  )
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  const storedWriterLossCounts = chunk.report.writerLossCounts;
  let verifiedWriterLossCounts: Record<string, number> | undefined;
  if (storedWriterLossCounts !== undefined) {
    const parsedLossCounts = committedReceiptSchema.shape.lossCounts.safeParse(
      storedWriterLossCounts,
    );
    if (
      !parsedLossCounts.success ||
      (receipt &&
        sha256Canonical(parsedLossCounts.data ?? {}) !==
          sha256Canonical(receipt.lossCounts ?? {}))
    )
      throw new HTTPException(409, {
        message: "Import retry result is unavailable",
      });
    verifiedWriterLossCounts = parsedLossCounts.data ?? {};
  }
  await requireCommittedRecordVisibility(
    tx,
    actor,
    run,
    records,
    rows.data,
    authorization,
    legacy,
  );
  return {
    rows: rows.data,
    counts,
    runVersion: run.version,
    ...(verifiedWriterLossCounts
      ? { lossCounts: verifiedWriterLossCounts }
      : {}),
  };
}

async function requireCommittedRecordVisibility(
  tx: Transaction,
  actor: ImportActor,
  run: RecordsReplayRun & { projectId: string },
  records: ImportRecord[],
  rows: z.infer<typeof committedRowSchema>[],
  authorization: z.infer<typeof committedAuthorizationSchema>,
  legacy: boolean,
) {
  if (rows.length !== records.length || authorization.length !== records.length)
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  const { identity, target } = await requireImportProjectCapability(
    tx,
    actor,
    run.workspaceId,
    run.projectId,
    "work_item:create",
  );
  if (
    rows.some(
      (row) => row.outcome === "update" || (legacy && row.outcome === "create"),
    )
  )
    await requireImportProjectCapability(
      tx,
      actor,
      run.workspaceId,
      run.projectId,
      "work_item:update",
    );
  for (const [index, row] of rows.entries()) {
    const record = records[index];
    const facts = authorization[index];
    if (
      !record ||
      !facts ||
      row.sourceType !== record.sourceType ||
      row.sourceId !== record.sourceId ||
      (row.outcome === "reject" ? row.targetId !== undefined : !row.targetId)
    )
      throw new HTTPException(409, {
        message: "Import retry result is unavailable",
      });
    if (row.outcome === "create" || row.outcome === "update") {
      if (
        (legacy || facts.startDate || facts.dueDate || facts.labelIds) &&
        !can(identity, "work_item:update", "work_item", target)
      )
        throw new HTTPException(403, { message: "Insufficient permissions" });
      if (
        (facts.priority || (legacy && record.item.priority !== undefined)) &&
        !can(identity, "work_item:set_priority", "work_item", target)
      )
        throw new HTTPException(403, { message: "Insufficient permissions" });
      const assigneeId = row.outcome === "create" ? facts.assigneeId : null;
      if (
        (assigneeId !== null ||
          (legacy &&
            row.outcome === "create" &&
            (record.assigneeEmail || record.item.assigneeId))) &&
        !can(identity, "work_item:assign", "work_item", target) &&
        !(
          identity.personId === assigneeId &&
          can(identity, "work_item:update", "work_item", target)
        )
      )
        throw new HTTPException(403, { message: "Insufficient permissions" });
    }
    if (row.targetId) {
      const link = await findRecordsReplayLink(tx, {
        workspaceId: run.workspaceId,
        pluginId: run.pluginId,
        sourceRef: run.sourceRef,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
      });
      if (!link || link.targetId !== row.targetId)
        throw new HTTPException(409, {
          message: "Import retry result is unavailable",
        });
      const target = await readWorkItemContentHash(tx, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        targetId: row.targetId,
      });
      if (!target || (row.key !== undefined && target.row.key !== row.key))
        throw new HTTPException(404, { message: "Target work item not found" });
    }
  }
}

export async function revalidateImportRecordsReplay(
  c: Context,
  receipt: unknown,
) {
  const input = executeImportBody.safeParse(await c.req.json());
  const body = committedReceiptSchema.safeParse(receipt);
  if (
    !input.success ||
    !body.success ||
    body.data.runId !== c.req.param("id") ||
    body.data.chunkId !== input.data.chunkId
  )
    throw new HTTPException(409, {
      message: "Import retry result is unavailable",
    });
  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockImportRunWorkspaceShare(tx, body.data.runId);
    await requireImportInstanceAdmin(
      tx,
      actor,
      "POST /api/imports/{id}/records",
    );
    const scope = await loadRecordsReplayScope(
      tx,
      body.data.runId,
      body.data.chunkId,
    );
    const run = scope.run
      ? { ...scope.run, stats: parseReplayStats(scope.run.statsJson) }
      : null;
    const chunk = scope.chunk
      ? {
          ...scope.chunk,
          report: parseReplayJsonObject(scope.chunk.reportJson),
        }
      : null;
    if (!run?.projectId)
      throw new HTTPException(404, { message: "Import run not found" });
    assertRetainedChunkRun(run);
    if (
      !chunk ||
      chunk.recordCount !== input.data.records.length ||
      chunk.inputDigest !== input.data.previewDigest ||
      chunk.inputDigest !==
        importChunkDigest(run, input.data.chunkId, input.data.records)
    )
      throw new HTTPException(409, {
        message: "Import retry result is unavailable",
      });
    await verifyCommittedChunkReceipt(
      tx,
      actor,
      { ...run, projectId: run.projectId },
      chunk,
      input.data.records,
      body.data,
    );
  });
}

/**
 * Explicit terminal operation for a caller-driven records stream. Completion is never inferred
 * from inactivity, a single chunk or a zero-loss report: the operator finishes the stream at the
 * version it last wrote. Every lifecycle precondition is checked under the run lock before the
 * first mutation; unfinished attachment recovery stays with its worker/endpoint and rejects finish.
 * There is no separate completedAt column on import_run; as with engine finalisation, `state`,
 * `version` and `updatedAt` are the terminal receipt.
 */
export async function finishRecordsImportRun(
  c: Context,
  runId: string,
  input: { expectedVersion: number },
) {
  const actor = importActor(c);
  const outcome = await db.transaction(async (tx) => {
    await lockInstanceAdminSerialization(tx);
    await lockImportRunWorkspaceShare(tx, runId);
    await requireImportInstanceAdmin(
      tx,
      actor,
      "POST /api/imports/{id}/finish",
    );
    const origin = await importOrigin(tx, actor);
    const locked = await lockImportRunById(tx, runId);
    if (!locked?.projectId)
      throw new HTTPException(404, { message: "Import run not found" });
    assertRetainedChunkRun(locked);
    if (locked.pluginId !== "import.mcp")
      throw new HTTPException(409, {
        message: "Import run is not a records import",
      });
    // Match native move-work-item.ts lock order: take the project hierarchy advisory lock
    // before requireImportProjectCapability takes FOR SHARE on the project row.
    await lockProjectHierarchy(
      tx,
      WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
      locked.projectId,
    );
    await requireImportProjectCapability(
      tx,
      actor,
      locked.workspaceId,
      locked.projectId,
      "work_item:create",
    );
    if (locked.state !== "running")
      throw new HTTPException(409, { message: "Import run is not running" });
    if (locked.version !== input.expectedVersion)
      throw new HTTPException(409, { message: "Import run version conflict" });
    if (!(await profileVersionStillMatches(tx, locked)))
      throw new HTTPException(409, { message: "Mapping profile changed" });

    const unresolvedChunk = await findUnresolvedFinishChunk(tx, locked.id);
    if (unresolvedChunk)
      throw new HTTPException(409, {
        message: "Import run has an active preview or pending approval",
      });
    if ((await countPendingAttachmentLedgers(tx, locked.id)) > 0)
      throw new HTTPException(409, {
        message: "Import attachment recovery is still active",
      });

    const writer = await createImportWriterContext(tx, {
      id: locked.id,
      workspaceId: locked.workspaceId,
      projectId: locked.projectId,
      pluginId: locked.pluginId,
      sourceRef: locked.sourceRef,
    });
    const flushDeferredLosses = async (losses: readonly ImportLoss[]) => {
      for (const batch of importLossInsertBatches(losses))
        await insertImportLossRows(
          tx,
          {
            workspaceId: locked.workspaceId,
            importRunId: locked.id,
            importChunkId: null,
          },
          batch,
        );
    };
    for (let pass = 0; pass < 500; pass += 1) {
      const step = await resolveDeferredImportLinks(writer, {
        finalize: true,
        onLosses: flushDeferredLosses,
      });
      if (step.processed === 0) break;
    }
    const stillDeferred = await findDeferredImportProvenance(tx, {
      workspaceId: locked.workspaceId,
      pluginId: locked.pluginId,
      sourceRef: locked.sourceRef,
      importRunId: locked.id,
      projectId: locked.projectId,
    });
    if (stillDeferred)
      throw new HTTPException(409, {
        message: "Import run has unresolved deferred writes",
      });

    const lossTotals = await importRunLossTotals(tx, locked.id);
    const now = new Date();
    const log = [
      ...locked.log,
      { code: "run_finished", at: now.toISOString() },
    ].slice(-100);
    const finished = await completeRecordsImportRun(tx, {
      runId: locked.id,
      expectedVersion: input.expectedVersion,
      version: locked.version + 1,
      log,
      now,
    });
    if (!finished)
      throw new HTTPException(409, { message: "Import run version conflict" });
    const stats = finished.stats;
    const auditFailure = await appendImportAudit(tx, {
      actorId: actor.userId,
      actorType: actor.actorType,
      apiKeyId: actor.apiKeyId,
      workspaceId: finished.workspaceId,
      projectId: finished.projectId,
      action: "import.run",
      entityType: "import_run",
      entityId: finished.id,
      before: null,
      after: {
        operation: "completed",
        runId: finished.id,
        counts: {
          created: stats.created ?? 0,
          updated: stats.updated ?? 0,
          skipped: stats.skipped ?? 0,
          rejected: stats.rejected ?? 0,
          processed: stats.processed ?? 0,
        },
        lossCounts: lossTotals,
        ...(origin ? { origin } : {}),
      },
    });
    const receipt = safeRun(finished);
    await completeIdempotentWrite(tx, idempotentWriteReservation(c), receipt);
    return { receipt, auditFailure };
  });
  await reportImportAuditWriteFailure(
    outcome.auditFailure,
    `import-finish:${runId}:${input.expectedVersion}`,
  );
  return outcome.receipt;
}

const finishRunReceiptSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    projectId: z.string().min(1),
    pluginId: z.literal("import.mcp"),
    sourceRef: z.string().min(1),
    profileId: z.string().min(1).nullable(),
    state: z.literal("completed"),
    stats: z.record(z.string(), z.number().int().nonnegative().safe()),
    log: z.array(
      z
        .object({
          code: z.string(),
          at: z.string().datetime(),
          chunkId: z.string().optional(),
        })
        .strict(),
    ),
    version: z.number().int().positive().safe(),
    nextCursor: z.string().nullable(),
    lastCommittedChunk: z.number().int().min(-1),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

function finishReplayUnavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

export async function revalidateFinishImportRunReplay(
  c: Context,
  receipt: unknown,
) {
  const input = finishImportRunBody.safeParse(await c.req.json());
  const body = finishRunReceiptSchema.safeParse(receipt);
  if (!input.success || !body.success || body.data.id !== c.req.param("id"))
    finishReplayUnavailable();
  if (body.data.version !== input.data.expectedVersion + 1)
    finishReplayUnavailable();
  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockImportRunWorkspaceShare(tx, body.data.id);
    await requireImportInstanceAdmin(
      tx,
      actor,
      "POST /api/imports/{id}/finish",
    );
    const run = await shareImportRunById(tx, body.data.id);
    if (!run?.projectId) finishReplayUnavailable();
    if (
      run.state !== "completed" ||
      run.workspaceId !== body.data.workspaceId ||
      run.projectId !== body.data.projectId ||
      run.pluginId !== body.data.pluginId ||
      run.sourceRef !== body.data.sourceRef ||
      run.profileId !== body.data.profileId ||
      run.sourceConnectionId !== null ||
      run.version !== body.data.version ||
      run.createdAt.toISOString() !== body.data.createdAt ||
      run.updatedAt.toISOString() !== body.data.updatedAt
    )
      finishReplayUnavailable();
    await requireImportProjectCapability(
      tx,
      actor,
      run.workspaceId,
      run.projectId,
      "work_item:create",
    );
  });
}

export async function commitImportChunk(
  tx: Transaction,
  input: {
    actor: ImportActor;
    runId: string;
    chunkId: string;
    expectedVersion: number;
    previewDigest: string;
    records: ImportRecord[];
    /** Internal-only bypass used after the requester has approved a staged >50 chunk. */
    approvedLarge?: boolean;
    /**
     * Internal-only, for the import runner: the caller re-checked instance-admin authority under the
     * serialization lock in a short transaction of its own and re-checks it again just before
     * committing, so this chunk does not hold the exclusive lock for its whole write (which would
     * block every administrator change for the length of the chunk).
     */
    skipAdminSerialization?: boolean;
    requestApproval?: ImportApprovalRequest;
    ip?: string | null;
    userAgent?: string | null;
    /** Set only by a caller that retries the whole transaction (the import runner). */
    propagateRetryableAudit?: boolean;
  },
) {
  const { actor } = input;
  const auditOptions = {
    propagateRetryable: input.propagateRetryableAudit === true,
  };
  if (!input.approvedLarge && !input.skipAdminSerialization)
    await lockInstanceAdminSerialization(tx);
  if (input.records.length > 50 && !input.approvedLarge)
    await lockPendingActionLifecycle(tx);
  const workspaceId = await lockImportRunWorkspaceShare(tx, input.runId);
  await requireImportInstanceAdmin(tx, actor, "POST /api/imports/{id}/records");
  const origin = await importOrigin(tx, actor);
  const [run] = await tx
    .select()
    .from(RUN)
    .where(eq(RUN.id, input.runId))
    .for("update")
    .limit(1);
  if (!run?.projectId || run.workspaceId !== workspaceId)
    throw new HTTPException(404, { message: "Import run not found" });
  if (input.records.some((record) => record.item.labelIds !== undefined))
    await lockWorkspaceLabelNames(tx, run.workspaceId, []);
  // Match native move-work-item.ts lock order: take the project hierarchy advisory lock
  // before requireImportProjectCapability takes FOR SHARE on the project row (and before
  // any work_item row lock/write inside the record loop).
  await lockProjectHierarchy(
    tx,
    WORK_ITEM_HIERARCHY_LOCK_NAMESPACE,
    run.projectId,
  );
  await requireImportProjectCapability(
    tx,
    actor,
    run.workspaceId,
    run.projectId,
    "work_item:create",
  );
  if (run.state !== "running")
    throw new HTTPException(409, { message: "Import run is not writable" });
  const submittedDigest = importChunkDigest(run, input.chunkId, input.records);
  const [chunk] = await tx
    .select()
    .from(CHUNK)
    .where(and(eq(CHUNK.importRunId, run.id), eq(CHUNK.chunkId, input.chunkId)))
    .for("update")
    .limit(1);
  if (
    chunk &&
    chunk.inputDigest === submittedDigest &&
    input.previewDigest === submittedDigest &&
    chunk.recordCount === input.records.length
  ) {
    if (chunk.state === "committed") {
      const verified = await verifyCommittedChunkReceipt(
        tx,
        actor,
        { ...run, projectId: run.projectId },
        chunk,
        input.records,
      );
      return {
        kind: "committed" as const,
        runId: run.id,
        chunkId: chunk.chunkId,
        runVersion: run.version,
        counts: verified.counts,
        rows: verified.rows,
        ...(verified.lossCounts ? { lossCounts: verified.lossCounts } : {}),
        createdResults: [],
        updateResults: [],
        ...({} as {
          attachmentJobs?: ImportAttachmentJob[];
          writerLosses?: ImportLoss[];
        }),
        auditFailure: false,
      };
    }
    if (chunk.state === "pending_approval" && chunk.pendingActionId) {
      const [pending] = await tx
        .select({
          state: schema.pendingActionTable.state,
          expiresAt: schema.pendingActionTable.expiresAt,
        })
        .from(schema.pendingActionTable)
        .where(
          and(
            eq(schema.pendingActionTable.id, chunk.pendingActionId),
            gt(schema.pendingActionTable.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .limit(1);
      if (pending?.state === "pending") {
        if (chunk.expiresAt.getTime() < pending.expiresAt.getTime()) {
          await tx
            .update(CHUNK)
            .set({ expiresAt: pending.expiresAt })
            .where(eq(CHUNK.id, chunk.id));
        }
        if (
          run.dryRunDigest !== null &&
          run.dryRunExpiresAt !== null &&
          run.dryRunExpiresAt.getTime() < pending.expiresAt.getTime()
        ) {
          await tx
            .update(RUN)
            .set({ dryRunExpiresAt: pending.expiresAt })
            .where(eq(RUN.id, run.id));
        }
        return {
          kind: "pending_approval" as const,
          pendingActionId: chunk.pendingActionId,
          runId: run.id,
          chunkId: chunk.chunkId,
          runVersion: run.version,
        };
      }
    }
    if (chunk.state !== "previewed")
      throw new HTTPException(409, {
        message: "Import chunk is no longer executable",
      });
  }
  if (run.version !== input.expectedVersion)
    throw new HTTPException(409, { message: "Import run version conflict" });
  const [activePreview] = await tx
    .select({ id: RUN.id })
    .from(RUN)
    .where(
      and(
        eq(RUN.id, run.id),
        eq(RUN.dryRunDigest, input.previewDigest),
        gt(RUN.dryRunExpiresAt, sql`clock_timestamp()`),
      ),
    )
    .limit(1);
  if (run.dryRunDigest !== input.previewDigest || !activePreview)
    throw new HTTPException(409, { message: "Import preview is stale" });
  if (!(await profileVersionStillMatches(tx, run)))
    throw new HTTPException(409, { message: "Mapping profile changed" });
  if (
    chunk?.state !== "previewed" ||
    !(
      await tx
        .select({ id: CHUNK.id })
        .from(CHUNK)
        .where(
          and(
            eq(CHUNK.id, chunk.id),
            gt(CHUNK.expiresAt, sql`clock_timestamp()`),
          ),
        )
        .limit(1)
    ).length ||
    chunk.expectedRunVersion !== run.version ||
    chunk.inputDigest !== input.previewDigest
  )
    throw new HTTPException(409, {
      message: "Import chunk is no longer executable",
    });
  const parsedStored = importRecordsSchema.safeParse(
    (chunk.inputPayload as { records?: unknown } | null)?.records,
  );
  if (!parsedStored.success)
    throw new HTTPException(409, {
      message: "Stored import preview is invalid",
    });
  if (
    submittedDigest !== input.previewDigest ||
    sha256Canonical(canonicalRecords(parsedStored.data)) !==
      sha256Canonical(canonicalRecords(input.records))
  )
    throw new HTTPException(409, {
      message: "Import preview does not match submitted records",
    });
  if (input.records.length !== chunk.recordCount)
    throw new HTTPException(409, {
      message: "Import preview does not match submitted records",
    });
  if (
    !Array.isArray(chunk.report.rows) ||
    chunk.report.rows.length !== input.records.length
  )
    throw new HTTPException(409, {
      message: "Import preview report is invalid",
    });

  if (input.records.length > 50 && !input.approvedLarge) {
    if (!input.requestApproval)
      throw new HTTPException(503, {
        message: "Import approval is unavailable",
      });
    const [person] = await tx
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(
        and(
          eq(schema.personTable.userId, actor.userId),
          eq(schema.personTable.active, true),
        ),
      )
      .limit(1);
    if (!person) throw new HTTPException(403, { message: "Forbidden" });
    const approval = await input.requestApproval(tx, {
      runId: run.id,
      chunkId: chunk.chunkId,
      expectedRunVersion: run.version,
      operation: "records",
      routeKey: "POST /api/imports/{id}/records",
      digest: chunk.inputDigest,
      recordCount: chunk.recordCount,
      requesterPersonId: person.id,
      credentialType: actor.apiKeyId ? "api_key" : "session",
      credentialId: actor.apiKeyId,
      origin: origin ?? (actor.apiKeyId ? "api" : "web"),
      actorId: actor.userId,
      actorType: actor.actorType,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    });
    const nextChunkExpiresAt =
      chunk.expiresAt.getTime() >= approval.expiresAt.getTime()
        ? chunk.expiresAt
        : approval.expiresAt;
    await tx
      .update(CHUNK)
      .set({
        state: "pending_approval",
        pendingActionId: approval.pendingActionId,
        expiresAt: nextChunkExpiresAt,
        inputPayload: { records: canonicalRecords(input.records) },
      })
      .where(eq(CHUNK.id, chunk.id));
    const log = [
      ...run.log,
      {
        code: "approval_requested",
        at: new Date().toISOString(),
        chunkId: chunk.chunkId,
      },
    ].slice(-100);
    const nextDryRunExpiresAt =
      run.dryRunDigest !== null && run.dryRunExpiresAt !== null
        ? run.dryRunExpiresAt.getTime() >= approval.expiresAt.getTime()
          ? run.dryRunExpiresAt
          : approval.expiresAt
        : null;
    await tx
      .update(RUN)
      .set({
        version: run.version + 1,
        ...(nextDryRunExpiresAt !== null
          ? { dryRunExpiresAt: nextDryRunExpiresAt }
          : {}),
        log,
        updatedAt: new Date(),
      })
      .where(eq(RUN.id, run.id));
    return {
      kind: "pending_approval" as const,
      pendingActionId: approval.pendingActionId,
      runId: run.id,
      chunkId: chunk.chunkId,
      runVersion: run.version + 1,
      ...(approval.auditFailure ? { auditFailure: true } : {}),
    };
  }

  const createdResults: CreatedWorkItemTransactionResult[] = [];
  const updateResults: import("./reconcile").ImportUpdateResult[] = [];
  const writer = await createImportWriterContext(tx, {
    id: run.id,
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    pluginId: run.pluginId,
    sourceRef: run.sourceRef,
  });
  const attachmentJobs: ImportAttachmentJob[] = [];
  const committedAssigneeIds: Array<string | null> = [];
  const extrasTotals = {
    comments: 0,
    history: 0,
    relations: 0,
    parents: 0,
    attachmentsQueued: 0,
  };
  const writeExtras = async (
    record: ImportRecord,
    workItemId: string,
    createdNow: boolean,
  ) => {
    const extras = await writeImportedRecordExtras(writer, {
      record,
      workItemId,
      created: createdNow,
      chunkRowId: chunk.id,
    });
    attachmentJobs.push(...extras.attachmentJobs);
    for (const key of Object.keys(extrasTotals) as Array<
      keyof typeof extrasTotals
    >)
      extrasTotals[key] += extras.counts[key];
  };
  const rows: Array<{
    sourceType: string;
    sourceId: string;
    targetId?: string;
    key?: string;
    outcome: "create" | "update" | "skip" | "reject";
    code?: string;
  }> = [];
  // A chunk that writes items takes the project's exclusive lock before any record locks a
  // work_item: upgrading it later deadlocks against native writers that lock project -> item.
  if (
    (chunk.report.rows as ClassifiedRow[]).some(
      (row) => row.outcome === "create" || row.outcome === "update",
    )
  )
    await lockCreationScope(tx, {
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      labels: input.records.some((r) => r.item.labelIds !== undefined),
    });
  // Per-record audits take the global audit-chain lock, so they run after the last row lock.
  const deferredAudits: DeferredAudits = [];
  for (let index = 0; index < input.records.length; index += 1) {
    const record = input.records[index];
    if (!record)
      throw new HTTPException(409, { message: "Import preview is invalid" });
    const preview = chunk.report.rows[index] as {
      sourceType: string;
      sourceId: string;
      outcome: "create" | "update" | "skip" | "reject";
      code?: string;
    };
    if (
      preview.sourceType !== record.sourceType ||
      preview.sourceId !== record.sourceId
    )
      throw new HTTPException(409, { message: "Import preview order changed" });
    if (preview.outcome === "reject") {
      rows.push({
        sourceType: record.sourceType,
        sourceId: record.sourceId,
        outcome: "reject",
        code: preview.code ?? "invalid_target_record",
      });
      continue;
    }
    if (importItemDatePairIsInvalid(record.item)) {
      rows.push({
        sourceType: record.sourceType,
        sourceId: record.sourceId,
        outcome: "reject",
        code: "invalid_date_pair",
      });
      continue;
    }
    const [existingLink] = await tx
      .select()
      .from(LINK)
      .where(
        and(
          eq(LINK.workspaceId, run.workspaceId),
          eq(LINK.pluginId, run.pluginId),
          eq(LINK.sourceRef, run.sourceRef),
          eq(LINK.sourceType, record.sourceType),
          eq(LINK.sourceId, record.sourceId),
          eq(LINK.targetType, "work_item"),
        ),
      )
      .for("update")
      .limit(1);
    if (preview.outcome === "skip") {
      if (!existingLink)
        throw new HTTPException(409, {
          message: "Import link changed after preview",
        });
      rows.push({
        sourceType: record.sourceType,
        sourceId: record.sourceId,
        targetId: existingLink.targetId,
        outcome: "skip",
      });
      await updateImportLink(
        tx,
        run,
        record,
        existingLink.targetId,
        existingLink.firstImportRunId,
        existingLink.targetContentHash,
        existingLink.id,
      );
      await writeExtras(record, existingLink.targetId, false);
      continue;
    }
    if (preview.outcome === "update") {
      if (!existingLink)
        throw new HTTPException(409, {
          message: "Import link changed after preview",
        });
      await prepareWorkItemCreation(tx, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        typeId: record.item.typeId,
        priority: record.item.priority,
        startDate: record.item.startDate,
        dueDate: record.item.dueDate,
        labelIds: record.item.labelIds,
        authorization: {
          userId: actor.userId,
          ...(actor.apiKey ? { apiKey: actor.apiKey } : {}),
          impersonatedBy: actor.impersonatedBy,
        },
      });
      await requireImportProjectCapability(
        tx,
        actor,
        run.workspaceId,
        run.projectId,
        "work_item:update",
      );
      let updated: import("./reconcile").ImportUpdateResult;
      try {
        updated = await updateImportedWorkItemInTransaction(tx, {
          workspaceId: run.workspaceId,
          projectId: run.projectId,
          targetId: existingLink.targetId,
          actorId: actor.userId,
          actorType: actor.actorType,
          apiKeyId: actor.apiKeyId,
          origin,
          item: record.item,
          deferAudit: deferredAudits,
          propagateRetryableAudit: input.propagateRetryableAudit,
        });
      } catch (error) {
        const datePairMessages = new Set([
          workItemDatePairValidationMessage("startDate"),
          workItemDatePairValidationMessage("dueDate"),
        ]);
        if (
          error instanceof HTTPException &&
          error.status === 422 &&
          datePairMessages.has(error.message)
        ) {
          rows.push({
            sourceType: record.sourceType,
            sourceId: record.sourceId,
            outcome: "reject",
            code: "invalid_date_pair",
          });
          continue;
        }
        throw error;
      }
      updateResults.push(updated);
      const content = await readWorkItemContentHash(tx, {
        workspaceId: run.workspaceId,
        projectId: run.projectId,
        targetId: existingLink.targetId,
      });
      if (!content)
        throw new HTTPException(409, {
          message: "Linked target is no longer available",
        });
      await updateImportLink(
        tx,
        run,
        record,
        existingLink.targetId,
        existingLink.firstImportRunId,
        content.hash,
        existingLink.id,
      );
      await writeExtras(record, existingLink.targetId, false);
      rows.push({
        sourceType: record.sourceType,
        sourceId: record.sourceId,
        targetId: content.row.id,
        key: content.row.key,
        outcome: "update",
      });
      continue;
    }
    if (existingLink)
      throw new HTTPException(409, {
        message: "Import link changed after preview",
      });
    const createdActivity = await resolveCreatedActivityImport(writer, record);
    const resolvedAssigneeId =
      record.item.assigneeId ??
      (await resolveImportedAssigneeId(writer, record));
    committedAssigneeIds[index] = resolvedAssigneeId ?? null;
    const created = await createWorkItemInTransaction(tx, {
      createdActivity,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      typeId: record.item.typeId,
      title: record.item.title,
      description: record.item.description,
      priority: record.item.priority,
      startDate: record.item.startDate,
      dueDate: record.item.dueDate,
      labelIds: record.item.labelIds,
      assigneeId: resolvedAssigneeId,
      actorId: actor.userId,
      actorType: actor.actorType,
      eventSource: "import",
      sla: "none",
      deferAudit: deferredAudits,
      authorization: {
        userId: actor.userId,
        ...(actor.apiKey ? { apiKey: actor.apiKey } : {}),
        impersonatedBy: actor.impersonatedBy,
      },
    });
    createdResults.push(created);
    const contentHash = await readWorkItemContentHash(tx, {
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      targetId: created.created.id,
    });
    if (!contentHash)
      throw new HTTPException(500, {
        message: "Created import target could not be verified",
      });
    await updateImportLink(
      tx,
      run,
      record,
      created.created.id,
      run.id,
      contentHash.hash,
    );
    await writeExtras(record, created.created.id, true);
    rows.push({
      sourceType: record.sourceType,
      sourceId: record.sourceId,
      targetId: created.created.id,
      key: created.created.key,
      outcome: "create",
    });
  }
  // Index record-loop losses before deferred resolution clears any moved-source deferrals,
  // and stream every deferred loss straight into import_loss even past MAX_REPORTED_LOSSES.
  for (const batch of importLossInsertBatches(writer.losses))
    await insertImportLossRows(
      tx,
      {
        workspaceId: run.workspaceId,
        importRunId: run.id,
        importChunkId: chunk.id,
      },
      batch,
    );
  // Targets that arrived in a later chunk than their parent or relation: retry now.
  await resolveDeferredImportLinks(writer, {
    onLosses: async (deferredLosses) => {
      for (const loss of deferredLosses) {
        if (writer.losses.length < MAX_REPORTED_LOSSES)
          writer.losses.push(loss);
      }
      for (const batch of importLossInsertBatches(deferredLosses))
        await insertImportLossRows(
          tx,
          {
            workspaceId: run.workspaceId,
            importRunId: run.id,
            importChunkId: chunk.id,
          },
          batch,
        );
    },
  });
  const losses = writer.losses.slice(0, MAX_REPORTED_LOSSES);
  const lossCounts = tallyLosses(losses);

  const counts = countOutcomes(rows);
  const rejectionCodes = safeRejectionCodes(null, rows);
  const auditAfter = {
    runId: run.id,
    chunkId: chunk.chunkId,
    counts,
    ...(Object.values(extrasTotals).some((value) => value > 0) ||
    writer.stats.placeholdersCreated > 0 ||
    losses.length > 0
      ? {
          writer: {
            ...extrasTotals,
            placeholdersCreated: writer.stats.placeholdersCreated,
            lossCounts,
          },
        }
      : {}),
    ...(origin ? { origin } : {}),
  };
  for (const append of deferredAudits) await append();
  const auditFailure = await appendImportAudit(
    tx,
    {
      actorId: actor.userId,
      actorType: actor.actorType,
      apiKeyId: actor.apiKeyId,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      action: "import.run",
      entityType: "import_run",
      entityId: run.id,
      before: null,
      after: auditAfter,
    },
    auditOptions,
  );
  const now = new Date();
  const newStats = addCounts(run.stats, counts);
  const newLog = [
    ...run.log,
    { code: "chunk_committed", at: now.toISOString(), chunkId: chunk.chunkId },
  ].slice(-100);
  await tx
    .update(CHUNK)
    .set({
      state: "committed",
      inputPayload: null,
      report: {
        counts,
        runVersion: run.version + 1,
        ...(losses.length ? { writerLossCounts: lossCounts } : {}),
        authorization: input.records.map((record, index) => {
          const row = rows[index];
          return {
            startDate: record.item.startDate !== undefined,
            dueDate: record.item.dueDate !== undefined,
            labelIds: record.item.labelIds !== undefined,
            priority: record.item.priority !== undefined,
            assigneeId:
              row?.outcome === "create"
                ? (committedAssigneeIds[index] ?? null)
                : null,
          };
        }),
        rejectionCodes,
        rows,
        ...(losses.length ? { losses, lossCounts } : {}),
        ...(attachmentJobs.length
          ? { pendingAttachments: attachmentJobs }
          : {}),
        ...(Object.values(extrasTotals).some((value) => value > 0) ||
        writer.stats.placeholdersCreated > 0
          ? {
              writer: {
                ...extrasTotals,
                placeholdersCreated: writer.stats.placeholdersCreated,
              },
            }
          : {}),
      },
      committedAt: now,
    })
    .where(eq(CHUNK.id, chunk.id));
  await tx
    .update(RUN)
    .set({
      state: "running",
      stats: newStats,
      log: newLog,
      version: run.version + 1,
      dryRunDigest: null,
      dryRunExpiresAt: null,
      lastCommittedChunk: chunk.sequence,
      updatedAt: now,
    })
    .where(eq(RUN.id, run.id));
  const actorName = actor.userId;
  await enqueueOutboxEvent(tx, {
    id: createId(),
    kind: "import.chunk_completed",
    occurredAt: now.toISOString(),
    actor: { type: actor.actorType, id: actor.userId, name: actorName },
    scope: eventScope({
      workspaceId: null,
      organisationId: null,
      projectId: null,
    }),
    payload: {
      importRunId: run.id,
      chunk: chunk.sequence + 1,
      chunks: chunk.sequence + 1,
      rowsDone: counts.processed,
      rowsTotal: chunk.recordCount,
    },
    causationId: null,
    depth: 0,
    originAutomationId: null,
  });
  return {
    kind: "committed" as const,
    runId: run.id,
    chunkId: chunk.chunkId,
    runVersion: run.version + 1,
    counts,
    rows,
    createdResults,
    updateResults,
    ...(attachmentJobs.length ? { attachmentJobs } : {}),
    ...(losses.length ? { lossCounts } : {}),
    /** Internal: every loss the writer recorded in this transaction (the report keeps a capped copy). */
    ...(writer.losses.length ? { writerLosses: writer.losses } : {}),
    ...(auditFailure ? { auditFailure: true } : {}),
  };
}

async function updateImportLink(
  tx: Transaction,
  run: typeof RUN.$inferSelect,
  record: ImportRecord,
  targetId: string,
  firstRunId: string,
  targetContentHash: string | null,
  existingLinkId?: string,
) {
  const values = {
    importRunId: run.id,
    sourceHash: record.sourceHash ?? null,
    targetContentHash,
    sourceUrl: record.sourceUrl ?? null,
    lastSeenAt: new Date(),
    staleAt: null,
  };
  if (existingLinkId) {
    await tx.update(LINK).set(values).where(eq(LINK.id, existingLinkId));
    return;
  }
  await tx.insert(LINK).values({
    workspaceId: run.workspaceId,
    pluginId: run.pluginId,
    sourceRef: run.sourceRef,
    importRunId: run.id,
    firstImportRunId: firstRunId,
    sourceType: record.sourceType,
    sourceId: record.sourceId,
    sourceHash: record.sourceHash ?? null,
    targetContentHash,
    targetType: "work_item",
    targetId,
    sourceUrl: record.sourceUrl ?? null,
    lastSeenAt: new Date(),
    staleAt: null,
  });
}

function addCounts(
  current: Record<string, number>,
  incoming: ReturnType<typeof countOutcomes>,
) {
  return {
    created: (current.created ?? 0) + incoming.created,
    updated: (current.updated ?? 0) + incoming.updated,
    skipped: (current.skipped ?? 0) + incoming.skipped,
    rejected: (current.rejected ?? 0) + incoming.rejected,
    processed: (current.processed ?? 0) + incoming.processed,
    profileVersion: current.profileVersion ?? 0,
    mappingVersion: current.mappingVersion ?? 0,
  };
}

export type ImportAttachmentAuthForRun = (
  runId: string,
) => Promise<ImportAttachmentAuth | null>;

export async function publishCommittedImport(
  result: Awaited<ReturnType<typeof commitImportChunk>>,
  options: {
    attachmentAuth?: ImportAttachmentAuthForRun;
    /** Stable chunk id: a replayed publish raises each audit-failure alert at most once. */
    alertKey?: string;
  } = {},
) {
  if (result.kind !== "committed") return;
  await reportImportAuditWriteFailure(
    result.auditFailure === true,
    options.alertKey ? `${options.alertKey}:chunk` : undefined,
  );
  for (const created of result.createdResults)
    await publishCreatedWorkItem(created);
  for (const updated of result.updateResults)
    await publishImportedWorkItemUpdate(
      updated,
      options.alertKey
        ? `${options.alertKey}:update:${updated.updated.id}`
        : undefined,
    );
  const jobs = result.attachmentJobs ?? [];
  const drained = await drainImportAttachmentJobs(jobs, options);
  // A run driven through the records route never reaches the engine's finalize step, so finish
  // the bounded retries here: a transient failure ends as a stored attachment or one loss.
  // A replayed committed chunk carries no jobs, so a crash that left its ledger pending resumes here.
  if (!jobs.length || drained.retrying)
    for (const runId of new Set([result.runId, ...jobs.map((j) => j.runId)]))
      await resumePendingImportAttachments(runId, options);
}

/**
 * `import_loss` rows for writer and attachment losses (the per-run loss report the wizard and
 * `GET /imports/{id}/losses` read). One row per run, record, code and entity kind; the chunk report
 * keeps the entity-level list. Idempotent.
 */
export async function insertImportLossRows(
  executor: Executor,
  scope: {
    workspaceId: string;
    importRunId: string;
    importChunkId: string | null;
  },
  losses: readonly ImportLoss[],
) {
  const rows = new Map<string, typeof importLossTable.$inferInsert>();
  for (const loss of losses.slice(0, 20_000)) {
    const detailCode = loss.entity === "work_item" ? "" : loss.entity;
    const key = JSON.stringify([
      loss.sourceType,
      loss.sourceId,
      loss.code,
      detailCode,
    ]);
    if (rows.has(key)) continue;
    rows.set(key, {
      workspaceId: scope.workspaceId,
      importRunId: scope.importRunId,
      importChunkId: scope.importChunkId,
      sourceType: loss.sourceType,
      sourceId: loss.sourceId,
      code: loss.code,
      detailCode,
      sourceUrl: loss.sourceUrl ?? null,
    });
  }
  const values = [...rows.values()];
  for (let offset = 0; offset < values.length; offset += 500)
    await executor
      .insert(importLossTable)
      .values(values.slice(offset, offset + 500))
      .onConflictDoNothing();
}

/**
 * Download and store a committed chunk's attachments (outside any transaction) and add what could
 * not be stored to the chunk's loss report. Safe to call again: already-imported attachments are
 * recognised by their provenance row and skipped.
 */
export async function drainImportAttachmentJobs(
  allJobs: readonly ImportAttachmentJob[],
  options: { attachmentAuth?: ImportAttachmentAuthForRun } = {},
): Promise<{
  written: number;
  losses: ImportLoss[];
  retrying: number;
  /** Files left pending because imports are off. */
  deferred: number;
}> {
  // A replayed job that already settled (it left the chunk's pending ledger) is skipped before any
  // download, so a success can never be re-reported as a failure.
  const ledger = await pendingAttachmentKeysByChunk([
    ...new Set(allJobs.map((job) => job.chunkRowId)),
  ]);
  const jobs = allJobs.filter((job) => {
    const pending = ledger.get(job.chunkRowId);
    return pending === undefined || pending.has(importAttachmentJobKey(job));
  });
  if (!jobs.length) return { written: 0, losses: [], retrying: 0, deferred: 0 };
  let written = 0;
  const losses: ImportLoss[] = [];
  // Transient failures: kept in the pending ledger for another pass until the attempt limit.
  const retry: { job: ImportAttachmentJob; loss: ImportLoss }[] = [];
  const deferredKeys = new Set<string>();
  const failed = (job: ImportAttachmentJob): ImportLoss => ({
    code: "attachment_storage_unavailable",
    sourceType: job.sourceType,
    sourceId: job.sourceId,
    entity: "attachment",
    entitySourceId: job.attachment.sourceId,
    sourceUrl: job.attachment.url,
  });
  // Credentials are resolved per run at download time and never stored with the job.
  for (const runId of new Set(jobs.map((job) => job.runId))) {
    const runJobs = jobs.filter((job) => job.runId === runId);
    try {
      const auth = await (options.attachmentAuth ?? engineAttachmentAuth)(
        runId,
      ).catch(() => null);
      const outcome = await processImportAttachmentJobs(runJobs, { auth });
      written += outcome.written;
      losses.push(...outcome.losses);
      retry.push(...outcome.retry);
      for (const job of outcome.deferred)
        deferredKeys.add(importAttachmentJobKey(job));
    } catch (error) {
      if (error instanceof JobExecutionReservationLostError) throw error;
      retry.push(...runJobs.map((job) => ({ job, loss: failed(job) })));
    }
  }
  const retrying: ImportAttachmentJob[] = [];
  for (const { job, loss } of retry) {
    const attempts = (job.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTACHMENT_ATTEMPTS) losses.push(loss);
    else retrying.push({ ...job, attempts });
  }
  const retryKeys = new Set(retrying.map(importAttachmentJobKey));
  const lossKey = (loss: ImportLoss) =>
    importAttachmentJobKey({
      sourceType: loss.sourceType,
      sourceId: loss.sourceId,
      attachment: { sourceId: loss.entitySourceId ?? "" },
    });
  for (const chunkRowId of new Set(jobs.map((job) => job.chunkRowId))) {
    const chunkJobs = jobs.filter((job) => job.chunkRowId === chunkRowId);
    const keys = new Set(chunkJobs.map(importAttachmentJobKey));
    const chunkLosses = losses.filter((loss) => keys.has(lossKey(loss)));
    const first = chunkJobs[0];
    if (!first) continue;
    // The loss index is written in the same transaction that settles the ledger, so a failed index
    // write leaves the jobs pending and a replay recovers them.
    await settleChunkAttachments(
      first.runId,
      chunkRowId,
      chunkJobs.filter((job) => {
        const key = importAttachmentJobKey(job);
        return !retryKeys.has(key) && !deferredKeys.has(key);
      }),
      chunkLosses,
      retrying.filter((job) => job.chunkRowId === chunkRowId),
      (tx, accepted) =>
        insertImportLossRows(
          tx,
          {
            workspaceId: first.workspaceId,
            importRunId: first.runId,
            importChunkId: chunkRowId,
          },
          accepted,
        ),
    );
  }
  return {
    written,
    losses,
    retrying: retrying.length,
    deferred: deferredKeys.size,
  };
}

/**
 * Finish attachments a committed chunk planned but a crash, timeout or transient failure left
 * unprocessed. Idempotent: anything already stored is recognised by its provenance row and skipped.
 * Each pass bumps the attempt count of jobs that fail transiently, so at most
 * `MAX_ATTACHMENT_ATTEMPTS` passes run. The runner calls this before a run is marked completed.
 */
export async function resumePendingImportAttachments(
  runId: string,
  options: { attachmentAuth?: ImportAttachmentAuthForRun } = {},
) {
  let written = 0;
  const losses: ImportLoss[] = [];
  for (let pass = 0; pass < MAX_ATTACHMENT_ATTEMPTS; pass += 1) {
    const jobs = await listPendingImportAttachmentJobs(runId);
    if (!jobs.length) break;
    const result = await drainImportAttachmentJobs(jobs, options);
    written += result.written;
    losses.push(...result.losses);
    if (result.deferred) return { written, losses, deferred: true };
    if (!result.retrying) break;
  }
  return { written, losses, deferred: false };
}

/**
 * Re-insert into the `import_loss` index every loss the committed chunk reports hold. The chunk
 * report is the durable record; the insert is `onConflictDoNothing`, so this is safe to repeat and
 * heals a loss-index write that failed after the chunk report was saved.
 */
export async function reconcileImportLossIndex(runId: string) {
  const [run] = await db
    .select({ workspaceId: RUN.workspaceId })
    .from(RUN)
    .where(eq(RUN.id, runId))
    .limit(1);
  if (!run) return;
  const chunks = await db
    .select({ id: CHUNK.id, report: CHUNK.report })
    .from(CHUNK)
    .where(and(eq(CHUNK.importRunId, runId), eq(CHUNK.state, "committed")));
  for (const chunk of chunks) {
    const losses = Array.isArray(chunk.report.losses)
      ? (chunk.report.losses as ImportLoss[])
      : [];
    if (losses.length)
      await insertImportLossRows(
        db,
        {
          workspaceId: run.workspaceId,
          importRunId: runId,
          importChunkId: chunk.id,
        },
        losses,
      );
  }
}

export async function commitImportChunkRoute(
  c: Context,
  input: {
    runId: string;
    chunkId: string;
    expectedVersion: number;
    previewDigest: string;
    records: ImportRecord[];
  },
  requestApproval?: ImportApprovalRequest,
) {
  const actor = importActor(c);
  let result: Awaited<ReturnType<typeof commitImportChunk>>;
  try {
    result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ sourceConnectionId: RUN.sourceConnectionId })
        .from(RUN)
        .where(eq(RUN.id, input.runId))
        .limit(1);
      if (existing) assertRetainedChunkRun(existing);
      return commitImportChunk(tx, {
        actor,
        ...input,
        requestApproval,
        ip: clientIpForContext(c),
        userAgent: c.req.header("user-agent") ?? null,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error, "import_link_stable_source_key"))
      throw new HTTPException(409, {
        message: "An import source identity changed concurrently",
      });
    if (isUniqueViolation(error, "work_item_key_claim_pkey"))
      throw new HTTPException(409, {
        message: "A work item key was claimed concurrently",
      });
    throw error;
  }
  await publishCommittedImport(result);
  if (result.kind === "pending_approval") {
    if (result.auditFailure) {
      recordAuditWriteFailure("mutation");
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    }
    const { auditFailure: _auditFailure, ...safe } = result;
    return safe;
  }
  const {
    createdResults: _created,
    updateResults: _updated,
    attachmentJobs: _attachmentJobs,
    writerLosses: _writerLosses,
    auditFailure: _auditFailure,
    ...safe
  } = result;
  return safe;
}
