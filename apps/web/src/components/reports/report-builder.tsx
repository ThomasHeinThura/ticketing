import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  Input,
  Label,
  LoadingStatus,
  Skeleton,
  ToggleGroup,
  ToggleGroupItem,
  useDelayedPending,
} from "@taskdesk/ui";
import { ChevronLeft, Download, Save, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import { PickerPopover } from "@/components/common/picker-popover";
import PageTitle from "@/components/page-title";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import { isForbiddenError } from "@/components/settings/settings-access";
import { DateField } from "@/components/time-tracking/date-field";
import {
  type CustomQueryInput,
  exportCustomReport,
  ReportsDisabledError,
} from "@/fetchers/report";
import {
  createSavedView,
  getSavedView,
  getShareableViewTeams,
  updateSavedView,
} from "@/fetchers/saved-views";
import { useCustomFields } from "@/hooks/queries/custom-field/use-custom-fields";
import useGetProjectStates from "@/hooks/queries/project/use-get-project-states";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import {
  reportKeys,
  useCustomPreview,
  useReportCatalogue,
} from "@/hooks/queries/report";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useGetActiveWorkspaceUser } from "@/hooks/queries/workspace-users/use-active-workspace-user";
import { useOwnPersonId } from "@/hooks/use-own-person-id";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import {
  REPORT_PRIORITIES,
  REPORT_WINDOWS,
  type ReportBuilderSearch,
  type ReportWindowChoice,
} from "@/lib/report-search";
import { routes } from "@/lib/routes";
import { savedViewKeys } from "@/lib/saved-view-keys";
import { toast } from "@/lib/toast";
import { ReportError } from "./report-detail";
import { CustomDrillDialog } from "./report-drill";
import { useExportAction } from "./report-export";
import {
  ReportContextLine,
  ReportEmpty,
  ReportMetrics,
  ReportNotes,
  ReportVisual,
} from "./report-view";
import { ReportsFeatureGate } from "./reports-feature-gate";

type Entity = CustomQueryInput["entity"];
type ChartType = "bar" | "line" | "table" | "number";
type Visibility = "private" | "team" | "workspace";

const ITEM_GROUPS = [
  "project",
  "assignee",
  "type",
  "priority",
  "state",
  "epic",
  "week",
] as const;
const TIME_GROUPS = ["project", "person", "activity", "week"] as const;
const SLA_GROUPS = [
  "state",
  "metric",
  "project",
  "priority",
  "type",
  "week",
] as const;
const ENTITIES = ["work_item", "time_entry", "sla_event"] as const;
const STATE_GROUPS = [
  "backlog",
  "unstarted",
  "started",
  "completed",
  "cancelled",
] as const;
const NONE = "__none__";
/** Stored filters this screen has no picker for: kept, shown and removable, never dropped. */
const PRESERVED_FILTERS = ["organisationId", "teamId", "typeId"] as const;
type PreservedFilters = Partial<
  Record<(typeof PRESERVED_FILTERS)[number], string>
>;

export function reportBuilderGroupsForEntity(
  entity: Entity,
): readonly string[] {
  if (entity === "sla_event") return SLA_GROUPS;
  return entity === "work_item" ? ITEM_GROUPS : TIME_GROUPS;
}

/** The stored and previewed filter. The server refuses state filters on time entries. */
export function reportBuilderFilter(
  entity: Entity,
  chosen: {
    window: ReportWindowChoice;
    from: string;
    to: string;
    projectId: string;
    priority: string;
    stateGroup: string;
    stateId: string;
  },
): Record<string, string> {
  const items = entity !== "time_entry";
  const { window, from, to, projectId, priority, stateGroup, stateId } = chosen;
  return {
    window,
    ...(window === "custom" ? { from, to } : {}),
    ...(projectId !== NONE ? { projectId } : {}),
    ...(priority !== NONE ? { priority } : {}),
    ...(items && stateGroup !== NONE ? { stateGroup } : {}),
    ...(items && stateId !== NONE ? { stateId } : {}),
  };
}

