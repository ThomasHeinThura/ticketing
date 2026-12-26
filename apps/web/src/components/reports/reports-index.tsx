import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  LoadingStatus,
  PageContainer,
  PageHeader,
  Skeleton,
  ToggleGroup,
  ToggleGroupItem,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  BookOpen,
  Briefcase,
  Building2,
  ChevronRight,
  Clock,
  LayoutDashboard,
  Plus,
  Repeat,
  ShieldCheck,
  Truck,
  Users,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import type { ReportCatalogueEntry } from "@/fetchers/report";
import { getSavedViews } from "@/fetchers/saved-views";
import { useReport, useReportCatalogue } from "@/hooks/queries/report";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { HttpError } from "@/lib/http-error";
import {
  REPORT_CATEGORIES,
  type ReportCategoryChoice,
  type ReportsIndexSearch,
} from "@/lib/report-search";
import { routes } from "@/lib/routes";
import { savedViewKeys } from "@/lib/saved-view-keys";
import { ReportError } from "./report-detail";
import { ReportDiagnostics } from "./report-diagnostics";
import { metricText } from "./report-format";
import { TrendLine } from "./report-view";
import { ReportsFeatureGate } from "./reports-feature-gate";

/** The headline numbers: four reports, each a link to its own screen. */
const KPIS = [
  { report: "sla_attainment", metric: "attainment" },
  { report: "throughput", metric: "completed" },
  { report: "at_risk_now", metric: "at_risk" },
  { report: "ageing", metric: "over_30" },
] as const;

const CATEGORY_ICONS: Record<ReportCategoryChoice, typeof Clock> = {
  promises: ShieldCheck,
  customers: Building2,
  delivery: Truck,
  people: Users,
  leadership: Briefcase,
  agile: Repeat,
  time: Clock,
  knowledge: BookOpen,
};

/** The hover edge and focus ring shared by every clickable card on this screen. */
const CARD_LINK_CLASS =
  "group block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const CARD_HOVER_CLASS =
  "h-full transition-colors group-hover:border-foreground/20";

function Kpi({
  report,
  metric,
  available,
  result,
}: {
  report: string;
  metric: string;
  available: boolean;
  result: ReturnType<typeof useReport>;
}) {
  const { t } = useTranslation();
  const found = result.data?.metrics.find((entry) => entry.key === metric);
  const placeholderVisible = useDelayedPending(result.isLoading, {
    releaseNow: result.isSuccess && (!found || result.data.empty !== null),
  });
  // A report that is switched off is not asked for (the API would answer 409).
  if (!available)
    return (
      <Card className="h-full">
        <CardContent className="space-y-2 p-4">
          <p className="text-muted-foreground text-sm">
            {t(`reports:metrics.${metric}`, { defaultValue: metric })}
          </p>
          <Badge variant="secondary">{t("reports:badges.featureOff")}</Badge>
          <p className="text-muted-foreground text-xs">
            {t(`reports:catalogue.${report}.title`)}
          </p>
        </CardContent>
      </Card>
    );
  return (
    <Link
      to={routes.reportDetail.path}
      params={{ key: report }}
      className={CARD_LINK_CLASS}
    >
      <Card className={CARD_HOVER_CLASS}>
        <CardContent className="space-y-1 p-4">
          <div className="flex items-start justify-between gap-2">
            <p className="text-muted-foreground text-sm">
              {t(`reports:metrics.${metric}`, {
                defaultValue: found?.label ?? metric,
              })}
            </p>
            {result.data?.window ? (
              <Badge variant="outline" size="sm" className="tabular-nums">
                {result.data.window.live
                  ? t("reports:badges.live")
                  : t("reports:index.windowDays", {
                      days: result.data.window.days,
                    })}
              </Badge>
            ) : null}
          </div>
          {!result.isError && (result.isLoading || placeholderVisible) ? (
            <LoadingStatus
              visible={placeholderVisible}
              label={t("common:empty.loading")}
            >
              <Skeleton
                className="h-8 w-20"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            </LoadingStatus>
          ) : found?.value === null ? (
            // RP-1's sentence is body copy, not a figure, so the tile keeps its size.
            <p className="text-muted-foreground text-sm">
              {metricText(found, t)}
            </p>
          ) : found ? (
            <p className="font-semibold text-2xl tabular-nums">
              {result.data?.empty && found.value === 0
                ? "—"
                : metricText(found, t)}
            </p>
          ) : (
            <p className="text-muted-foreground text-2xl">—</p>
          )}
          {found?.trend ? <TrendLine metric={found} /> : null}
          <p className="text-muted-foreground text-xs">
            {result.data
              ? result.data.scope.kind === "all"
                ? t("reports:context.scopeAll", {
                    count: result.data.scope.projectCount,
                  })
                : t("reports:context.scopeReach", {
                    count: result.data.scope.projectCount,
                  })
              : t(`reports:catalogue.${report}.title`)}
          </p>
        </CardContent>
      </Card>
    </Link>
  );
}

