import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, sql } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { reportExportTable } from "../database/schema-p5-reports";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import {
  COST_TRACKING_FEATURE_KEY,
  trackingFeatureEnabled,
} from "../time-tracking/feature";
import { holdsAtProject } from "../time-tracking/http";
import { assertCallerHasCapability } from "../utils/require-workspace-capability";
import {
  cleanFilters,
  currentReportExecutor,
  reachPredicate,
  selectRows,
  withReportExecutor,
} from "./context";
import {
  type CustomQuery,
  customQuerySchema,
  customWindowInput,
  runCustomReport,
  validateCustomQuery,
} from "./custom";
import {
  EXPORT_MAX_ACTIVE_PER_PERSON,
  EXPORT_ROW_RETENTION_DAYS,
  EXPORT_STALE_RUNNING_MINUTES,
  EXPORT_TTL_HOURS,
} from "./export.logic";
import { workspaceFeatureEnabled } from "./feature";
import { reportFeatureScope } from "./feature-scope";
import { type ReportWindow, resolveWindow, type WindowInput } from "./logic";
import {
  type ReportEnvelope,
  reportCsvPreamble,
  reportCsvRows,
  reportToCsv,
} from "./present";
import { projectOverridesAllowRates } from "./rates";
import { reportByKey } from "./registry";
import { textArray } from "./reports/shared";
import { type ReportCaps, ReportFeatureDisabledError, runReport } from "./run";
import type { ReportFilters } from "./types";

/** What an export runs: a fixed report with its window, filters and options, or a tier 3 query. */
export type ExportSpec =
  | {
      kind: "report";
      key: string;
      window: WindowInput;
      filters: ReportFilters;
      options: Record<string, string | undefined>;
    }
  | {
      kind: "custom";
      name: string;
      query: CustomQuery;
      chartType: "bar" | "line" | "table" | "number";
    };

export class ExportRuleError extends Error {
  constructor(
    readonly code:
      | "unknown_report"
      | "invalid_window"
      | "window_too_long"
      | "window_order"
      | "unsupported_filter"
      | "unsupported_group"
      | "unsupported_aggregate"
      | "feature_disabled"
      | "forbidden"
      | "export_too_large"
      | "bad_spec",
  ) {
    super(code);
  }
}

function windowOf(input: WindowInput, now: Date): ReportWindow {
  const result = resolveWindow(input, now);
  if (!result.ok) throw new ExportRuleError(result.reason);
  return result.window;
}

export type RenderedExport = {
  envelope: ReportEnvelope;
  csv: string;
  filename: string;
  title: string;
  /** The CSV carries rate or cost columns: only a caller who may see rates may download it. */
  ratesIncluded: boolean;
};

/**
 * Runs the export's report for `identity` and renders its CSV. The synchronous route and the
 * background job both come through here, so reach, rate stripping (`stripRates`, TC-11) and the
 * CSV shape cannot differ between them.
 */
type RenderExportInput = {
  spec: ExportSpec;
  workspaceId: string;
  identity: ResolvedIdentity;
  caps: ReportCaps & { projectIds?: string[] };
  now: Date;
  exporting: boolean;
  executor?: Executor;
  exportPage?: { offset: number; limit: number };
};

export async function renderExport(
  input: RenderExportInput,
): Promise<RenderedExport> {
  const executor = input.executor ?? currentReportExecutor() ?? db;
  return withReportExecutor(executor, () =>
    renderExportInContext({ ...input, executor }),
  );
}

async function renderExportInContext(
  input: RenderExportInput & { executor: Executor },
): Promise<RenderedExport> {
  const { spec, now } = input;
  const day = now.toISOString().slice(0, 10);
  if (spec.kind === "report") {
    const def = reportByKey(spec.key);
    if (!def) throw new ExportRuleError("unknown_report");
    const envelope = await runReport({
      def,
      workspaceId: input.workspaceId,
      identity: input.identity,
      caps: input.caps,
      window: windowOf(spec.window, now),
      filters: spec.filters,
      options: spec.options,
      now,
      exporting: input.exporting,
      executor: input.executor,
      ...(input.exportPage ? { exportPage: input.exportPage } : {}),
    }).catch((error) => {
      if (error instanceof ReportFeatureDisabledError)
        throw new ExportRuleError("feature_disabled");
      throw error;
    });
    return {
      envelope,
      csv: reportToCsv(envelope),
      filename: `${def.key}-${day}.csv`,
      title: def.title,
      ratesIncluded: envelope.costVisible && def.rated === true,
    };
  }
  const problem = validateCustomQuery(spec.query);
  if (problem) throw new ExportRuleError(problem);
  const envelope = await runCustomReport({
    title: spec.name || "Custom report",
    query: spec.query,
    workspaceId: input.workspaceId,
    identity: input.identity,
    caps: input.caps,
    window: windowOf(customWindowInput(spec.query), now),
    chartType: spec.chartType,
    now,
    exporting: input.exporting,
    ...(input.exportPage ? { exportPage: input.exportPage } : {}),
  }).catch((error) => {
    if (error instanceof ReportFeatureDisabledError)
      throw new ExportRuleError("feature_disabled");
    throw error;
  });
  return {
    envelope,
    csv: reportToCsv(envelope),
    filename: `custom-report-${day}.csv`,
    title: envelope.title,
    ratesIncluded: false,
  };
}

