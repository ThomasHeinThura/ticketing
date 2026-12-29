import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { schema } from "../database";
import type { Transaction } from "../database/executor";
import { importLossTable } from "../database/schema-imports";
import { lockImportRunWorkspaceShare } from "./repository";

const RUN = schema.importRunTable;
const CHUNK = schema.importChunkTable;
const LINK = schema.importRecordLinkTable;

/**
 * Every run column the records-finish lifecycle reads, and nothing else. Selecting explicit
 * columns (rather than the full row, whose engine jsonb columns are `Record<string, unknown>`)
 * keeps the exported row shape fully resolvable, which `check:queries` requires of repositories.
 */
const FINISH_RUN_COLUMNS = {
  id: RUN.id,
  workspaceId: RUN.workspaceId,
  projectId: RUN.projectId,
  pluginId: RUN.pluginId,
  sourceRef: RUN.sourceRef,
  profileId: RUN.profileId,
  state: RUN.state,
  stats: RUN.stats,
  log: RUN.log,
  version: RUN.version,
  nextCursor: RUN.nextCursor,
  lastCommittedChunk: RUN.lastCommittedChunk,
  sourceConnectionId: RUN.sourceConnectionId,
  createdAt: RUN.createdAt,
  updatedAt: RUN.updatedAt,
} as const;

/** Identity links of one source system, for the informational title-collision preview warning. */
export async function listImportCollisionSourceLinks(
  tx: Transaction,
  scope: {
    workspaceId: string;
    pluginId: string;
    sourceRef: string;
    sourceIds: string[];
  },
) {
  if (!scope.sourceIds.length) return [];
  return tx
    .select({
      sourceType: LINK.sourceType,
      sourceId: LINK.sourceId,
      targetId: LINK.targetId,
    })
    .from(LINK)
    .where(
      and(
        eq(LINK.workspaceId, scope.workspaceId),
        eq(LINK.pluginId, scope.pluginId),
        eq(LINK.sourceRef, scope.sourceRef),
        eq(LINK.targetType, "work_item"),
        inArray(LINK.sourceId, scope.sourceIds),
      ),
    );
}

/**
 * Live work-item rows in one project whose normalized title is one of `normalizedKeys`. The
 * SQL-side normalization (NFKC, trim, whitespace collapse, lower) is the informational JS
 * normalization's prefilter; exact equality is re-checked in JS afterwards.
 */
export async function listNormalizedTitleTargetRows(
  tx: Transaction,
  projectId: string,
  normalizedKeys: string[],
) {
  if (!normalizedKeys.length) return [];
  const normalizedTitleSql = sql`lower(btrim(regexp_replace(normalize(${schema.workItemTable.title}, NFKC), '[[:space:]]+', ' ', 'g')))`;
  return tx
    .select({ id: schema.workItemTable.id, title: schema.workItemTable.title })
    .from(schema.workItemTable)
    .where(
      and(
        eq(schema.workItemTable.projectId, projectId),
        isNull(schema.workItemTable.deletedAt),
        isNull(schema.workItemTable.archivedAt),
        inArray(normalizedTitleSql, normalizedKeys),
      ),
    );
}

export async function shareImportRunById(tx: Transaction, runId: string) {
  const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
  const [run] = await tx
    .select(FINISH_RUN_COLUMNS)
    .from(RUN)
    .where(eq(RUN.id, runId))
    .for("share")
    .limit(1);
  return run?.workspaceId === workspaceId ? run : null;
}

export async function lockImportRunById(tx: Transaction, runId: string) {
  const workspaceId = await lockImportRunWorkspaceShare(tx, runId);
  const [run] = await tx
    .select(FINISH_RUN_COLUMNS)
    .from(RUN)
    .where(eq(RUN.id, runId))
    .for("update")
    .limit(1);
  return run?.workspaceId === workspaceId ? run : null;
}