/** The server's custom window rule (`resolveWindow`), checked before anything is asked. */
export function validateCustomWindow(
  from: string,
  to: string,
): "incomplete" | "window_order" | "window_too_long" | null {
  const day = (value: string) => {
    const time = Date.parse(`${value}T00:00:00.000Z`);
    return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(time) &&
      new Date(time).toISOString().startsWith(value)
      ? time
      : null;
  };
  const start = day(from);
  const end = day(to);
  if (start === null || end === null) return "incomplete";
  if (start > end) return "window_order";
  return (end - start) / 86_400_000 + 1 > 366 ? "window_too_long" : null;
}

function Pick({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <PickerPopover
        id={id}
        value={value}
        options={options}
        className="w-52"
        onChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="space-y-3 p-4">
      <h2 id={id} className="font-medium text-sm">
        {title}
      </h2>
      <div className="flex flex-wrap items-end gap-4">{children}</div>
    </section>
  );
}

/**
 * `docs/screens.md` "Report builder" (tier 3): pick an entity, narrow it, group by, aggregate and
 * choose a chart, with a live preview. A saved result is a saved view with the `chart` layout:
 * one endpoint saves every report, not one per tier.
 */
export function ReportBuilder(props: { search: ReportBuilderSearch }) {
  const { t } = useTranslation();
  return (
    <ReportsFeatureGate title={t("reports:builder.title")}>
      <ReportBuilderScreen {...props} />
    </ReportsFeatureGate>
  );
}

