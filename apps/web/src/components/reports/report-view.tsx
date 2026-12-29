import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@taskdesk/ui";
import { ArrowDown, ArrowUp, Minus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  ReportCell,
  ReportEnvelope,
  ReportMetric,
} from "@/fetchers/report";
import { formatDate, formatDateTime } from "@/lib/format";
import type { Translate } from "@/lib/i18n/translate";
import type { ReportSearch } from "@/lib/report-search";
import { ReportChart } from "./report-chart";
import { metricText } from "./report-format";
import { ReportTable } from "./report-table";

/**
 * `RP-9`: where the numbers came from, stated. Daily and cycle history have different snapshot
 * boundaries; any live metric components are named separately below.
 */
function boundaryText(report: ReportEnvelope, t: Translate): string {
  const snapshot = report.snapshot;
  if (!snapshot) {
    if (report.sources?.cycleSnapshot)
      return t(
        report.boundary === "mixed"
          ? "reports:context.cycleMixed"
          : "reports:context.cycleSnapshot",
      );
    if (report.boundary === "live") return t("reports:context.live");
    return t("reports:context.sourcesUnknown");
  }
  // `through` is the end of the last stored day: the day itself is the instant before it.
  const last = snapshot.through
    ? formatDate(new Date(new Date(snapshot.through).getTime() - 1), {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      })
    : "";
  const computed = snapshot.computedAt
    ? formatDateTime(snapshot.computedAt)
    : "";
  return t(
    report.boundary === "snapshot"
      ? "reports:context.snapshot"
      : "reports:context.mixed",
    { through: last, computed, count: snapshot.closedDays },
  );
}

function sourceSummary(report: ReportEnvelope, t: Translate): string {
  const sources = report.sources;
  if (!sources) return t("reports:context.sourcesUnknown");
  const historical: string[] = [];
  if (sources.metricSnapshot)
    historical.push(t("reports:context.dailySnapshots"));
  if (sources.cycleSnapshot)
    historical.push(t("reports:context.cycleSnapshots"));
  const live = sources.liveComponents.map((component) =>
    t(`reports:context.liveSource.${component}`, {
      defaultValue: t("reports:context.liveSource.other"),
    }),
  );
  if (historical.length && live.length)
    return t("reports:context.sourcesMixed", {
      historical: historical.join(", "),
      live: live.join(", "),
    });
  if (historical.length)
    return t("reports:context.sourcesHistorical", {
      historical: historical.join(", "),
    });
  if (live.length)
    return t("reports:context.sourcesLive", { live: live.join(", ") });
  return t("reports:context.sourcesUnknown");
}

/** `RP-3` and `RP-4`: whose numbers these are, over which window, and as of when. */
export function ReportContextLine({ report }: { report: ReportEnvelope }) {
  const { t } = useTranslation();
  const scope =
    report.scope.kind === "all"
      ? t("reports:context.scopeAll", { count: report.scope.projectCount })
      : t("reports:context.scopeReach", { count: report.scope.projectCount });
  const window = reportWindowText(report, t);
  return (
    <p
      className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs/4.5"
      data-testid="report-context"
    >
      <span>{scope}</span>
      <span aria-hidden="true"> · </span>
      <span>{window}</span>
      <span aria-hidden="true"> · </span>
      <span>
        {t("reports:context.asOf", { time: formatDateTime(report.asOf) })}
      </span>
      <span aria-hidden="true"> · </span>
      <span data-testid="report-boundary">{boundaryText(report, t)}</span>
      <span aria-hidden="true"> · </span>
      <span data-testid="report-sources">{sourceSummary(report, t)}</span>
    </p>
  );
}

/** The report's window in words: "Sep 21, 2026 to Oct 21, 2026 (30 days)", or live. */
export function reportWindowText(report: ReportEnvelope, t: Translate): string {
  const windowToDate = new Date(report.window.to);
  const isCustomExclusiveMidnight =
    report.window.preset === "custom" &&
    windowToDate.getUTCHours() === 0 &&
    windowToDate.getUTCMinutes() === 0 &&
    windowToDate.getUTCSeconds() === 0 &&
    windowToDate.getUTCMilliseconds() === 0;
  const windowTo = isCustomExclusiveMidnight
    ? new Date(windowToDate.getTime() - 1).toISOString()
    : report.window.to;
  return report.window.live
    ? t("reports:context.windowLive")
    : t("reports:context.window", {
        from: formatDate(report.window.from, {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        }),
        to: formatDate(windowTo, {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: report.window.preset === "custom" ? "UTC" : undefined,
        }),
        days: report.window.days,
      });
}