/** Committed chunks' not-yet-resolved attachment ledger entries, counted in SQL. */
export async function countPendingAttachmentLedgers(
  tx: Transaction,
  runId: string,
) {
  const chunks = await tx
    .select({
      pending: sql<number>`case when jsonb_typeof(${CHUNK.report}->'pendingAttachments') = 'array' then jsonb_array_length(${CHUNK.report}->'pendingAttachments') else 0 end`,
    })
    .from(CHUNK)
    .where(and(eq(CHUNK.importRunId, runId), eq(CHUNK.state, "committed")));
  return chunks.reduce((total, row) => total + Number(row.pending ?? 0), 0);
}

export async function countCommittedImportChunks(
  tx: Transaction,
  runId: string,
) {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(CHUNK)
    .where(and(eq(CHUNK.importRunId, runId), eq(CHUNK.state, "committed")));
  return row?.count ?? 0;
}

/** Per-fixed-code loss totals of one run, sorted by code for a deterministic audit payload. */
export async function importRunLossTotals(tx: Transaction, runId: string) {
  const rows = await tx
    .select({
      code: importLossTable.code,
      count: sql<number>`count(*)::int`,
    })
    .from(importLossTable)
    .where(eq(importLossTable.importRunId, runId))
    .groupBy(importLossTable.code);
  return Object.fromEntries(
    rows
      .map((row) => [row.code, Number(row.count)] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
}

/**
 * A chunk whose unexpired preview or live pending approval can still execute. A denied,
 * cancelled, expired, invalidated, missing or otherwise terminal approval leaves no executable
 * work behind, so it must not keep the run unfinished forever.
 */
export async function findUnresolvedFinishChunk(
  tx: Transaction,
  runId: string,
) {
  const [chunk] = await tx
    .select({ id: CHUNK.id })
    .from(CHUNK)
    .leftJoin(
      schema.pendingActionTable,
      eq(CHUNK.pendingActionId, schema.pendingActionTable.id),
    )
    .where(
      and(
        eq(CHUNK.importRunId, runId),
        or(
          and(
            eq(CHUNK.state, "pending_approval"),
            eq(schema.pendingActionTable.state, "pending"),
            gt(schema.pendingActionTable.expiresAt, sql`clock_timestamp()`),
          ),
          and(
            eq(CHUNK.state, "previewed"),
            gt(CHUNK.expiresAt, sql`clock_timestamp()`),
          ),
        ),
      ),
    )
    .limit(1);
  return chunk ?? null;
}

/** One provenance row owned by this run and project still carrying unresolved deferred links. */
export async function findDeferredImportProvenance(
  tx: Transaction,
  scope: {
    workspaceId: string;
    pluginId: string;
    sourceRef: string;
    importRunId: string;
    projectId: string;
  },
) {
  const [row] = await tx
    .select({ id: schema.importProvenanceTable.id })
    .from(schema.importProvenanceTable)
    .where(
      and(
        eq(schema.importProvenanceTable.workspaceId, scope.workspaceId),
        eq(schema.importProvenanceTable.pluginId, scope.pluginId),
        eq(schema.importProvenanceTable.system, scope.sourceRef),
        eq(schema.importProvenanceTable.importRunId, scope.importRunId),
        eq(schema.importProvenanceTable.projectId, scope.projectId),
        eq(schema.importProvenanceTable.entityType, "work_item"),
        isNotNull(schema.importProvenanceTable.deferredLinks),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The terminal compare-and-swap: only a still-`running` run at exactly `expectedVersion` becomes
 * `completed`, so a concurrent commit either finishes first (and is then refused by the state
 * check) or loses this race and rolls back.
 */
export async function completeRecordsImportRun(
  tx: Transaction,
  input: {
    runId: string;
    expectedVersion: number;
    version: number;
    log: Array<{ code: string; at: string; chunkId?: string }>;
    now: Date;
  },
) {
  const [finished] = await tx
    .update(RUN)
    .set({
      state: "completed",
      version: input.version,
      dryRunDigest: null,
      dryRunExpiresAt: null,
      log: input.log,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(RUN.id, input.runId),
        eq(RUN.version, input.expectedVersion),
        eq(RUN.state, "running"),
      ),
    )
    .returning(FINISH_RUN_COLUMNS);
  return finished ?? null;
}
