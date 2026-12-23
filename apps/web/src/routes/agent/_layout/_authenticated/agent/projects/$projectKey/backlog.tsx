import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Checkbox,
  ScrollOwnerProvider,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { ArrowDown, ArrowUp, Plus, SlidersHorizontal } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { PageLoading } from "@/components/page-loading";
import PageTitle from "@/components/page-title";
import ProjectNotFound from "@/components/project/project-not-found";
import {
  loadWorkItemCreateDialogShell,
  preloadWorkItemCreateDialogShell,
} from "@/components/work-item/work-item-create-dialog-shell-loader";
import rankWorkItem from "@/fetchers/work-item/rank-work-item";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useGetBoardWorkItems, {
  boardWorkItemsOptions,
} from "@/hooks/queries/work-item/use-get-board-work-items";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import type { WorkItemRealtimeStatus } from "@/hooks/use-native-work-item-realtime";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { getColumnIcon } from "@/lib/column";
import { afterFirstPaint } from "@/lib/i18n/after-first-paint";
import { normalizeCanonicalWorkItemSelection } from "@/lib/normalize-canonical-work-item-selection";
import { resolveRouteProject } from "@/lib/route-project-prefetch";
import {
  parseWorkItemListSearch,
  routes,
  type WorkItemFilterMode,
  type WorkItemListSearch,
} from "@/lib/routes";
import {
  classifyWorkItemWriteError,
  rankNeighbours,
  sortByRank,
} from "@/lib/work-item-board";
import type { WorkItemRow } from "@/types/work-item";

type CreateDialogShellComponent = Awaited<
  ReturnType<typeof loadWorkItemCreateDialogShell>
>["default"];

const BulkAssignToolbar = lazy(
  () => import("@/components/work-item/bulk-assign-toolbar"),
);
const WorkItemCreateTrigger = lazy(
  () => import("@/components/work-item/work-item-create-trigger"),
);
const WorkItemListControls = lazy(
  () => import("@/components/work-item/work-item-list-controls"),
);
const WorkItemSelectionToggle = lazy(
  () => import("@/components/work-item/work-item-selection-toggle"),
);
const WorkItemSidePane = lazy(
  () => import("@/components/work-item/work-item-side-pane"),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/agent/projects/$projectKey/backlog",
)({
  validateSearch: (raw) =>
    parseWorkItemListSearch(normalizeCanonicalWorkItemSelection(raw)),
  loaderDeps: ({ search }) => ({ filter: search.filter }),
  loader: ({ context, params, deps, cause }) => {
    if (cause !== "enter") return;
    void resolveRouteProject(
      context.queryClient,
      context.session,
      params.projectKey,
    )
      .then((result) => {
        if (!result) return;
        const { project, workspaceId } = result;
        void context.queryClient.prefetchInfiniteQuery(
          boardWorkItemsOptions({
            projectId: project.id,
            projectSlug: project.slug,
            workspaceId,
            filter: deps.filter,
            realtimeStatus: "connecting",
          }),
        );
      })
      .catch(() => {});
  },
  component: BacklogRouteComponent,
});

function BacklogRouteComponent() {
  const { projectKey } = Route.useParams();
  return <ProjectBacklogRoute key={projectKey} projectKey={projectKey} />;
}