/** A tile that reads its own report; the SLA one shares the screen's read instead. */
function FetchedKpi({
  workspaceId,
  ...props
}: {
  workspaceId: string;
  report: string;
  metric: string;
  available: boolean;
}) {
  const result = useReport(workspaceId, props.report, {}, props.available);
  return <Kpi {...props} result={result} />;
}

function ReportCard({ entry }: { entry: ReportCatalogueEntry }) {
  const { t } = useTranslation();
  const title = t(`reports:catalogue.${entry.key}.title`, {
    defaultValue: entry.title,
  });
  const body = (
    <Card className={entry.available ? CARD_HOVER_CLASS : "h-full opacity-70"}>
      <CardHeader>
        <CardTitle className="flex items-center justify-between gap-2 text-base">
          {title}
          <span className="ms-auto flex shrink-0 items-center gap-2">
            {entry.live ? (
              <Badge variant="outline">{t("reports:badges.live")}</Badge>
            ) : null}
            {entry.available ? (
              <ChevronRight
                aria-hidden="true"
                className="size-4 text-muted-foreground rtl:rotate-180"
              />
            ) : (
              <Badge variant="secondary">
                {t("reports:badges.featureOff")}
              </Badge>
            )}
          </span>
        </CardTitle>
        <CardDescription>
          {t(`reports:catalogue.${entry.key}.description`, {
            defaultValue: "",
          })}
        </CardDescription>
      </CardHeader>
    </Card>
  );
  return entry.available ? (
    <Link
      to={routes.reportDetail.path}
      params={{ key: entry.key }}
      className={CARD_LINK_CLASS}
    >
      {body}
    </Link>
  ) : (
    body
  );
}

/**
 * `docs/screens.md` "Reports index": a directory, not a dashboard. Category chips, a KPI strip, the
 * fixed reports of tier 1, and the saved table and chart reports of tiers 2 and 3.
 */
export function ReportsIndex(props: {
  search: ReportsIndexSearch;
  onSearchChange: (next: ReportsIndexSearch) => void;
}) {
  const { t } = useTranslation();
  return (
    <ReportsFeatureGate title={t("reports:index.title")}>
      <ReportsIndexScreen {...props} />
    </ReportsFeatureGate>
  );
}

