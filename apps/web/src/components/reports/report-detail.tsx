import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  LoadingStatus,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ChevronLeft, Download, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import { ErrorReference } from "@/components/errors/error-reference";
import PageTitle from "@/components/page-title";
import { SettingsAccessChecking } from "@/components/settings/settings-access";
import { exportReport, ReportsDisabledError } from "@/fetchers/report";
import { useReport, useReportCatalogue } from "@/hooks/queries/report";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { HttpError } from "@/lib/http-error";
import type { ReportSearch } from "@/lib/report-search";
import { routes } from "@/lib/routes";
import { ReportDiagnostics } from "./report-diagnostics";
import { ReportDrillDialog } from "./report-drill";
import { useExportAction } from "./report-export";
import { ReportFilters, reportOrganisationChoices } from "./report-filters";
import {
  ReportContextLine,
  ReportEmpty,
  ReportMetrics,
  ReportNotes,
  ReportVisual,
} from "./report-view";
import { ReportsFeatureGate } from "./reports-feature-gate";

/** Why a report did not load, in words: the feature is off, it is not yours, or the window is bad. */
export function ReportError({ error }: { error: unknown }) {
  const { t } = useTranslation();
  const status = error instanceof HttpError ? error.status : undefined;
  const key =
    error instanceof ReportsDisabledError
      ? "disabled"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "notFound"
          : status === 422
            ? "window"
            : "failed";
  return (
    <Alert variant={key === "disabled" ? "info" : "error"}>
      <AlertTitle>{t(`reports:errors.${key}.title`)}</AlertTitle>
      <AlertDescription>
        {t(`reports:errors.${key}.description`)}
      </AlertDescription>
      <ErrorReference error={error} />
    </Alert>
  );
}

/** `docs/screens.md` "Report detail": filters, chart, table, drill-down and export. */
export function ReportDetail(props: {
  reportKey: string;
  search: ReportSearch;
  onSearchChange: (next: ReportSearch) => void;
}) {
  const { t } = useTranslation();
  return (
    <ReportsFeatureGate
      title={t(`reports:catalogue.${props.reportKey}.title`, {
        defaultValue: props.reportKey,
      })}
    >
      <ReportDetailScreen {...props} />
    </ReportsFeatureGate>
  );
}

// Rendered once `feature.reports` is on, or its read failed and the APIs answer (the gate).
function ReportDetailScreen({
  reportKey,
  search,
  onSearchChange,
}: {
  reportKey: string;
  search: ReportSearch;
  onSearchChange: (next: ReportSearch) => void;
}) {
  const { t } = useTranslation();
  const { data: workspace } = useActiveWorkspace();
  const workspaceId = workspace?.id ?? "";
  const catalogue = useReportCatalogue(workspaceId);
  const permissions = useWorkspacePermission();
  const entry = catalogue.data?.data.find((report) => report.key === reportKey);
  const report = useReport(workspaceId, reportKey, search);
  const placeholderVisible = useDelayedPending(report.isLoading || !workspace, {
    releaseNow:
      Boolean(workspace) && report.isSuccess && report.data.empty !== null,
  });
  const [drilling, setDrilling] = useState<string | null>(search.drill ?? null);
  const exporting = useExportAction(() =>
    exportReport(workspaceId, reportKey, search),
  );
  if (!report.isError && (!workspace || report.isLoading || placeholderVisible))
    return <SettingsAccessChecking visible={placeholderVisible} />;
  if (report.error instanceof HttpError && report.error.status === 403)
    return <NoAccessPage />;
  const title = t(`reports:catalogue.${reportKey}.title`, {
    defaultValue: entry?.title ?? report.data?.title ?? reportKey,
  });
  return (
    <>
      <PageTitle title={title} />
      <div className="flex w-full min-w-0 flex-col gap-5 p-4 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <Link
              to={routes.reports.path}
              className="inline-flex items-center gap-1 rounded-sm text-muted-foreground text-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronLeft aria-hidden="true" className="size-4" />
              {t("reports:detail.back")}
            </Link>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-semibold text-xl/7 tracking-tight">
                {title}
              </h1>
              {report.data?.window.live ? (
                <Badge variant="outline">{t("reports:badges.live")}</Badge>
              ) : null}
            </div>
            <p className="max-w-2xl text-muted-foreground text-sm/5.5">
              {t(`reports:catalogue.${reportKey}.description`, {
                defaultValue: "",
              })}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={report.isFetching}
              onClick={() => void report.refetch()}
            >
              <RefreshCw aria-hidden="true" />
              {t("reports:detail.refresh")}
            </Button>
            {catalogue.data?.meta.canExport ? (
              <Button
                variant="outline"
                disabled={exporting.pending || !report.data}
                onClick={exporting.run}
              >
                <Download aria-hidden="true" />
                {t("reports:detail.export")}
              </Button>
            ) : null}
          </div>
        </div>
        {exporting.panel}
        <ReportFilters
          workspaceId={workspaceId}
          search={search}
          onChange={onSearchChange}
          live={report.data?.window.live ?? entry?.live ?? false}
          choices={report.data?.choices ?? []}
          organisations={reportOrganisationChoices(report.data)}
        />
        {!report.isError &&
        (report.isLoading || !workspace || placeholderVisible) ? (
          <LoadingStatus
            visible={placeholderVisible}
            label={t("common:empty.loading")}
          >
            <Skeleton
              className="h-48 w-full"
              style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            />
          </LoadingStatus>
        ) : report.isError || !report.data ? (
          <ReportError error={report.error} />
        ) : (
          <div className="space-y-4">
            <ReportContextLine report={report.data} />
            <ReportMetrics
              metrics={report.data.metrics}
              empty={report.data.empty !== null}
              reportKey={reportKey}
              onDrill={report.data.drill ? setDrilling : undefined}
            />
            <ReportNotes notes={report.data.notes} />
            <ReportDiagnostics
              diagnostics={report.data.diagnostics}
              canManageSlaPolicies={
                !permissions.isPermissionError &&
                !permissions.isCheckingPermissions &&
                permissions.canManageSlaPolicies()
              }
            />
            <ReportEmpty report={report.data} />
            <ReportVisual
              report={report.data}
              view={search.view}
              onViewChange={(view) =>
                onSearchChange({
                  ...search,
                  view: view === "chart" ? undefined : view,
                })
              }
              onDrill={(handle) => setDrilling(handle)}
            />
          </div>
        )}
      </div>
      {drilling ? (
        <ReportDrillDialog
          workspaceId={workspaceId}
          reportKey={reportKey}
          search={search}
          handle={drilling}
          onClose={() => setDrilling(null)}
        />
      ) : null}
    </>
  );
}