// ---------------------------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------------------------

export class TooManyExportsError extends Error {}

export type ExportRow = typeof reportExportTable.$inferSelect;

/** Report rows held in the worker per page; each page is appended to the file as one chunk. */
export const EXPORT_CSV_PAGE_SIZE = 5000;

/**
 * Hard ceilings of one paged export (RP-10, P5-R2-02). A 500,000-row export completes (100 pages);
 * a report that never ends its pages, or a file above 1,000,000 rows or 512 MB, fails with
 * `export_too_large` instead of looping or filling the database. Mutable for tests only.
 */
export const exportLimits = {
  pageSize: EXPORT_CSV_PAGE_SIZE,
  maxPages: 200,
  maxRows: 1_000_000,
  maxBytes: 512 * 1024 * 1024,
};

/**
 * Queues an export. The per-person limit is checked and the row inserted under one advisory lock,
 * so two requests racing cannot both slip under the limit.
 */
export async function enqueueExport(input: {
  workspaceId: string;
  personId: string;
  userId: string;
  spec: ExportSpec;
  title: string;
  caps: ReportCaps;
  now: Date;
  audit: (tx: Executor, id: string) => Promise<void>;
}): Promise<ExportRow> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`report_export:${input.personId}`}))`,
    );
    const [active] = (
      await tx.execute<{
        n: string;
      }>(sql`SELECT count(*) AS n FROM report_export
        WHERE person_id = ${input.personId} AND status IN ('queued', 'running')`)
    ).rows;
    if (Number(active?.n ?? 0) >= EXPORT_MAX_ACTIVE_PER_PERSON)
      throw new TooManyExportsError();
    const [row] = await tx
      .insert(reportExportTable)
      .values({
        workspaceId: input.workspaceId,
        personId: input.personId,
        userId: input.userId,
        kind: input.spec.kind,
        reportKey: input.spec.kind === "report" ? input.spec.key : null,
        title: input.title,
        spec: input.spec as unknown as Record<string, unknown>,
        caps: input.caps,
        status: "queued",
        createdAt: input.now,
      })
      .returning();
    if (!row) throw new Error("export row was not written");
    await input.audit(tx, row.id);
    return row;
  });
}

export async function getExport(id: string): Promise<ExportRow | undefined> {
  const [row] = await db
    .select()
    .from(reportExportTable)
    .where(eq(reportExportTable.id, id))
    .limit(1);
  return row;
}

export async function listExports(
  workspaceId: string,
  personId: string,
  offset = 0,
): Promise<ExportRow[]> {
  const rows = await db
    .select()
    .from(reportExportTable)
    .where(
      and(
        eq(reportExportTable.workspaceId, workspaceId),
        eq(reportExportTable.personId, personId),
      ),
    )
    .orderBy(
      sql`${reportExportTable.createdAt} DESC`,
      sql`${reportExportTable.id} DESC`,
    )
    .offset(offset)
    .limit(20);
  return rows;
}

export async function recordDownload(id: string): Promise<void> {
  await db.execute(sql`UPDATE report_export
    SET download_count = download_count + 1, downloaded_at = COALESCE(downloaded_at, now())
    WHERE id = ${id}`);
}

/** Claims up to `limit` queued exports for this worker (`SKIP LOCKED`, so replicas never share one). */
export async function claimExports(limit: number): Promise<ExportRow[]> {
  const result = await db.execute<
    Record<string, unknown>
  >(sql`UPDATE report_export
    SET status = 'running', started_at = now()
    WHERE id IN (
      SELECT id FROM report_export WHERE status = 'queued'
      ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  const ids = result.rows.map((row) => String(row.id));
  const rows: ExportRow[] = [];
  for (const id of ids) {
    const row = await getExport(id);
    if (row) rows.push(row);
  }
  return rows;
}