// Rendered once `feature.reports` is on, or its read failed and the APIs answer (the gate).
function ReportsIndexScreen({
  search,
  onSearchChange,
}: {
  search: ReportsIndexSearch;
  onSearchChange: (next: ReportsIndexSearch) => void;
}) {
  const { t } = useTranslation();
  const { data: workspace } = useActiveWorkspace();
  const { user } = useAuth();
  const workspaceId = workspace?.id ?? "";
  // A saved custom report is a saved view: only offered to a role that may create one.
  const permissions = useWorkspacePermission();
  const canCreateReport =
    !permissions.isPermissionError && permissions.canCreateSavedViews();
  const catalogue = useReportCatalogue(workspaceId);
  const isAvailable = (key: string) =>
    catalogue.data?.data.find((entry) => entry.key === key)?.available ?? false;
  const slaAvailable = isAvailable("sla_attainment");
  // Also the SLA tile's read: its diagnostics say why the numbers are partial.
  const slaReport = useReport(workspaceId, "sla_attainment", {}, slaAvailable);
  const views = useQuery({
    queryKey: savedViewKeys.list(workspaceId, user?.id),
    queryFn: () => getSavedViews(workspaceId),
    enabled: Boolean(workspaceId && catalogue.data),
  });
  const saved = (views.data ?? []).filter(
    (view) => view.layout === "table" || view.layout === "chart",
  );
  const category = search.category;
  const permissionsPending = Boolean(
    workspace &&
      !permissions.isPermissionError &&
      !permissions.isPermissionCheckPaused &&
      (permissions.isActiveMemberLoading || permissions.isCheckingPermissions),
  );
  const pending = !workspace || catalogue.isLoading || permissionsPending;
  const cataloguePlaceholder = useDelayedPending(pending, {
    releaseNow:
      !pending &&
      catalogue.isSuccess &&
      (views.isError || catalogue.data.data.length === 0),
  });
  const viewsPlaceholder = useDelayedPending(views.isLoading, {
    releaseNow: views.isSuccess && saved.length === 0,
  });
  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button
        variant="outline"
        render={<Link to={routes.agentDashboard.path} />}
      >
        <LayoutDashboard aria-hidden="true" />
        {t("reports:index.dashboards")}
      </Button>
      {canCreateReport ? (
        <Button render={<Link to={routes.reportBuilder.path} />}>
          <Plus aria-hidden="true" />
          {t("reports:index.newCustom")}
        </Button>
      ) : null}
    </div>
  );
  if (catalogue.error instanceof HttpError && catalogue.error.status === 403)
    return <NoAccessPage />;
  const loading = Boolean(pending || catalogue.isError || cataloguePlaceholder);
  const categories = REPORT_CATEGORIES.filter((candidate) =>
    catalogue.data?.data.some((entry) => entry.category === candidate),
  );
  return (
    <>
      <PageTitle title={t("reports:index.title")} />
      <PageContainer>
        <PageHeader
          title={t("reports:index.title")}
          description={t("reports:index.description")}
          actions={loading ? undefined : actions}
        />
        {loading ? (
          catalogue.isError ? (
            <div className="space-y-3">
              <ReportError error={catalogue.error} />
              <Button
                className="w-fit"
                onClick={() => void catalogue.refetch()}
              >
                {t("common:actions.retry")}
              </Button>
            </div>
          ) : (
            <LoadingStatus
              visible={cataloguePlaceholder}
              label={t("common:pageLoading")}
            >
              <div className="space-y-6">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {KPIS.map((kpi) => (
                    <Skeleton key={kpi.report} className="h-24 w-full" />
                  ))}
                </div>
                <Skeleton className="h-48 w-full" />
              </div>
            </LoadingStatus>
          )
        ) : null}
        {!loading && (catalogue.isError || !catalogue.data) ? (
          <ReportError error={catalogue.error} />
        ) : null}
        {!loading && catalogue.data ? (
          catalogue.isError || !catalogue.data ? (
            <ReportError error={catalogue.error} />
          ) : (
            <>
              <section
                aria-label={t("reports:index.kpis")}
                className="space-y-3"
              >
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {KPIS.map((kpi) =>
                    kpi.report === "sla_attainment" ? (
                      <Kpi
                        key={kpi.report}
                        report={kpi.report}
                        metric={kpi.metric}
                        available={slaAvailable}
                        result={slaReport}
                      />
                    ) : (
                      <FetchedKpi
                        key={kpi.report}
                        workspaceId={workspaceId}
                        report={kpi.report}
                        metric={kpi.metric}
                        available={isAvailable(kpi.report)}
                      />
                    ),
                  )}
                </div>
                <ReportDiagnostics
                  diagnostics={
                    slaAvailable ? slaReport.data?.diagnostics : undefined
                  }
                  compact
                  canManageSlaPolicies={
                    !permissions.isPermissionError &&
                    !permissions.isCheckingPermissions &&
                    permissions.canManageSlaPolicies()
                  }
                />
              </section>
              <ToggleGroup
                aria-label={t("reports:index.categories")}
                value={[category ?? "all"]}
                onValueChange={(values) => {
                  const next = values[values.length - 1];
                  if (!next) return;
                  onSearchChange(
                    next === "all"
                      ? {}
                      : {
                          category: REPORT_CATEGORIES.find(
                            (candidate) => candidate === next,
                          ),
                        },
                  );
                }}
                className="flex-wrap"
              >
                <ToggleGroupItem value="all">
                  {t("reports:categories.all")}
                </ToggleGroupItem>
                {categories.map((candidate) => (
                  <ToggleGroupItem key={candidate} value={candidate}>
                    {t(`reports:categories.${candidate}`)}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              {categories
                .filter((candidate) => !category || candidate === category)
                .map((candidate) => {
                  const Icon = CATEGORY_ICONS[candidate];
                  const entries = (catalogue.data?.data ?? []).filter(
                    (entry) => entry.category === candidate,
                  );
                  return (
                    <section
                      key={candidate}
                      className="space-y-3"
                      aria-label={t(`reports:categories.${candidate}`)}
                    >
                      <div className="flex items-center gap-2">
                        <Icon
                          aria-hidden="true"
                          className="size-4 text-muted-foreground"
                        />
                        <h2 className="font-medium text-lg">
                          {t(`reports:categories.${candidate}`)}
                        </h2>
                        <Badge variant="secondary" className="tabular-nums">
                          {entries.length}
                        </Badge>
                      </div>
                      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                        {entries.map((entry) => (
                          <ReportCard key={entry.key} entry={entry} />
                        ))}
                      </div>
                    </section>
                  );
                })}
              <section
                className="space-y-3"
                aria-label={t("reports:index.saved")}
              >
                <div className="space-y-1">
                  <h2 className="font-medium text-lg">
                    {t("reports:index.saved")}
                  </h2>
                  <p className="text-muted-foreground text-sm">
                    {t("reports:index.savedDescription")}
                  </p>
                </div>
                {!views.isError && (views.isLoading || viewsPlaceholder) ? (
                  <LoadingStatus
                    visible={viewsPlaceholder}
                    label={t("common:empty.loading")}
                  >
                    <Skeleton
                      className="h-16 w-full"
                      style={{
                        visibility: viewsPlaceholder ? "visible" : "hidden",
                      }}
                    />
                  </LoadingStatus>
                ) : views.isError ? (
                  <ReportError error={views.error} />
                ) : saved.length === 0 ? (
                  <Alert variant="info">
                    <AlertDescription>
                      {t("reports:index.savedEmpty")}
                    </AlertDescription>
                  </Alert>
                ) : (
                  <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {saved.map((view) => (
                      <Link
                        key={view.id}
                        to={
                          view.layout === "chart"
                            ? routes.reportBuilder.path
                            : routes.savedView.path
                        }
                        {...(view.layout === "chart"
                          ? { search: { view: view.id } }
                          : { params: { id: view.id } })}
                        className={CARD_LINK_CLASS}
                      >
                        <Card className={CARD_HOVER_CLASS}>
                          <CardHeader>
                            <CardTitle className="flex items-center justify-between gap-2 text-base">
                              {view.name}
                              <span className="ms-auto flex shrink-0 items-center gap-2">
                                <Badge variant="outline">
                                  {t(`reports:tiers.${view.layout}`)}
                                </Badge>
                                <ChevronRight
                                  aria-hidden="true"
                                  className="size-4 text-muted-foreground rtl:rotate-180"
                                />
                              </span>
                            </CardTitle>
                          </CardHeader>
                        </Card>
                      </Link>
                    ))}
                  </div>
                )}
              </section>
            </>
          )
        ) : null}
      </PageContainer>
    </>
  );
}