export function TrendLine({ metric }: { metric: ReportMetric }) {
  const { t } = useTranslation();
  if (!metric.trend) return null;
  if (metric.trend.status === "insufficient")
    return (
      <p className="text-muted-foreground text-xs">
        {t("reports:trend.insufficient")}
      </p>
    );
  const { direction, delta, previous } = metric.trend;
  const Icon =
    direction === "up" ? ArrowUp : direction === "down" ? ArrowDown : Minus;
  return (
    <p className="flex items-center gap-1 text-muted-foreground text-xs tabular-nums">
      <Icon aria-hidden="true" className="size-3.5" />
      {t(`reports:trend.${direction}`, {
        delta: Math.abs(delta),
        previous,
      })}
    </p>
  );
}

/** The drill handle behind a headline figure, for the figures the items API can list. */
function metricHandle(
  reportKey: string | undefined,
  metric: ReportMetric,
): string | null {
  if (typeof metric.value !== "number" || metric.value <= 0) return null;
  if (
    reportKey === "sla_attainment" &&
    ["on_track", "at_risk", "breached", "unassigned_sla"].includes(metric.key)
  )
    return `live:${metric.key}`;
  if (reportKey === "throughput" && metric.key === "raised") return "raised";
  return null;
}

/** One figure per metric, in the same words whether it is a number or a gap (`RP-1`). */
export function ReportMetrics({
  metrics,
  empty,
  reportKey,
  onDrill,
}: {
  metrics: ReportMetric[];
  empty: boolean;
  reportKey?: string | undefined;
  onDrill?: ((handle: string) => void) | undefined;
}) {
  const { t } = useTranslation();
  if (metrics.length === 0) return null;
  return (
    <div
      className={
        metrics.length === 3
          ? "grid gap-3 sm:grid-cols-3"
          : "grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      }
    >
      {metrics.map((metric) => {
        const name = t(`reports:metrics.${metric.key}`, {
          defaultValue: metric.label,
        });
        const handle = onDrill ? metricHandle(reportKey, metric) : null;
        return (
          <Card key={metric.key}>
            <CardContent className="space-y-1 p-4">
              <dl className="space-y-1">
                <dt className="text-muted-foreground text-sm">{name}</dt>
                {/* RP-1's "Not enough data" is a sentence, not a figure: body size. */}
                <dd
                  className={
                    metric.value === null
                      ? "text-muted-foreground text-sm"
                      : "font-semibold text-2xl tabular-nums"
                  }
                >
                  {empty && metric.value === 0 ? "—" : metricText(metric, t)}
                </dd>
              </dl>
              <TrendLine metric={metric} />
              {handle ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="-ms-2"
                  aria-label={t("reports:detail.drillMetric", { metric: name })}
                  onClick={() => onDrill?.(handle)}
                >
                  {t("reports:drill.open")}
                </Button>
              ) : null}
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}

export function ReportNotes({ notes }: { notes: string[] }) {
  const { t } = useTranslation();
  if (notes.length === 0) return null;
  return (
    <div className="space-y-2">
      {notes.map((note) => (
        <Alert key={note} variant="info">
          <AlertDescription>
            {t(`reports:notes.${note}`, { defaultValue: note })}
          </AlertDescription>
        </Alert>
      ))}
    </div>
  );
}

/** `RP-5`: "—" with an explanation and the count outside the window, never a chart of nothing. */
export function ReportEmpty({
  report,
  className,
}: {
  report: ReportEnvelope;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!report.empty) return null;
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyTitle>—</EmptyTitle>
        <EmptyDescription>
          {report.empty.reason === "no_data_in_window"
            ? t("reports:empty.noDataInWindow", {
                count: report.empty.outsideWindow,
              })
            : t("reports:empty.noData")}
        </EmptyDescription>
        {report.empty.excluded ? (
          <EmptyDescription>
            {t("reports:empty.excluded", {
              count: report.empty.excluded.count,
              reason: t(`reports:excluded.${report.empty.excluded.reason}`, {
                defaultValue: report.empty.excluded.reason,
              }),
            })}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
    </Empty>
  );
}

/** Single-series reports whose items API lists exactly what each bar draws. */
const EXACT_SINGLE_SERIES_DRILL = new Set([
  "cycle_time",
  "ageing",
  "stale_work",
]);

/**
 * The drill handle behind one chart mark, only when the items API lists exactly what it draws:
 * a throughput series and week, a workload open bar, or a bar of an allowlisted single-series
 * report. Every other mark does not drill.
 */
export function markDrillHandle(
  report: ReportEnvelope,
  categoryIndex: number,
  seriesKey: string,
): string | null {
  if (!report.drill || !report.chart) return null;
  const category = report.chart.categories[categoryIndex];
  if (report.key === "throughput")
    return (seriesKey === "completed" || seriesKey === "raised") && category
      ? `${seriesKey}:${category}`
      : null;
  const exact =
    report.key === "workload"
      ? seriesKey === "open"
      : EXACT_SINGLE_SERIES_DRILL.has(report.key) &&
        report.chart.series.length === 1;
  if (!exact) return null;
  const row = report.rows[categoryIndex];
  const first = report.columns[0]?.key;
  return typeof row?._drill === "string" &&
    first !== undefined &&
    String(row[first] ?? "") === category
    ? row._drill
    : null;
}

/**
 * The chart with its table equivalent below it (`RP-11`); the keyboard-reachable tabs can show the
 * table alone. A report with no chart is its table.
 */
export function ReportVisual({
  report,
  view,
  onViewChange,
  onDrill,
}: {
  report: ReportEnvelope;
  view: NonNullable<ReportSearch["view"]> | undefined;
  onViewChange?: (view: "chart" | "table") => void;
  onDrill?: (handle: string) => void;
}) {
  const { t } = useTranslation();
  if (report.empty) return null;
  const hasChart = report.chart !== null;
  const showing = hasChart ? (view ?? "chart") : "table";
  const drill = report.drill ? onDrill : undefined;
  // A throughput week counts two things, so its row opens each by name (the chart is pointer-only).
  const rowDrillActions =
    report.key === "throughput" && drill
      ? (row: Record<string, ReportCell>) => {
          const week = row._drill;
          if (typeof week !== "string") return [];
          return [
            {
              handle: `completed:${week}`,
              label: t("reports:drill.openCompleted"),
              ariaLabel: t("reports:drill.openCompletedFor", { week }),
            },
            {
              handle: `raised:${week}`,
              label: t("reports:drill.openRaised"),
              ariaLabel: t("reports:drill.openRaisedFor", { week }),
            },
          ];
        }
      : undefined;
  const table = (
    <Card>
      <CardContent className="min-w-0 p-0">
        <ReportTable
          columns={report.columns}
          rows={report.rows}
          label={t("reports:tableLabel", { title: report.title })}
          onDrill={drill}
          rowDrillActions={rowDrillActions}
        />
      </CardContent>
    </Card>
  );
  return (
    <div className="space-y-3">
      {hasChart && onViewChange ? (
        <Tabs
          value={showing}
          onValueChange={(value) =>
            onViewChange(value === "table" ? "table" : "chart")
          }
        >
          <TabsList className="bg-sidebar gap-2">
            <TabsTrigger value="chart">{t("reports:views.chart")}</TabsTrigger>
            <TabsTrigger value="table">{t("reports:views.table")}</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      {showing === "chart" && report.chart ? (
        <>
          <Card>
            <CardContent className="p-4">
              <ReportChart
                chart={report.chart}
                label={t("reports:chartLabel", { title: report.title })}
                getMarkHandle={(categoryIndex, series) =>
                  markDrillHandle(report, categoryIndex, series)
                }
                onMarkDrill={drill}
              />
            </CardContent>
          </Card>
          {report.rows.length > 0 ? (
            <div className="space-y-2">
              <h2 className="font-semibold text-base/6 tracking-tight">
                {t("reports:detail.breakdown")}
              </h2>
              {table}
            </div>
          ) : null}
        </>
      ) : (
        table
      )}
      {report.truncated ? (
        <p className="text-muted-foreground text-xs">
          {t("reports:truncated")}
        </p>
      ) : null}
    </div>
  );
}