function ProjectBacklogRoute({ projectKey }: { projectKey: string }) {
  const { t } = useTranslation();
  const groupHeadingPrefix = useId();
  const queryClient = useQueryClient();
  const { filter, filterMode, item } = Route.useSearch();
  const navigate = Route.useNavigate();
  const hasOpenedSidePane = useRef(false);
  if (item) hasOpenedSidePane.current = true;
  const openSidePane = useCallback(
    (key: string) => {
      void navigate({
        search: (prev: WorkItemListSearch) => ({ ...prev, item: key }),
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );
  const isFiltered = !!filter?.trim();
  const [isFilterOpen, setIsFilterOpen] = useState(isFiltered);
  const [focusFilterEditor, setFocusFilterEditor] = useState(false);
  const filterToggleRef = useRef<HTMLButtonElement>(null);

  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [canAssign, setCanAssign] = useState(false);
  const [rankingNotice, setRankingNotice] = useState<{
    kind: "status" | "error";
    text: string;
  }>();
  const [rankingBusy, setRankingBusy] = useState(false);

  const [createInitialState, setCreateInitialState] = useState<{
    id: string;
    name: string;
  }>();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [CreateDialogShell, setCreateDialogShell] =
    useState<CreateDialogShellComponent>();
  const [createDialogLoad, setCreateDialogLoad] = useState<
    "idle" | "loading" | "failed"
  >("idle");
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const groupCreateTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void afterFirstPaint().then(() => {
      if (!cancelled) preloadWorkItemCreateDialogShell();
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const { data: workspace, isLoading: isWorkspaceLoading } =
    useActiveWorkspace();
  const {
    data: projects,
    isPending: isProjectsLoading,
    isError: isProjectsError,
    refetch: refetchProjects,
  } = useGetProjects({
    workspaceId: workspace?.id ?? "",
  });

  const project = projects?.find((candidate) => candidate.slug === projectKey);
  const { canCreateTasks, canRankTasks, isCheckingPermissions } =
    useWorkspacePermission(project?.workspaceId, project?.id, {
      enabled: Boolean(project),
    });
  const canCreate = !isCheckingPermissions && (canCreateTasks?.() ?? false);
  const canRank = !isCheckingPermissions && (canRankTasks?.() ?? false);
  const canBulkAct = selectionMode && canAssign;

  const [realtimeStatus] = useState<WorkItemRealtimeStatus>("connecting");
  const itemsQuery = useGetBoardWorkItems({
    projectId: project?.id,
    projectSlug: project?.slug,
    workspaceId: workspace?.id,
    filter,
    realtimeStatus,
    enabled: Boolean(project?.id),
  });

  const backlogGroups = useMemo(() => {
    const allItems = itemsQuery.data?.pages.flatMap((page) => page.items) ?? [];
    const backlogItems = allItems.filter(
      (candidate) =>
        candidate.stateCategory === "backlog" ||
        candidate.stateCategory === "unstarted",
    );
    const byState = new Map<
      string,
      {
        stateId: string;
        stateName: string;
        stateCategory: string;
        items: WorkItemRow[];
      }
    >();
    for (const row of backlogItems) {
      const existing = byState.get(row.stateId);
      if (existing) {
        existing.items.push(row);
      } else {
        byState.set(row.stateId, {
          stateId: row.stateId,
          stateName: row.stateName ?? "Backlog",
          stateCategory: row.stateCategory ?? "backlog",
          items: [row],
        });
      }
    }
    return [...byState.values()].map((group) => ({
      ...group,
      items: sortByRank(group.items),
    }));
  }, [itemsQuery.data]);

  const flatBacklogItems = useMemo(
    () => backlogGroups.flatMap((group) => group.items),
    [backlogGroups],
  );

  useEffect(() => {
    const present = new Set(flatBacklogItems.map((row) => row.key));
    setSelectedKeys((current) =>
      current.every((key) => present.has(key))
        ? current
        : current.filter((key) => present.has(key)),
    );
  }, [flatBacklogItems]);

  const toggleFilter = useCallback(() => {
    if (isFilterOpen) {
      setIsFilterOpen(false);
      setFocusFilterEditor(false);
      filterToggleRef.current?.focus();
    } else {
      setFocusFilterEditor(true);
      setIsFilterOpen(true);
    }
  }, [isFilterOpen]);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((on) => !on);
    setSelectedKeys([]);
  }, []);

  const handleSelectionChange = useCallback((key: string, checked: boolean) => {
    setSelectedKeys((current) =>
      checked
        ? current.includes(key)
          ? current
          : [...current, key]
        : current.filter((selected) => selected !== key),
    );
  }, []);

  const openCreateDialog = useCallback(
    (
      initialState?: { id: string; name: string },
      trigger?: HTMLButtonElement,
    ) => {
      groupCreateTriggerRef.current = trigger ?? null;
      setCreateInitialState(initialState);
      if (CreateDialogShell) {
        setIsCreateOpen(true);
        return;
      }
      setCreateDialogLoad("loading");
      void loadWorkItemCreateDialogShell()
        .then((m) => {
          setCreateDialogShell(() => m.default);
          setCreateDialogLoad("idle");
          setIsCreateOpen(true);
        })
        .catch(() => {
          setCreateDialogLoad("failed");
        });
    },
    [CreateDialogShell],
  );

  const handleRankMove = async (
    row: WorkItemRow,
    groupItems: WorkItemRow[],
    direction: "up" | "down",
    stateName: string,
  ) => {
    if (rankingBusy || !project) return;
    const from = groupItems.findIndex((candidate) => candidate.id === row.id);
    const to = direction === "up" ? from - 1 : from + 1;
    if (from === -1 || to < 0 || to >= groupItems.length) return;
    const neighbours = rankNeighbours(groupItems, row.id, to);
    if (!neighbours) return;

    setRankingBusy(true);
    try {
      await rankWorkItem({ key: row.key, ...neighbours });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["work-items", project.id] }),
        queryClient.invalidateQueries({
          queryKey: ["work-items", "detail", row.key],
        }),
      ]);
      setRankingNotice({
        kind: "status",
        text: t("workItems:board.rankSaved", {
          key: row.key,
          position: to + 1,
          total: groupItems.length,
          state: stateName,
        }),
      });
    } catch (error) {
      await queryClient.invalidateQueries({
        queryKey: ["work-items", project.id],
      });
      const failure = classifyWorkItemWriteError(error);
      setRankingNotice({
        kind: "error",
        text: t(`workItems:board.failure.${failure}`, { key: row.key }),
      });
    } finally {
      setRankingBusy(false);
    }
  };

  const isLoading =
    isWorkspaceLoading || isProjectsLoading || itemsQuery.isLoading;
  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow:
      !isLoading && itemsQuery.isSuccess && flatBacklogItems.length === 0,
  });
  const isError = isProjectsError || itemsQuery.isError;
  // The list loaded and this key is not in it: the Project does not exist or is out of reach.
  // A failed list keeps the Retry alert below, since a retry may then help.
  const projectNotFound =
    !isWorkspaceLoading && !isProjectsLoading && !!projects && !project;

  if (projectNotFound)
    return (
      <>
        <PageTitle
          title={t("navigation:projectList.backlog", {
            defaultValue: "Backlog",
          })}
        />
        <h1 className="sr-only">
          {t("navigation:projectList.backlog", {
            defaultValue: "Backlog",
          })}
        </h1>
        <ProjectNotFound />
      </>
    );

  if (!isError && (isLoading || placeholderVisible))
    return (
      <>
        <PageTitle
          title={t("navigation:projectList.backlog", {
            defaultValue: "Backlog",
          })}
        />
        <h1 className="sr-only">
          {t("navigation:projectList.backlog", {
            defaultValue: "Backlog",
          })}
        </h1>
        <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
          <PageLoading frame="backlog" />
        </div>
      </>
    );

  return (
    <>
      <PageTitle
        title={
          project
            ? `${project.name} · ${t("navigation:projectList.backlog", { defaultValue: "Backlog" })}`
            : t("navigation:projectList.backlog", { defaultValue: "Backlog" })
        }
      />
      <div
        className="mx-auto flex h-full w-full max-w-[1440px] min-w-0 flex-col gap-4 overflow-y-auto p-4 md:p-8"
        data-scroll-owner="virtualized"
        data-testid="project-backlog-page"
      >
        <ScrollOwnerProvider>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h1 className="min-w-0 break-words font-semibold text-2xl tracking-tight">
                {project?.name ?? projectKey} ·{" "}
                {t("navigation:projectList.backlog", {
                  defaultValue: "Backlog",
                })}
              </h1>
              <Link
                to="/agent/projects/$projectKey/work"
                params={{ projectKey }}
                className="inline-flex items-center rounded-md bg-muted px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {t("workItems:list.heading")}
              </Link>
              <Button
                ref={filterToggleRef}
                variant={isFiltered ? "secondary" : "ghost"}
                size="sm"
                aria-expanded={isFilterOpen}
                aria-controls={
                  isFilterOpen ? "backlog-filter-controls" : undefined
                }
                onClick={toggleFilter}
              >
                <SlidersHorizontal aria-hidden="true" />
                {isFiltered
                  ? t("workItems:filter.toggleActive")
                  : t("workItems:filter.toggle")}
              </Button>
            </div>
            {/* Below `sm` the actions take their own full-width row and wrap, so the primary
              action is never pushed past the edge. */}
            <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
              {project ? (
                <Suspense fallback={null}>
                  <WorkItemSelectionToggle
                    workspaceId={project.workspaceId}
                    projectId={project.id}
                    selectionMode={selectionMode}
                    onToggle={toggleSelectionMode}
                    onCapabilityChange={setCanAssign}
                  />
                </Suspense>
              ) : null}
              {project ? (
                <Suspense fallback={null}>
                  <WorkItemCreateTrigger
                    workspaceId={project.workspaceId}
                    projectId={project.id}
                    buttonRef={createTriggerRef}
                    pending={createDialogLoad === "loading"}
                    onClick={() => openCreateDialog()}
                  />
                </Suspense>
              ) : null}
            </div>
          </div>

          {isFilterOpen ? (
            <div id="backlog-filter-controls">
              <Suspense fallback={null}>
                <WorkItemListControls
                  autoFocus={focusFilterEditor}
                  onClose={toggleFilter}
                  filter={filter ?? ""}
                  mode={filterMode ?? "visual"}
                  workItemsError={itemsQuery.error}
                  onModeChange={(nextMode: WorkItemFilterMode) =>
                    navigate({
                      search: (prev: WorkItemListSearch) => ({
                        ...prev,
                        filterMode: nextMode,
                      }),
                    })
                  }
                  onApply={(
                    nextFilter: string,
                    options?: { replace?: boolean },
                  ) =>
                    navigate({
                      search: (prev: WorkItemListSearch) => ({
                        ...prev,
                        filter: nextFilter.trim() ? nextFilter : undefined,
                      }),
                      replace: options?.replace ?? false,
                    })
                  }
                  workspaceId={workspace?.id}
                  projectSlug={project?.slug}
                />
              </Suspense>
            </div>
          ) : null}

          {rankingNotice ? (
            <Alert
              variant={rankingNotice.kind === "error" ? "error" : "default"}
              role={rankingNotice.kind === "error" ? "alert" : "status"}
              data-testid="backlog-rank-notice"
            >
              <AlertDescription>{rankingNotice.text}</AlertDescription>
            </Alert>
          ) : null}

          {project && selectedKeys.length > 0 && canBulkAct ? (
            <Suspense fallback={null}>
              <BulkAssignToolbar
                projectId={project.id}
                workspaceId={project.workspaceId}
                selectedKeys={selectedKeys}
                onAssigned={(succeeded) =>
                  setSelectedKeys((current) =>
                    current.filter((key) => !succeeded.includes(key)),
                  )
                }
                onClear={() => setSelectedKeys([])}
              />
            </Suspense>
          ) : null}

          {isError ? (
            <Alert variant="error" data-testid="backlog-error">
              <AlertTitle>{t("workItems:list.errorTitle")}</AlertTitle>
              <AlertDescription className="flex items-center justify-between gap-3">
                <span>{t("workItems:list.errorDescription")}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void refetchProjects();
                    void itemsQuery.refetch();
                  }}
                >
                  {t("workItems:list.retry")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : flatBacklogItems.length === 0 ? (
            <Alert data-testid="backlog-empty">
              <AlertTitle>
                {t("workItemsExtra:backlog.emptyTitle", {
                  defaultValue: "No backlog items",
                })}
              </AlertTitle>
              <AlertDescription>
                {t("workItemsExtra:backlog.emptyDescription", {
                  defaultValue:
                    "Items in backlog or unstarted states appear here for manual ranking.",
                })}
              </AlertDescription>
            </Alert>
          ) : (
            <div
              className="flex flex-col bg-card"
              data-testid="backlog-populated"
            >
              <Table
                scrollLabel={t("navigation:projectList.backlog")}
                className="min-w-[720px]"
              >
                <TableHeader>
                  <TableRow>
                    {canBulkAct ? (
                      <TableHead className="w-10">
                        <span className="sr-only">
                          {t("workItems:bulk.selectMode")}
                        </span>
                      </TableHead>
                    ) : null}
                    <TableHead className="w-28 text-muted-foreground text-xs font-normal">
                      {t("workItems:list.columns.key")}
                    </TableHead>
                    <TableHead className="text-muted-foreground text-xs font-normal">
                      {t("workItems:list.columns.title")}
                    </TableHead>
                    <TableHead className="w-28 text-muted-foreground text-xs font-normal">
                      {t("workItems:list.columns.priority")}
                    </TableHead>
                    <TableHead className="w-40 text-muted-foreground text-xs font-normal">
                      {t("workItems:list.columns.assignee")}
                    </TableHead>
                    {canRank ? (
                      <TableHead className="w-24 text-right text-muted-foreground text-xs font-normal">
                        {t("workItemsExtra:backlog.rankColumn", {
                          defaultValue: "Order",
                        })}
                      </TableHead>
                    ) : null}
                  </TableRow>
                </TableHeader>
                {backlogGroups.map((group) => {
                  const colCount = 4 + (canBulkAct ? 1 : 0) + (canRank ? 1 : 0);
                  const groupHeadingId = `${groupHeadingPrefix}-${group.stateId}`;
                  return (
                    <TableBody
                      key={group.stateId}
                      aria-labelledby={groupHeadingId}
                    >
                      <TableRow className="border-b-0">
                        <TableCell
                          colSpan={colCount}
                          className="px-0 pt-3 pb-1"
                        >
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-1.5">
                            <div className="flex min-w-0 items-center gap-2">
                              <span
                                className={
                                  group.stateCategory === "unstarted"
                                    ? "text-info-foreground [&>svg]:text-info-foreground"
                                    : "text-muted-foreground"
                                }
                              >
                                {getColumnIcon(group.stateId, false)}
                              </span>
                              <h2
                                id={groupHeadingId}
                                className="truncate font-semibold text-sm"
                              >
                                {group.stateName}
                              </h2>
                              <Badge variant="secondary" size="sm">
                                {group.items.length}
                              </Badge>
                            </div>
                            {canCreate && project ? (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`${t("tasks:kanban.addTask")}: ${group.stateName}`}
                                onClick={(event) =>
                                  openCreateDialog(
                                    {
                                      id: group.stateId,
                                      name: group.stateName,
                                    },
                                    event.currentTarget,
                                  )
                                }
                              >
                                <Plus className="size-4" aria-hidden="true" />
                              </Button>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                      {group.items.map((row, index) => {
                        const priorityVariant =
                          row.priority === "urgent"
                            ? "error"
                            : row.priority === "high" ||
                                row.priority === "medium"
                              ? "warning"
                              : row.priority === "low"
                                ? "info"
                                : "outline";
                        return (
                          <TableRow
                            key={row.id}
                            className="min-h-13.5"
                            data-testid={`backlog-row-${row.key}`}
                          >
                            {canBulkAct ? (
                              <TableCell className="py-3">
                                <Checkbox
                                  checked={selectedKeys.includes(row.key)}
                                  aria-label={t("workItems:bulk.selectItem", {
                                    key: row.key,
                                  })}
                                  onCheckedChange={(checked) =>
                                    handleSelectionChange(
                                      row.key,
                                      Boolean(checked),
                                    )
                                  }
                                />
                              </TableCell>
                            ) : null}
                            <TableCell className="py-3 font-mono text-xs text-muted-foreground">
                              <Button
                                variant="ghost"
                                size="xs"
                                className="px-1.5 font-mono text-xs text-muted-foreground hover:text-foreground"
                                data-testid={`backlog-open-pane-${row.key}`}
                                onClick={() => openSidePane(row.key)}
                              >
                                {row.key}
                              </Button>
                            </TableCell>
                            <TableCell className="py-3">
                              <Link
                                to={routes.workItemDetail.path}
                                params={{ key: row.key }}
                                onClick={(event) => {
                                  if (
                                    event.button === 0 &&
                                    !event.metaKey &&
                                    !event.ctrlKey &&
                                    !event.shiftKey &&
                                    !event.altKey
                                  ) {
                                    event.preventDefault();
                                    openSidePane(row.key);
                                  }
                                }}
                                className="font-medium text-sm text-foreground hover:underline"
                              >
                                {row.title}
                              </Link>
                            </TableCell>
                            <TableCell className="py-3">
                              <Badge variant={priorityVariant} size="sm">
                                {row.priority
                                  ? t(`workItemsExtra:priority.${row.priority}`)
                                  : t("workItems:list.noPriority")}
                              </Badge>
                            </TableCell>
                            <TableCell className="py-3 text-sm text-muted-foreground">
                              {row.assigneeName ??
                                t("workItems:list.unassigned")}
                            </TableCell>
                            {canRank ? (
                              <TableCell className="py-3 text-right">
                                <div className="inline-flex items-center gap-1">
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={rankingBusy || index === 0}
                                    aria-label={t("workItems:board.moveUp", {
                                      key: row.key,
                                      state: group.stateName,
                                    })}
                                    data-testid={`backlog-move-up-${row.key}`}
                                    onClick={() =>
                                      void handleRankMove(
                                        row,
                                        group.items,
                                        "up",
                                        group.stateName,
                                      )
                                    }
                                  >
                                    <ArrowUp
                                      className="size-3.5"
                                      aria-hidden="true"
                                    />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={
                                      rankingBusy ||
                                      index === group.items.length - 1
                                    }
                                    aria-label={t("workItems:board.moveDown", {
                                      key: row.key,
                                      state: group.stateName,
                                    })}
                                    data-testid={`backlog-move-down-${row.key}`}
                                    onClick={() =>
                                      void handleRankMove(
                                        row,
                                        group.items,
                                        "down",
                                        group.stateName,
                                      )
                                    }
                                  >
                                    <ArrowDown
                                      className="size-3.5"
                                      aria-hidden="true"
                                    />
                                  </Button>
                                </div>
                              </TableCell>
                            ) : null}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  );
                })}
              </Table>
            </div>
          )}

          {hasOpenedSidePane.current ? (
            <Suspense fallback={null}>
              <WorkItemSidePane
                itemKey={item}
                onClose={() =>
                  navigate({
                    search: (prev: WorkItemListSearch) => ({
                      ...prev,
                      item: undefined,
                    }),
                    replace: true,
                    resetScroll: false,
                  })
                }
              />
            </Suspense>
          ) : null}

          {project && isCreateOpen && CreateDialogShell ? (
            <CreateDialogShell
              projectId={project.id}
              workspaceId={project.workspaceId}
              initialState={createInitialState}
              onClose={() => setIsCreateOpen(false)}
              finalFocus={() =>
                groupCreateTriggerRef.current?.isConnected
                  ? groupCreateTriggerRef.current
                  : createTriggerRef.current?.isConnected
                    ? createTriggerRef.current
                    : false
              }
            />
          ) : null}
        </ScrollOwnerProvider>
      </div>
    </>
  );
}