async function failExport(id: string, code: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE report_export
      SET status = 'failed', error = ${code}, finished_at = now(), content = NULL
      WHERE id = ${id}`);
    await tx.execute(
      sql`DELETE FROM report_export_chunk WHERE export_id = ${id}`,
    );
  });
}

/**
 * What the requester can do right now, read without a request. Rates follow the same project rule
 * as the request (`callerCaps`, P5-R2-03): at the report's project filter when it has one, and
 * otherwise only while no project role override in the workspace removes them.
 */
export async function currentCaps(
  workspaceId: string,
  userId: string,
  identity: ResolvedIdentity,
  projectId: string | undefined,
): Promise<ReportCaps | null> {
  const holds = async (
    capability: Parameters<typeof assertCallerHasCapability>[2],
  ) => {
    try {
      await assertCallerHasCapability(workspaceId, userId, capability, {
        kind: "session",
      });
      return true;
    } catch {
      return false;
    }
  };
  if (!(await holds("report:export"))) return null;
  const [manageRates, readAnyTime] = await Promise.all([
    projectId === undefined
      ? holds("time_entry:manage_rates")
      : holdsAtProject(
          identity,
          "time_entry:manage_rates",
          workspaceId,
          projectId,
        ),
    holds("time_entry:read_any"),
  ]);
  return {
    readAll: false,
    showRates:
      manageRates &&
      (await trackingFeatureEnabled(COST_TRACKING_FEATURE_KEY, workspaceId)) &&
      (await projectOverridesAllowRates(identity, workspaceId, projectId)),
    readAnyTime,
  };
}

/**
 * R7-05: the projects an export covers, recorded on the row (inside the
 * `caps` jsonb, so no column is needed) when the file is rendered. Taken after the render, so
 * the list can only be a superset of what the CSV drew from.
 */
export async function coveredProjectIds(
  workspaceId: string,
  identity: ResolvedIdentity,
  executor: Executor,
  { projectId, organisationId }: ReportFilters = {},
): Promise<string[]> {
  const rows = await selectRows<{ id: string; organisation_id: string | null }>(
    sql`SELECT p.id, p.organisation_id
    FROM project p
    WHERE p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL
      AND ${reachPredicate(identity, false, executor)}`,
    executor,
  );
  return rows
    .filter(
      (row) =>
        (!projectId || row.id === projectId) &&
        (!organisationId || row.organisation_id === organisationId),
    )
    .map((row) => row.id);
}

/**
 * A file of SLA rows (a fixed SLA report or a custom `sla_event` query) records that it needs
 * `feature.sla` and the SLA-enabled projects it drew from (within its project and customer
 * filters), so a download can be refused once SLA is off for the workspace or for one of them.
 */
async function slaExportCoverage(
  spec: ExportSpec,
  workspaceId: string,
  identity: ResolvedIdentity,
  executor: Executor,
): Promise<{ requiredFeature?: "feature.sla"; slaProjectIds?: string[] }> {
  const feature =
    spec.kind === "custom"
      ? spec.query.entity === "sla_event"
        ? "feature.sla"
        : undefined
      : reportByKey(spec.key)?.feature;
  if (feature !== "feature.sla") return {};
  const scope = await reportFeatureScope(feature, workspaceId, executor);
  const reached = new Set(
    await coveredProjectIds(
      workspaceId,
      identity,
      executor,
      spec.kind === "custom"
        ? cleanFilters(spec.query.filter ?? {})
        : spec.filters,
    ),
  );
  return {
    requiredFeature: "feature.sla",
    slaProjectIds: Array.isArray(scope)
      ? scope.filter((id) => reached.has(id))
      : [],
  };
}

/** True when a stored SLA file's workspace or any project it covered has `feature.sla` off now. */
export async function exportFeatureLost(
  row: Pick<ExportRow, "caps" | "workspaceId">,
): Promise<boolean> {
  const stored = row.caps as {
    requiredFeature?: unknown;
    slaProjectIds?: unknown;
  };
  if (stored.requiredFeature === undefined) return false;
  if (
    stored.requiredFeature !== "feature.sla" ||
    !Array.isArray(stored.slaProjectIds) ||
    stored.slaProjectIds.some((id) => typeof id !== "string")
  )
    return true;
  const on = await reportFeatureScope("feature.sla", row.workspaceId);
  return (
    !Array.isArray(on) ||
    (stored.slaProjectIds as string[]).some((id) => !on.includes(id))
  );
}

/**
 * R7-05: true when the requester no longer reaches every project the stored file covered. A
 * file with no recorded coverage fails closed, including legacy read-all files.
 */
export async function exportReachLost(
  row: Pick<ExportRow, "caps" | "workspaceId">,
  identity: ResolvedIdentity,
): Promise<boolean> {
  const stored = row.caps as { readAll?: boolean; projectIds?: unknown };
  // Files created before project coverage was recorded cannot be proved safe.
  if (stored.readAll === true && !("projectIds" in stored)) return true;
  if (
    !Array.isArray(stored.projectIds) ||
    stored.projectIds.some((id) => typeof id !== "string")
  )
    return true;
  const ids = stored.projectIds as string[];
  if (ids.length === 0) return false;
  const [allowed] = await selectRows<{ n: string }>(sql`SELECT count(*) AS n
    FROM project p
    WHERE p.workspace_id = ${row.workspaceId} AND p.deleted_at IS NULL
      AND p.id = ANY(${textArray(ids)})
      AND (${reachPredicate(identity, false)})`);
  return Number(allowed?.n ?? 0) !== new Set(ids).size;
}

/**
 * Renders one claimed export. The requester is re-resolved and re-checked now (they may have lost
 * the capability, the membership or the feature since asking), and the caps used are the AND of what
 * they could see when they asked and what they can see now, so a later widening never leaks into an
 * older request and a revoked right never survives in the queue.
 */
export async function processExport(
  row: ExportRow,
): Promise<"ready" | "failed"> {
  try {
    if (!(await workspaceFeatureEnabled(row.workspaceId, "feature.reports"))) {
      await failExport(row.id, "feature_disabled");
      return "failed";
    }
    const identity = await resolveRequestIdentity({ userId: row.userId });
    const spec = row.spec as unknown as ExportSpec;
    const now =
      identity?.side === "staff"
        ? await currentCaps(
            row.workspaceId,
            row.userId,
            identity,
            spec.kind === "report" ? spec.filters?.projectId : undefined,
          )
        : null;
    if (identity?.side !== "staff" || !now) {
      await failExport(row.id, "forbidden");
      return "failed";
    }
    const asked = row.caps as unknown as ReportCaps;
    const caps: ReportCaps = {
      readAll: asked.readAll && now.readAll,
      showRates: asked.showRates && now.showRates,
      readAnyTime: asked.readAnyTime && now.readAnyTime,
    };
    if (spec.kind === "custom") {
      const parsed = customQuerySchema.safeParse(spec.query);
      if (!parsed.success) {
        await failExport(row.id, "bad_spec");
        return "failed";
      }
    }
    await db.transaction(
      async (tx) => {
        const def = spec.kind === "report" ? reportByKey(spec.key) : undefined;
        let filename = "report.csv";
        let ratesIncluded = false;
        let rowCount = 0;
        let byteSize = 0;
        let truncated = false;
        // A rerun of the same row (a released claim) starts its file again.
        await tx.execute(
          sql`DELETE FROM report_export_chunk WHERE export_id = ${row.id}`,
        );

        if (spec.kind === "custom" || def?.pagedExport) {
          const { pageSize } = exportLimits;
          let offset = 0;
          for (let page = 0; ; page += 1) {
            if (page >= exportLimits.maxPages)
              throw new ExportRuleError("export_too_large");
            const rendered = await renderExport({
              spec,
              workspaceId: row.workspaceId,
              identity,
              caps,
              now: row.createdAt,
              exporting: true,
              executor: tx,
              exportPage: { offset, limit: pageSize },
            });
            filename = rendered.filename;
            ratesIncluded = rendered.ratesIncluded;
            const chunk = `${page === 0 ? reportCsvPreamble(rendered.envelope) : ""}${reportCsvRows(rendered.envelope)}`;
            rowCount += rendered.envelope.rows.length;
            byteSize += Buffer.byteLength(chunk);
            if (
              rowCount > exportLimits.maxRows ||
              byteSize > exportLimits.maxBytes
            )
              throw new ExportRuleError("export_too_large");
            // Append-only (P5-R2-04): each page is its own row, nothing written before is rewritten.
            await appendExportChunk(tx, row.id, page, chunk);
            if (rendered.envelope.rows.length < pageSize) break;
            offset += pageSize;
          }
        } else {
          const rendered = await renderExport({
            spec,
            workspaceId: row.workspaceId,
            identity,
            caps,
            now: row.createdAt,
            exporting: true,
            executor: tx,
          });
          filename = rendered.filename;
          ratesIncluded = rendered.ratesIncluded;
          rowCount = rendered.envelope.rows.length;
          byteSize = Buffer.byteLength(rendered.csv);
          truncated = rendered.envelope.truncated;
          if (byteSize > exportLimits.maxBytes)
            throw new ExportRuleError("export_too_large");
          await appendExportChunk(tx, row.id, 0, rendered.csv);
        }

        const stored = {
          ...caps,
          ...(caps.readAll
            ? {}
            : {
                projectIds: await coveredProjectIds(
                  row.workspaceId,
                  identity,
                  tx,
                ),
              }),
          ...(await slaExportCoverage(spec, row.workspaceId, identity, tx)),
        };
        const finished = await tx.execute<{
          id: string;
        }>(sql`UPDATE report_export
          SET status = 'ready', filename = ${filename}, row_count = ${rowCount},
            byte_size = ${byteSize}, truncated = ${truncated}, rates_included = ${ratesIncluded},
            caps = ${JSON.stringify(stored)}::jsonb, content = NULL,
            finished_at = now(), expires_at = now() + ${`${EXPORT_TTL_HOURS} hours`}::interval, error = NULL
          WHERE id = ${row.id} AND status = 'running'
          RETURNING id`);
        // Abandoned meanwhile (worker_lost): roll the chunks back with it.
        if (finished.rows.length === 0)
          throw new Error("report export row is no longer running");
      },
      { isolationLevel: "repeatable read" },
    );
    return "ready";
  } catch (error) {
    const code =
      error instanceof ExportRuleError ? error.code : "export_failed";
    if (code === "export_failed") console.error("report export failed", error);
    await failExport(row.id, code);
    return "failed";
  }
}

async function appendExportChunk(
  executor: Executor,
  exportId: string,
  seq: number,
  chunk: string,
) {
  await executor.execute(sql`INSERT INTO report_export_chunk (export_id, seq, content)
    VALUES (${exportId}, ${seq}, ${chunk})`);
}

/**
 * The stored file of a ready export, chunk by chunk in `seq` order (one chunk in memory at a
 * time). A file written before 0208 is still the single `content` value.
 */
export function exportCsvStream(
  row: Pick<ExportRow, "id" | "content">,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  if (row.content !== null) {
    const legacy = row.content;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(legacy));
        controller.close();
      },
    });
  }
  let next = 0;
  return new ReadableStream({
    async pull(controller) {
      const result = await db.execute<{ seq: number; content: string }>(
        sql`SELECT seq, content FROM report_export_chunk
          WHERE export_id = ${row.id} AND seq >= ${next}
          ORDER BY seq LIMIT 1`,
      );
      const chunk = result.rows[0];
      if (!chunk) {
        controller.close();
        return;
      }
      next = Number(chunk.seq) + 1;
      controller.enqueue(encoder.encode(chunk.content));
    },
  });
}

/**
 * Housekeeping: a ready export past `expires_at` loses its content and becomes `expired`; a run
 * abandoned by a stopped worker becomes `failed`; a long-finished row is deleted. Only the rows of
 * the export queue are touched: the exported data is derivative, so legal holds do not apply.
 */
export async function expireExports(now: Date = new Date()): Promise<void> {
  await db.execute(sql`UPDATE report_export SET status = 'expired', content = NULL
    WHERE status = 'ready' AND expires_at < ${now.toISOString()}::timestamptz`);
  await db.execute(sql`UPDATE report_export
    SET status = 'failed', error = 'worker_lost', finished_at = now(), content = NULL
    WHERE status = 'running'
      AND started_at < ${now.toISOString()}::timestamptz - ${`${EXPORT_STALE_RUNNING_MINUTES} minutes`}::interval`);
  // An expired or failed export keeps its metadata row, never its file.
  await db.execute(sql`DELETE FROM report_export_chunk c
    USING report_export e
    WHERE e.id = c.export_id AND e.status IN ('expired', 'failed')`);
  await db.execute(sql`DELETE FROM report_export
    WHERE status IN ('expired', 'failed')
      AND created_at < ${now.toISOString()}::timestamptz - ${`${EXPORT_ROW_RETENTION_DAYS} days`}::interval`);
}