// Rendered once `feature.reports` is on, or its read failed and the APIs answer (the gate).
function ReportBuilderScreen({ search }: { search: ReportBuilderSearch }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { data: workspace } = useActiveWorkspace();
  const {
    data: member,
    isFetching: isMemberFetching,
    isError: isMemberError,
    fetchStatus: memberFetchStatus,
  } = useGetActiveWorkspaceUser();
  const workspaceId = workspace?.id ?? "";
  const fields = useCustomFields(workspaceId);
  const permissions = useWorkspacePermission();
  // `POST`/`PATCH /api/views` need saved_view:create; a team audience needs saved_view:share and
  // a workspace one workspace:manage_settings (SV-15, SV-18). A role without them still runs and
  // previews reports (report:read); it is never offered a save the server would refuse.
  const isResolvingPermissions =
    !workspace ||
    !user?.id ||
    member === undefined ||
    isMemberFetching ||
    memberFetchStatus === "paused" ||
    isMemberError ||
    permissions.isCheckingPermissions ||
    permissions.isRefetchingPermissions ||
    permissions.isPermissionError ||
    permissions.permissionFetchStatus === "paused";
  const [name, setName] = useState("");
  const [entity, setEntity] = useState<Entity>("work_item");
  const [groupBy, setGroupBy] = useState("priority");
  const [measure, setMeasure] = useState<"count" | "sum">("count");
  const [chartType, setChartType] = useState<ChartType>("bar");
  const [window, setWindow] = useState<ReportWindowChoice>("30");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [projectId, setProjectId] = useState(NONE);
  const [priority, setPriority] = useState(NONE);
  const [stateGroup, setStateGroup] = useState(NONE);
  const [stateId, setStateId] = useState(NONE);
  const [preservedFilters, setPreservedFilters] = useState<PreservedFilters>(
    {},
  );
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [teamId, setTeamId] = useState("");

  const existing = useQuery({
    queryKey: savedViewKeys.detail(user?.id, search.view ?? ""),
    queryFn: () => getSavedView(search.view ?? ""),
    enabled: Boolean(search.view),
  });
  const editing = Boolean(search.view);
  const sameWorkspace = !editing || existing.data?.workspaceId === workspaceId;
  const canSave = editing
    ? existing.isSuccess && existing.data?.canEdit === true
    : member !== null && permissions.canCreateSavedViews();
  const canShare = sameWorkspace && permissions.canShareSavedViews();
  const canShareWorkspace =
    sameWorkspace && permissions.canManageWorkspaceSettings();
  const teams = useQuery({
    queryKey: savedViewKeys.teamAudiences(workspaceId, user?.id),
    queryFn: () => getShareableViewTeams(workspaceId),
    enabled: Boolean(workspaceId) && canShare && visibility === "team",
  });

  const identity = useOwnPersonId(Boolean(existing.data) && !canShareWorkspace);
  // SV-17: only the owner or a workspace manager may change a saved view's audience.
  const audienceLocked =
    editing &&
    (!sameWorkspace ||
      (!canShareWorkspace &&
        (identity.isError || identity.data !== existing.data?.createdBy)));

  // A saved report opens with its own definition, once.
  const loadedId = existing.data?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: load the stored definition once per view
  useEffect(() => {
    const view = existing.data;
    if (!view) return;
    const stored = (view.query ?? {}) as Partial<CustomQueryInput> & {
      filter?: Record<string, string>;
    };
    setName(view.name);
    setEntity(
      ENTITIES.find((candidate) => candidate === stored.entity) ?? "work_item",
    );
    setGroupBy(stored.groupBy ?? "");
    setMeasure(stored.aggregate?.fn === "sum" ? "sum" : "count");
    const filter = stored.filter ?? {};
    // A stored from/to with no window is a custom window, as the server reads it.
    setWindow(
      REPORT_WINDOWS.find((candidate) => candidate === filter.window) ??
        (filter.from || filter.to ? "custom" : "30"),
    );
    setFrom(filter.from ?? "");
    setTo(filter.to ?? "");
    setProjectId(filter.projectId ?? NONE);
    setPriority(filter.priority ?? NONE);
    setStateGroup(filter.stateGroup ?? NONE);
    setStateId(filter.stateId ?? NONE);
    setPreservedFilters(
      Object.fromEntries(
        PRESERVED_FILTERS.flatMap((key) =>
          filter[key] ? [[key, filter[key]]] : [],
        ),
      ),
    );
    setVisibility(view.visibility as Visibility);
    setTeamId(view.sharedWithTeamId ?? "");
  }, [loadedId]);

  const groups = reportBuilderGroupsForEntity(entity).map((value) => ({
    value,
    label: t(`reports:builder.groups.${value}`),
  }));
  const fieldGroups =
    entity === "work_item"
      ? (fields.data?.data ?? [])
          .filter((field) => field.deletedAt === null)
          .map((field) => ({ value: `field:${field.id}`, label: field.name }))
      : [];
  // A stored field grouping stays while the fields load, or after its field is deleted.
  if (
    entity === "work_item" &&
    groupBy.startsWith("field:") &&
    !fieldGroups.some((option) => option.value === groupBy)
  )
    fieldGroups.push({
      value: groupBy,
      label: t("reports:builder.groups.savedField"),
    });
  const groupOptions = [
    { value: "", label: t("reports:builder.groups.none") },
    ...groups,
    ...fieldGroups,
  ];
  const effectiveGroup = groupOptions.some((option) => option.value === groupBy)
    ? groupBy
    : "";

  const itemFilters = entity !== "time_entry";
  const projects = useGetProjects({ workspaceId });
  const states = useGetProjectStates(
    projectId === NONE ? undefined : projectId,
    itemFilters,
  );
  // The server refuses these windows, so nothing is asked for or saved until it is fixed.
  const windowProblem =
    window === "custom" ? validateCustomWindow(from, to) : null;
  const stateKnown = states.data?.some((state) => state.id === stateId);
  // The state picker needs a project: a stored state without one (or gone from it) is a chip.
  const savedChips = [
    ...PRESERVED_FILTERS.filter((key) => preservedFilters[key]).map((key) => ({
      key,
      label: t("reports:builder.filters.preservedFilter", {
        filter: t(`reports:filters.${key.slice(0, -2)}`),
      }),
      remove: () => setPreservedFilters(({ [key]: _removed, ...rest }) => rest),
    })),
    // Time entries have no priority picker, but a stored priority still narrows them.
    ...(!itemFilters && priority !== NONE
      ? [
          {
            key: "priority",
            label: t("reports:builder.filters.preservedFilter", {
              filter: `${t("reports:filters.priority")} · ${t(`reports:priorities.${priority}`)}`,
            }),
            remove: () => setPriority(NONE),
          },
        ]
      : []),
    ...(itemFilters &&
    stateId !== NONE &&
    (projectId === NONE || stateKnown === false)
      ? [
          {
            key: "stateId",
            label: t("reports:builder.filters.savedState"),
            remove: () => setStateId(NONE),
          },
        ]
      : []),
  ];

  const query: CustomQueryInput = {
    entity,
    filter: {
      ...reportBuilderFilter(entity, {
        window,
        from,
        to,
        projectId,
        priority,
        stateGroup,
        stateId,
      }),
      ...preservedFilters,
    },
    ...(effectiveGroup ? { groupBy: effectiveGroup } : {}),
    aggregate:
      entity === "time_entry" && measure === "sum"
        ? { fn: "sum", field: "minutes" }
        : { fn: "count" },
  };
  const previewBody = {
    ...(name.trim() ? { name: name.trim() } : {}),
    query,
    chartType,
  };
  const preview = useCustomPreview(
    workspaceId,
    windowProblem ? null : previewBody,
  );
  const placeholderVisible = useDelayedPending(
    preview.isLoading || !workspace,
    {
      releaseNow:
        Boolean(workspace) && preview.isSuccess && preview.data.empty !== null,
    },
  );
  const catalogue = useReportCatalogue(workspaceId);
  const exporting = useExportAction(() =>
    exportCustomReport({ workspaceId, ...previewBody }),
  );
  const [drilling, setDrilling] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const shared =
        visibility === "team" && teamId ? { sharedWithTeamId: teamId } : {};
      if (search.view) {
        if (
          !sameWorkspace ||
          !existing.isSuccess ||
          existing.data?.canEdit !== true
        )
          throw new Error(t("savedViews:loadError"));
        return updateSavedView({
          id: search.view,
          name: name.trim(),
          ...(audienceLocked
            ? {}
            : {
                visibility,
                sharedWithTeamId: visibility === "team" ? teamId : null,
              }),
          layout: "chart",
          query,
        });
      }
      return createSavedView({
        workspaceId,
        name: name.trim(),
        scope: "workspace",
        scopeId: workspaceId,
        visibility,
        ...shared,
        layout: "chart",
        query,
      });
    },
    onSuccess: async (view) => {
      await queryClient.invalidateQueries({ queryKey: savedViewKeys.all });
      await queryClient.invalidateQueries({
        queryKey: reportKeys.all(workspaceId),
      });
      toast.success(t("reports:builder.saved"));
      void navigate({
        to: routes.reportBuilder.path,
        search: { view: view.id },
        replace: true,
      });
    },
    onError: (error) => toast.error(error.message),
  });
  const timeOnly = entity === "time_entry";
  // A stored audience the caller may not grant stays listed, so an opened report shows its own.
  const visibilityOptions = (["private", "team", "workspace"] as const)
    .filter(
      (candidate) =>
        candidate === "private" ||
        candidate === visibility ||
        (candidate === "team" ? canShare : canShareWorkspace),
    )
    .map((candidate) => ({
      value: candidate,
      label: t(`reports:builder.visibilities.${candidate}`),
    }));
  if ([catalogue.error, preview.error].some(isForbiddenError))
    return <NoAccessPage />;
  return (
    <>
      <PageTitle title={t("reports:builder.title")} />
      <div className="flex w-full min-w-0 flex-col gap-6 p-6">
        <div className="space-y-1">
          <Link
            to={routes.reports.path}
            className="inline-flex items-center gap-1 rounded-sm text-muted-foreground text-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            {t("reports:detail.back")}
          </Link>
          <h1 className="font-semibold text-xl/7">
            {t("reports:builder.title")}
          </h1>
          <p className="max-w-2xl text-muted-foreground text-sm">
            {t("reports:builder.description")}
          </p>
        </div>
        <Card>
          <CardContent className="divide-y divide-border/60 p-0">
            <Section
              id="builder-section-source"
              title={t("reports:builder.sections.source")}
            >
              <div className="flex min-w-0 flex-col gap-1">
                <Label htmlFor="builder-name">
                  {t("reports:builder.name")}
                </Label>
                <Input
                  id="builder-name"
                  className="w-64"
                  maxLength={200}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <Pick
                id="builder-entity"
                label={t("reports:builder.entity")}
                value={entity}
                options={ENTITIES.map((value) => ({
                  value,
                  label: t(`reports:builder.entities.${value}`),
                }))}
                onChange={(next) => {
                  const chosen =
                    ENTITIES.find((candidate) => candidate === next) ??
                    "work_item";
                  if (chosen === entity) return;
                  setEntity(chosen);
                  setGroupBy("");
                  setMeasure("count");
                  if (chosen === "time_entry") {
                    setStateId(NONE);
                    setPriority(NONE);
                  }
                }}
              />
              <Pick
                id="builder-group"
                label={t("reports:builder.groupBy")}
                value={effectiveGroup}
                options={groupOptions}
                onChange={setGroupBy}
              />
              {timeOnly ? (
                <Pick
                  id="builder-measure"
                  label={t("reports:builder.measure")}
                  value={measure}
                  options={[
                    {
                      value: "count",
                      label: t("reports:builder.measures.count"),
                    },
                    { value: "sum", label: t("reports:builder.measures.sum") },
                  ]}
                  onChange={(next) =>
                    setMeasure(next === "sum" ? "sum" : "count")
                  }
                />
              ) : null}
            </Section>
            <Section
              id="builder-section-filters"
              title={t("reports:builder.sections.filters")}
            >
              <div className="min-w-0 space-y-1">
                <Label id="builder-window-label">
                  {t("reports:filters.window")}
                </Label>
                <ToggleGroup
                  className="max-w-full flex-wrap"
                  aria-labelledby="builder-window-label"
                  value={[window]}
                  onValueChange={(values) => {
                    const next = REPORT_WINDOWS.find(
                      (candidate) => candidate === values[values.length - 1],
                    );
                    if (next) setWindow(next);
                  }}
                >
                  {REPORT_WINDOWS.map((candidate) => (
                    <ToggleGroupItem key={candidate} value={candidate}>
                      {candidate === "custom"
                        ? t("reports:filters.custom")
                        : t("reports:filters.days", {
                            count: Number(candidate),
                          })}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>
              {window === "custom" ? (
                <>
                  <div className="w-40 space-y-1">
                    <Label htmlFor="builder-from">
                      {t("reports:filters.from")}
                    </Label>
                    <DateField
                      id="builder-from"
                      label={t("reports:filters.from")}
                      placeholder={t("reports:filters.datePlaceholder")}
                      clearLabel={t("reports:filters.clearDate")}
                      value={from}
                      onChange={setFrom}
                    />
                  </div>
                  <div className="w-40 space-y-1">
                    <Label htmlFor="builder-to">
                      {t("reports:filters.to")}
                    </Label>
                    <DateField
                      id="builder-to"
                      label={t("reports:filters.to")}
                      placeholder={t("reports:filters.datePlaceholder")}
                      clearLabel={t("reports:filters.clearDate")}
                      value={to}
                      onChange={setTo}
                    />
                  </div>
                </>
              ) : null}
              {windowProblem && windowProblem !== "incomplete" ? (
                <Alert variant="error" className="w-full">
                  <AlertDescription>
                    {t(`reports:builder.windowErrors.${windowProblem}`)}
                  </AlertDescription>
                </Alert>
              ) : null}
              <Pick
                id="builder-project"
                label={t("reports:filters.project")}
                value={projectId}
                options={[
                  { value: NONE, label: t("reports:filters.allProjects") },
                  ...(projects.data ?? []).map((project) => ({
                    value: project.id,
                    label: project.name,
                  })),
                ]}
                onChange={(next) => {
                  const chosen = next || NONE;
                  if (chosen === projectId) return;
                  setProjectId(chosen);
                  setStateId(NONE);
                }}
              />
              {itemFilters ? (
                <>
                  <Pick
                    id="builder-priority"
                    label={t("reports:filters.priority")}
                    value={priority}
                    options={[
                      {
                        value: NONE,
                        label: t("reports:filters.allPriorities"),
                      },
                      ...REPORT_PRIORITIES.map((value) => ({
                        value,
                        label: t(`reports:priorities.${value}`),
                      })),
                    ]}
                    onChange={setPriority}
                  />
                  <Pick
                    id="builder-state-group"
                    label={t("reports:filters.stateGroup")}
                    value={stateGroup}
                    options={[
                      {
                        value: NONE,
                        label: t("reports:filters.allStateGroups"),
                      },
                      ...STATE_GROUPS.map((value) => ({
                        value,
                        label: t(`reports:stateGroups.${value}`),
                      })),
                    ]}
                    onChange={setStateGroup}
                  />
                  {projectId !== NONE ? (
                    <Pick
                      id="builder-state"
                      label={t("reports:filters.state")}
                      value={stateId}
                      options={[
                        { value: NONE, label: t("reports:filters.allStates") },
                        ...(states.data ?? []).map((state) => ({
                          value: state.id,
                          label: state.name,
                        })),
                        ...(stateId !== NONE && !stateKnown
                          ? [
                              {
                                value: stateId,
                                label: t("reports:builder.filters.savedState"),
                              },
                            ]
                          : []),
                      ]}
                      onChange={setStateId}
                    />
                  ) : null}
                </>
              ) : null}
              {savedChips.length > 0 ? (
                <div className="flex w-full flex-wrap items-center gap-2">
                  {savedChips.map((chip) => (
                    <Button
                      key={chip.key}
                      size="xs"
                      variant="secondary"
                      aria-label={t("reports:filters.removeFilter", {
                        label: chip.label,
                      })}
                      onClick={chip.remove}
                    >
                      {chip.label}
                      <X aria-hidden="true" />
                    </Button>
                  ))}
                </div>
              ) : null}
            </Section>
            <Section
              id="builder-section-visualization"
              title={t("reports:builder.sections.visualization")}
            >
              <div className="space-y-1">
                <Label id="builder-chart-label">
                  {t("reports:builder.chartType")}
                </Label>
                <ToggleGroup
                  aria-labelledby="builder-chart-label"
                  value={[chartType]}
                  onValueChange={(values) => {
                    const next = (
                      ["bar", "line", "table", "number"] as const
                    ).find(
                      (candidate) => candidate === values[values.length - 1],
                    );
                    if (next) setChartType(next);
                  }}
                >
                  {(["bar", "line", "table", "number"] as const).map(
                    (candidate) => (
                      <ToggleGroupItem key={candidate} value={candidate}>
                        {t(`reports:builder.chartTypes.${candidate}`)}
                      </ToggleGroupItem>
                    ),
                  )}
                </ToggleGroup>
              </div>
            </Section>
          </CardContent>
        </Card>
        <div className="space-y-4" aria-live="polite">
          {windowProblem === "incomplete" ? (
            <Alert variant="info" data-testid="report-builder-choose-dates">
              <AlertDescription>
                {t("reports:builder.chooseDates")}
              </AlertDescription>
            </Alert>
          ) : windowProblem ? null : !preview.isError &&
            (preview.isLoading || !workspace || placeholderVisible) ? (
            <LoadingStatus
              visible={placeholderVisible}
              label={t("common:empty.loading")}
            >
              <Skeleton
                className="h-48 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            </LoadingStatus>
          ) : entity === "sla_event" &&
            preview.error instanceof ReportsDisabledError ? (
            // Reports is on (the gate passed), so the switch the API refused on is SLA.
            <Alert variant="info">
              <AlertDescription>{t("reports:builder.slaOff")}</AlertDescription>
            </Alert>
          ) : preview.isError || !preview.data ? (
            <ReportError error={preview.error} />
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <ReportContextLine report={preview.data} />
                {catalogue.data?.meta.canExport ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={exporting.pending}
                    onClick={exporting.run}
                  >
                    <Download aria-hidden="true" />
                    {t("reports:detail.export")}
                  </Button>
                ) : null}
              </div>
              {exporting.panel}
              <ReportMetrics
                metrics={preview.data.metrics}
                empty={preview.data.empty !== null}
              />
              <ReportNotes notes={preview.data.notes} />
              <ReportEmpty report={preview.data} />
              <ReportVisual
                report={preview.data}
                view={
                  chartType === "table" || chartType === "number"
                    ? "table"
                    : "chart"
                }
                onDrill={(handle) => setDrilling(handle)}
              />
            </>
          )}
        </div>
        {drilling ? (
          <CustomDrillDialog
            workspaceId={workspaceId}
            body={previewBody}
            handle={drilling}
            onClose={() => setDrilling(null)}
          />
        ) : null}
        {editing && existing.isError ? (
          <Alert variant="error" data-testid="report-builder-load-error">
            <AlertDescription>{t("savedViews:loadError")}</AlertDescription>
          </Alert>
        ) : isMemberError || permissions.isPermissionError ? (
          <Alert variant="error" data-testid="report-builder-permission-error">
            <AlertDescription>
              {t("reports:errors.failed.description")}
            </AlertDescription>
          </Alert>
        ) : isResolvingPermissions ||
          (editing && !existing.isSuccess) ? null : canSave ? (
          <Card>
            <CardContent className="flex flex-wrap items-end gap-4 p-4">
              <Pick
                id="builder-visibility"
                label={t("reports:builder.visibility")}
                value={visibility}
                options={visibilityOptions}
                disabled={audienceLocked}
                onChange={(next) =>
                  setVisibility(
                    next === "team" || next === "workspace" ? next : "private",
                  )
                }
              />
              {visibility === "team" &&
              (!audienceLocked ||
                teams.data?.some((team) => team.id === teamId)) ? (
                <Pick
                  id="builder-team"
                  label={t("reports:builder.team")}
                  value={teamId}
                  options={(teams.data ?? []).map((team) => ({
                    value: team.id,
                    label: team.name,
                  }))}
                  onChange={setTeamId}
                  disabled={audienceLocked}
                />
              ) : null}
              <Button
                disabled={
                  save.isPending ||
                  !sameWorkspace ||
                  !name.trim() ||
                  !workspace ||
                  windowProblem !== null ||
                  (visibility === "team" && !teamId)
                }
                onClick={() => save.mutate()}
              >
                <Save aria-hidden="true" />
                {search.view
                  ? t("reports:builder.update")
                  : t("reports:builder.save")}
              </Button>
              {save.error ? (
                <Alert variant="error" className="w-full">
                  <AlertDescription>{save.error.message}</AlertDescription>
                </Alert>
              ) : null}
              {identity.isError && audienceLocked ? (
                <Alert
                  variant="error"
                  className="w-full"
                  data-testid="report-builder-identity-error"
                >
                  <AlertDescription>
                    {t("reports:builder.visibility")}:{" "}
                    {t("settings:accessDenied.loadErrorDescription")}
                  </AlertDescription>
                </Alert>
              ) : null}
              {!sameWorkspace ? (
                <p
                  role="status"
                  className="w-full text-sm"
                  data-testid="report-builder-workspace-mismatch"
                >
                  {t("navigation:workspaceSwitcher.selectWorkspace")}
                </p>
              ) : null}
            </CardContent>
          </Card>
        ) : (
          <Alert variant="info" data-testid="report-builder-read-only">
            <AlertDescription>{t("reports:builder.readOnly")}</AlertDescription>
          </Alert>
        )}
      </div>
    </>
  );
}
