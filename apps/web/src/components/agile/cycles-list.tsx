import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import { ManagedServiceUnusedNotice } from "@/components/project/managed-service-unused-notice";
import {
  FeatureDisabledError,
  getCycles,
  type Velocity,
} from "@/fetchers/agile";
import useProjectByKey from "@/hooks/queries/agile/use-project-by-key";
import { useProjectFeatureResolution } from "@/hooks/queries/feature-flag/use-project-pages-feature";
import { getDefaultAgentTerm } from "@/lib/i18n/agent-translation";
import {
  CYCLE_STATUS_VARIANT,
  formatCalendarDate,
  formatScopeAmount,
} from "./agile-format";
import { CycleFormDialog } from "./cycle-form-dialog";
import { CycleSummaryLine } from "./cycle-summary-line";
import { ProjectFeatureOff } from "./feature-off";

/** `CY-9`: the mean of the last three completed cycles, or "insufficient data". Never one cycle. */
export function VelocityText({ velocity }: { velocity: Velocity }) {
  const { t } = useTranslation("agile");
  if (velocity.status === "insufficient_data")
    return (
      <span data-testid="velocity-insufficient">
        {velocity.reason === "late_snapshot"
          ? t("cycles.velocity.lateSnapshot")
          : t("cycles.velocity.insufficient")}
      </span>
    );
  return (
    <span data-testid="velocity-value">
      {t("cycles.velocity.value", {
        value: formatScopeAmount(velocity.value, velocity.unit),
        unit: t(`units.${velocity.unit}`),
      })}
    </span>
  );
}

/**
 * The cycles list of a project (`CY-1`, `CY-3`, `CY-7`, `CY-9`): status badge (derived by the
 * server), dates, scope summary, velocity, and a create dialog for planners. Hidden behind
 * `feature.cycles`, which is off by default.
 */
export function CyclesList({ projectKey }: { projectKey: string }) {
  const { t, i18n } = useTranslation("agile");
  const [creating, setCreating] = useState(false);
  const { project } = useProjectByKey(projectKey);
  // Only a successful read that says off skips the request; a failed read falls through to the
  // cycles endpoint, which still answers `FeatureDisabledError` when the switch is off.
  const cyclesOff =
    useProjectFeatureResolution(project?.id, "feature.cycles") === "off";
  const managed = project?.kind === "managed_service";
  const isArchived = project?.archivedAt != null;
  const query = useQuery({
    queryKey: ["agile", "cycles", projectKey],
    queryFn: () => getCycles(projectKey),
    enabled: !cyclesOff,
    retry: (count, error) =>
      !(error instanceof FeatureDisabledError) && count < 2,
  });

  const placeholderVisible = useDelayedPending(query.isLoading, {
    releaseNow: query.isSuccess && query.data.data.length === 0,
  });

  if (cyclesOff || query.error instanceof FeatureDisabledError)
    return (
      <ProjectFeatureOff
        feature="cycles"
        headingLevel={1}
        projectKey={projectKey}
      />
    );
  if (!query.isError && (query.isLoading || placeholderVisible))
    return (
      <>
        <PageTitle title={t("cycles.pageTitle")} />
        <h1 className="sr-only">{t("cycles.title")}</h1>
        <div
          className="mx-auto flex max-w-4xl flex-col gap-3 p-4"
          role="status"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          aria-label={t("common.loading")}
        >
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </>
    );
  if (query.isError || !query.data)
    return (
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-4">
        <PageTitle title={t("cycles.pageTitle")} />
        <h1 className="font-semibold text-lg">{t("cycles.title")}</h1>
        <Alert variant="error">
          <AlertDescription>{t("cycles.loadFailed")}</AlertDescription>
        </Alert>
      </div>
    );

  const { data: cycles, meta } = query.data;
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 p-4">
      <PageTitle title={t("cycles.pageTitle")} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            className="font-semibold text-lg"
            title={getDefaultAgentTerm(i18n, "cycle", 2)}
          >
            {t("cycles.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("cycles.velocity.label")}:{" "}
            <VelocityText velocity={meta.velocity} />
          </p>
        </div>
        {meta.canManage && !managed && !isArchived ? (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus aria-hidden="true" />
            {t("cycles.create")}
          </Button>
        ) : null}
      </div>
      {managed ? <ManagedServiceUnusedNotice /> : null}
      {cycles.length === 0 ? (
        <Empty data-testid="cycles-empty">
          <EmptyHeader>
            <EmptyTitle>{t("cycles.emptyTitle")}</EmptyTitle>
            <EmptyDescription>{t("cycles.emptyDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="flex flex-col gap-3">
          {cycles.map((cycle) => (
            <li key={cycle.id}>
              <Card>
                <CardHeader>
                  <CardTitle className="flex min-w-0 flex-wrap items-center gap-2">
                    <Link
                      to="/agent/projects/$projectKey/cycles/$cycleId"
                      params={{ projectKey, cycleId: cycle.id }}
                      className="truncate hover:underline"
                    >
                      {cycle.name}
                    </Link>
                    <Badge variant={CYCLE_STATUS_VARIANT[cycle.status]}>
                      {t(`cycles.status.${cycle.status}`)}
                    </Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-2 pt-0">
                  <p className="text-muted-foreground text-xs">
                    {formatCalendarDate(cycle.startDate, i18n.language)}
                    {" – "}
                    {formatCalendarDate(cycle.endDate, i18n.language)}
                  </p>
                  {cycle.summary.total.count === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      {t("cycles.noScope")}
                    </p>
                  ) : (
                    <>
                      <CycleSummaryLine summary={cycle.summary} />
                      {cycle.summary.unestimated.count > 0 &&
                      cycle.summary.unit !== "count" ? (
                        <p className="text-muted-foreground text-xs">
                          {t("summary.unestimated", {
                            count: cycle.summary.unestimated.count,
                            percent: Math.round(
                              cycle.summary.unestimated.share * 100,
                            ),
                          })}
                        </p>
                      ) : null}
                    </>
                  )}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {creating ? (
        <CycleFormDialog
          projectKey={projectKey}
          onClose={() => setCreating(false)}
        />
      ) : null}
    </div>
  );
}
