import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  ScrollOwnerProvider,
  useDelayedPending,
} from "@taskdesk/ui";
import { PanelsTopLeft, Rows3, Table2 } from "lucide-react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from "react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { LazyActionTooltip } from "@/components/common/lazy-action-tooltip";
import PageTitle from "@/components/page-title";
import ProjectNotFound from "@/components/project/project-not-found";
import loadWorkItemBoardView, {
  isWorkItemBoardViewLoaded,
  preloadWorkItemBoardView,
} from "@/components/work-item/load-work-item-board-view";
import { preloadWorkItemList } from "@/components/work-item/load-work-item-list";
import loadWorkItemSidePane, {
  warmWorkItemSidePane,
} from "@/components/work-item/load-work-item-side-pane";
import { preloadWorkItemTable } from "@/components/work-item/load-work-item-table";
import { loadedModuleThenable } from "@/components/work-item/loaded-module-thenable";
import { useModuleReady } from "@/components/work-item/use-module-ready";
import WorkItemListLoading from "@/components/work-item/work-item-list-loading";
import {
  WorkItemCreateTriggerPlaceholder,
  WorkItemListControlsPlaceholder,
  WorkItemSelectionTogglePlaceholder,
  WorkItemSortControlPlaceholder,
} from "@/components/work-item/work-item-toolbar-placeholders";
import WorkListChangedNotice from "@/components/work-item/work-list-changed-notice";
import type { WorkItemsResult } from "@/fetchers/work-item/get-work-items";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useGetWorkItems from "@/hooks/queries/work-item/use-get-work-items";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";

import type { WorkItemRealtimeStatus } from "@/hooks/use-native-work-item-realtime";
import {
  parseProjectLayout,
  parseTableColumns,
  useProjectViewPreference,
} from "@/hooks/use-project-view-preference";
import { afterPrimaryContent } from "@/lib/after-primary-content";
import { afterFirstPaint } from "@/lib/i18n/after-first-paint";
import { normalizeCanonicalWorkItemSelection } from "@/lib/normalize-canonical-work-item-selection";
import type { SortField } from "@/lib/sort-tasks";
import {
  WORK_LIST_FIRST_PAINT_WAIT_MS,
  waitForWorkListFirstPaint,
} from "@/lib/work-list-first-paint";
import { prefetchWorkListData } from "@/lib/work-list-prefetch";
import type { WorkItemRow } from "@/types/work-item";

type CreateDialogShellComponent =
  typeof import("@/components/work-item/work-item-create-dialog-shell")["default"];

function preloadWorkItemCreateDialogShell() {
  void import("@/components/work-item/work-item-create-dialog-shell-loader")
    .then(({ preloadWorkItemCreateDialogShell: preload }) => preload())
    .catch(() => undefined);
}

function loadWorkItemCreateDialogShell() {
  return import(
    "@/components/work-item/work-item-create-dialog-shell-loader"
  ).then(({ loadWorkItemCreateDialogShell: load }) => load());
}

/** The board's custom-field grouping options, fetched only for the board layout. */
async function readGroupingFields(workspaceId: string) {
  const { getCustomFields } = await import("@/fetchers/custom-field");
  return getCustomFields(workspaceId);
}

type PendingSidePaneOpen = {
  key: string;
  opener: HTMLElement;
  ready: boolean;
};

function getWorkItemOpener(
  target: EventTarget | null,
): HTMLElement | undefined {
  if (!(target instanceof HTMLElement)) return undefined;
  const opener = target.closest<HTMLElement>("[data-task-id]");
  if (!opener) return undefined;
  const control = target.closest(
    'button, a, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]',
  );
  return control && control !== opener ? undefined : opener;
}

function isWorkItemDragActive(
  target: EventTarget | null,
  opener?: HTMLElement,
): boolean {
  const targetElement = target instanceof HTMLElement ? target : undefined;
  return Boolean(
    targetElement?.closest('[data-task-dragging="true"]') ||
      opener?.closest('[data-task-dragging="true"]'),
  );
}

type WorkItemsPanelModule =
  typeof import("@/components/work-item/work-items-panel");

let workItemsPanelModulePromise: Promise<WorkItemsPanelModule> | undefined;
let workItemsPanelModule: WorkItemsPanelModule | undefined;

/**
 * The panel is HTML-preloaded on a direct visit and requested by `beforeLoad`, so it is usually
 * here before the screen renders. Once it is, `lazy` reads it in the same render (see
 * `loadedModuleThenable`) instead of suspending the route's list area for a pass, which held
 * the first rows back behind React's Suspense reveal throttle (G11 work-list LCP). Direct
 * grouped-list visits also hold first paint within `WORK_LIST_FIRST_PAINT_WAIT_MS` until both
 * initial reads and this panel module settle so `React.lazy` resolves synchronously on commit.
 */
function loadWorkItemsPanel(): Promise<WorkItemsPanelModule> {
  if (workItemsPanelModule) return loadedModuleThenable(workItemsPanelModule);
  if (!workItemsPanelModulePromise) {
    workItemsPanelModulePromise = import(
      "@/components/work-item/work-items-panel"
    ).then(
      (module) => {
        workItemsPanelModule = module;
        return module;
      },
      (error: unknown) => {
        workItemsPanelModulePromise = undefined;
        throw error;
      },
    );
  }
  return workItemsPanelModulePromise;
}

function preloadWorkItemsPanel(): Promise<void> | undefined {
  if (workItemsPanelModule) return undefined;
  return loadWorkItemsPanel().then(
    () => undefined,
    () => undefined,
  );
}

const WorkItemsPanel = lazy(loadWorkItemsPanel);
const WorkItemCreateTrigger = lazy(
  () => import("@/components/work-item/work-item-create-trigger"),
);
// Board layout, the selection switch and the bulk bar are loaded only when the URL or a
// capability asks for them, so the default list route's graph carries none of them (G11).
const WorkItemBoardView = lazy(loadWorkItemBoardView);
const CombinedDescendantsSwitch = lazy(
  () => import("@/components/work-item/combined-descendants-switch"),
);
const SortControl = lazy(() => import("@/components/common/sort-control"));
const GroupControl = lazy(() => import("@/components/common/group-control"));
const BulkAssignToolbar = lazy(
  () => import("@/components/work-item/bulk-assign-toolbar"),
);
// The structured filter editor is only fetched once the user opens it, or when the URL already
// carries a filter, so the default list route's graph does not include it (G11).
const WorkItemListControls = lazy(
  () => import("@/components/work-item/work-item-list-controls"),
);
const SelectionShortcuts = lazy(
  () => import("@/components/work-item/selection-shortcuts"),
);
const WorkItemSelectionToggle = lazy(
  () => import("@/components/work-item/work-item-selection-toggle"),
);
// The side pane (`?item=`) is fetched once the list has rendered (see its loader).
const WorkItemSidePane = lazy(loadWorkItemSidePane);

import {
  type ProjectViewGroup,
  parseWorkItemGroup,
  type WorkItemGroup,
} from "@/lib/project-board-search";
import {
  readProjectLayoutPreference,
  writeProjectLayoutPreference,
} from "@/lib/project-layout-preference";
import {
  parseWorkItemWorkSearch,
  type WorkItemFilterMode,
  type WorkItemListSearch,
  type WorkItemSearchColumn,
  type WorkItemSortDirection,
  type WorkItemSortField,
  type WorkItemWorkSearch,
} from "@/lib/routes";

/**
 * `docs/02-design/screen-inventory.md` "Work — list", "Work — board", and "Work — table" (P1),
 * the v2 work-item screens on the v2 API (`VW-1`, `VW-2`, `VW-19`).
 *
 * `{projectKey}` is the project's `slug` (`work_item.key`'s own prefix,
 * `docs/01-architecture/data-model.md`), not its id -- the API has no
 * "get project by slug" route, so this resolves it client-side from the workspace's
 * project list (the same list the sidebar/nav already fetches), matching how every
 * other v1 screen in this codebase resolves a project from its slug-shaped param.
 */
export const Route = createFileRoute(
  "/_layout/_authenticated/agent/projects/$projectKey/work",
)({
  validateSearch: (raw) => ({
    ...parseWorkItemWorkSearch(normalizeCanonicalWorkItemSelection(raw)),
    ...(raw.layout === undefined && { layout: undefined }),
  }),
  beforeLoad: ({ context, params, search, cause }) => {
    const panelReady = preloadWorkItemsPanel();
    // A table of more than 100 rows renders through the virtualized table; fetched with the
    // data rather than after it, the table's first viewport paints without its full-table
    // fallback pass (G11 work-list render).
    if (search.layout === "table") {
      preloadWorkItemList();
      preloadWorkItemTable();
    }
    if (search.layout === "board") preloadWorkItemBoardView();
    // The main entry preloads this route on a direct visit, so the list's reads start here,
    // before the screen mounts (G11 work-list LCP). A search change on the mounted screen
    // ("stay") leaves fetching to the hooks.
    const reads =
      cause !== "stay"
        ? prefetchWorkListData(context.queryClient, {
            session: context.session,
            projectKey: params.projectKey,
            search: { ...search, layout: search.layout ?? "list" },
          })
        : undefined;
    const workListFirstPaint =
      cause !== "stay" && (search.layout ?? "list") === "list"
        ? reads && panelReady
          ? Promise.all([reads, panelReady]).then(() => undefined)
          : (reads ?? panelReady)
        : undefined;
    return { workListFirstPaint };
  },
  // A direct visit to the grouped list renders once its rows are here, briefly (see
  // `waitForWorkListFirstPaint`), so the preview paints with the shell (G11 work-list LCP).
  loader: ({ context, cause }) =>
    waitForWorkListFirstPaint({ cause, reads: context.workListFirstPaint }),
  // `waitForWorkListFirstPaint` already bounds the first-paint wait to
  // `WORK_LIST_FIRST_PAINT_WAIT_MS` (300 ms); keep the default 150 ms / 300 ms min-hold
  // pending gate from interrupting that window or holding `<PageLoading>` once chunks and
  // reads have landed (G11 work-list LCP).
  pendingMs: WORK_LIST_FIRST_PAINT_WAIT_MS + 100,
  pendingMinMs: 0,
  component: WorkItemsRouteComponent,
});

const selectWorkListSearchWithoutItem = (search: WorkItemWorkSearch) => ({
  layout: search.layout,
  sort: search.sort,
  dir: search.dir,
  sorts: search.sorts,
  filter: search.filter,
  filterMode: search.filterMode,
  columns: search.columns,
  group: search.group,
  combined: search.combined,
});

const selectWorkItemKey = (search: WorkItemWorkSearch) => search.item;

function toControlSortField(field: WorkItemSortField): SortField {
  if (field === "key") return "number";
  if (
    field === "position" ||
    field === "priority" ||
    field === "dueDate" ||
    field === "title"
  ) {
    return field;
  }
  return "position";
}

function ProjectLayoutPreferenceRestorer({
  projectId,
  projectKey,
  layout,
  settled,
  preferredLayout,
  navigate,
}: {
  projectId: string | undefined;
  projectKey: string;
  layout: WorkItemListSearch["layout"] | "board";
  settled: boolean;
  preferredLayout: WorkItemListSearch["layout"] | undefined;
  navigate: ReturnType<typeof Route.useNavigate>;
}) {
  const router = useRouter();
  const status = useRouterState({ select: (state) => state.status });
  const restoredLayoutProjectIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    void status;
    const current = router.state;
    if (
      current.status !== "idle" ||
      !current.matches.some(
        (match) =>
          match.routeId === Route.id && match.params.projectKey === projectKey,
      ) ||
      !projectId ||
      !settled ||
      restoredLayoutProjectIdRef.current === projectId
    )
      return;
    restoredLayoutProjectIdRef.current = projectId;
    if (!("layout" in current.location.search)) {
      const remembered =
        preferredLayout ?? readProjectLayoutPreference(projectId);
      if (preferredLayout)
        writeProjectLayoutPreference(projectId, preferredLayout);
      if (remembered && remembered !== layout) {
        navigate({
          search: (prev: WorkItemListSearch) => ({
            ...prev,
            layout: remembered,
          }),
          replace: true,
        });
      }
    }
  }, [
    projectId,
    projectKey,
    layout,
    navigate,
    settled,
    preferredLayout,
    router,
    status,
  ]);

  return null;
}

function WorkItemSidePaneHost({
  visibleItems,
  onClose,
  onReady,
}: {
  visibleItems: readonly WorkItemRow[] | undefined;
  onClose: () => void;
  onReady: (key?: string) => void;
}) {
  const item = Route.useSearch({ select: selectWorkItemKey });
  // The side pane stays mounted once opened (its close animation and focus return need it).
  // A state latch, not a ref written during render: the React Compiler skips a component that
  // does that (G11 list-to-detail paint).
  const [sidePaneOpened, setSidePaneOpened] = useState(Boolean(item));
  useEffect(() => {
    if (item && !sidePaneOpened) setSidePaneOpened(true);
  }, [item, sidePaneOpened]);
  if (!sidePaneOpened && !item) return null;
  return (
    <Suspense fallback={null}>
      <WorkItemSidePane
        itemKey={item}
        onClose={onClose}
        onReady={onReady}
        listRow={
          item ? visibleItems?.find((row) => row.key === item) : undefined
        }
      />
    </Suspense>
  );
}

function WorkItemsRouteComponent() {
  const { projectKey } = Route.useParams();
  return <ProjectWorkItemsRoute key={projectKey} projectKey={projectKey} />;
}

function ProjectWorkItemsRoute({ projectKey }: { projectKey: string }) {
  const { t } = useTranslation();
  const {
    layout = "list",
    sort,
    dir,
    sorts,
    filter,
    filterMode,
    columns: urlColumns,
    group: urlGroup,
    combined,
  } = Route.useSearch({
    select: selectWorkListSearchWithoutItem,
    structuralSharing: true,
  });
  const group: WorkItemGroup = urlGroup ?? "state";
  const combinedActive = combined === "descendants" && group === "state";
  const combinedGroupMismatch = combined === "descendants" && group !== "state";
  const isFiltered = !!filter?.trim();
  const boardSort = isFiltered && sort === "position" ? "key" : sort;
  const boardDir = isFiltered && sort === "position" ? "asc" : dir;
  const navigate = Route.useNavigate();
  const routeContentRef = useRef<HTMLDivElement>(null);
  const openerCandidateRef = useRef<HTMLElement | undefined>(undefined);
  const pendingSidePaneOpenRef = useRef<PendingSidePaneOpen | undefined>(
    undefined,
  );
  const readySidePaneKeyRef = useRef<string | undefined>(undefined);
  const rememberWorkItemOpener = useCallback((target: EventTarget | null) => {
    const opener = getWorkItemOpener(target);
    if (!opener || isWorkItemDragActive(target, opener)) {
      openerCandidateRef.current = undefined;
      return;
    }
    openerCandidateRef.current = opener;
    queueMicrotask(() => {
      if (openerCandidateRef.current === opener) {
        openerCandidateRef.current = undefined;
      }
    });
  }, []);
  const openSidePane = useCallback(
    (key: string) => {
      const opener =
        openerCandidateRef.current ?? getWorkItemOpener(document.activeElement);
      openerCandidateRef.current = undefined;
      const pendingOpen =
        opener?.isConnected &&
        !isWorkItemDragActive(document.activeElement, opener)
          ? {
              key,
              opener,
              ready: readySidePaneKeyRef.current === key,
            }
          : undefined;
      pendingSidePaneOpenRef.current = pendingOpen;
      const navigation = navigate({
        search: (prev: WorkItemListSearch) => ({ ...prev, item: key }),
        replace: true,
        resetScroll: false,
      });
      if (navigation && typeof navigation.then === "function") {
        void navigation.catch(() => {
          if (pendingSidePaneOpenRef.current === pendingOpen) {
            pendingSidePaneOpenRef.current = undefined;
          }
        });
      }
    },
    [navigate],
  );
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  // The dialog composition is warmed by the create trigger once it is visible (G11), so create
  // intent opens it as soon as it is clicked; its query-heavy form is a further dynamic module.
  const [CreateDialogShell, setCreateDialogShell] =
    useState<CreateDialogShellComponent>();
  const [createDialogLoad, setCreateDialogLoad] = useState<
    "idle" | "loading" | "failed"
  >("idle");
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const loadedSelectionKeys = useRef(new Set<string>());
  // Per-row selection controls cost 500 Base UI checkboxes on a full list (G11), so they exist
  // only while the user is in selection mode.
  const [selectionMode, setSelectionMode] = useState(false);
  const [createIntentProjectContext, setCreateIntentProjectContext] =
    useState<string>();
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  // Kaneo's per-column "+" (P1R2-2): the column the dialog creates into, and its button for
  // focus return. Both are cleared by the header trigger.
  const columnCreateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [createInitialState, setCreateInitialState] = useState<{
    id: string;
    name: string;
  }>();
  // Not needed to paint (G11); toolbar controls and create dialog warm after primary data paints.
  useEffect(() => {
    const abort = new AbortController();
    // Once loaded, the loader returns a bare synchronous thenable (no `catch`).
    const preloadSidePane = () =>
      Promise.resolve(loadWorkItemSidePane()).catch(() => undefined);
    // Downloaded from the moment the rows are on screen, so a row opened right away does not
    // wait for the pane's module before anything paints (G11 list-to-detail paint).
    afterPrimaryContent({
      signal: abort.signal,
      onPrimaryContentReady: () => {
        void preloadSidePane();
      },
    })
      .then(preloadSidePane, () => undefined)
      // Once the list has settled (rows painted, main thread idle) load the body and detail
      // chunks, unless the user is on Save-Data or a slow link or has left.
      .then(() => warmWorkItemSidePane(abort.signal));
    return () => abort.abort();
  }, []);
  const focusRestoreGenerationRef = useRef(0);
  const pendingFocusRestoreRef = useRef<
    | {
        generation: number;
        projectContext: string | undefined;
      }
    | undefined
  >(undefined);
  const [realtimeProjectId, setRealtimeProjectId] = useState<string>();
  const [realtimeStatus, setRealtimeStatus] = useState<{
    projectId: string;
    status: WorkItemRealtimeStatus;
  }>();
  const [boardFilterError, setBoardFilterError] = useState<unknown>();
  // The per-operation capability union is reported by the lazy selection toggle. It only
  // decides which controls render; the server enforces each bulk write.
  const [canBulkAct, setCanBulkAct] = useState(false);
  const canBulkAssign = canBulkAct && selectionMode;

  const {
    data: workspace,
    isLoading: isWorkspaceLoading,
    isError: isWorkspaceError,
  } = useActiveWorkspace();

  const {
    data: projects,
    isLoading: isProjectsLoading,
    isError: isProjectsError,
    refetch: refetchProjects,
  } = useGetProjects({ workspaceId: workspace?.id ?? "" });

  const project = projects?.find((candidate) => candidate.slug === projectKey);
  const groupingFieldsQuery = useQuery({
    queryKey: ["custom-fields", workspace?.id ?? "", false],
    queryFn: () => readGroupingFields(workspace?.id ?? ""),
    enabled: layout === "board" && Boolean(workspace?.id),
    staleTime: 30_000,
  });
  const customGroupingFields = (groupingFieldsQuery.data?.data ?? []).filter(
    (field) =>
      field.deletedAt === null &&
      field.visibility.some((entry) => entry.visible),
  );
  const registeredCustomField = group.startsWith("cf.")
    ? customGroupingFields.find((field) => `cf.${field.key}` === group)
    : undefined;
  const boardGroup: WorkItemGroup =
    group.startsWith("cf.") && !registeredCustomField ? "state" : group;
  const groupOptions: WorkItemGroup[] = [
    "state",
    "assignee",
    "priority",
    "label",
    ...customGroupingFields.map((field) => `cf.${field.key}` as const),
  ];
  const groupLabels = Object.fromEntries([
    ...customGroupingFields.map((field) => [`cf.${field.key}`, field.name]),
    ...(group.startsWith("cf.") && !registeredCustomField
      ? [[group, t("workItems:board.groupUnavailable")]]
      : []),
  ]);
  // `VW-19`: the chosen columns persist per person and project; a `columns` URL always wins.
  const columnsPreference = useProjectViewPreference({
    projectId: project?.id,
    name: "columns",
    parse: parseTableColumns,
  });
  const columns = urlColumns ?? columnsPreference.value;
  const setColumnsPreference = columnsPreference.set;
  const projectNotFound =
    !isWorkspaceLoading && !isProjectsLoading && !!projects && !project;
  const projectContext =
    project?.workspaceId && project.id
      ? `${project.workspaceId}:${project.id}`
      : undefined;
  const projectContextRef = useRef(projectContext);
  const isCreateOpenForProject =
    isCreateOpen && createIntentProjectContext === projectContext;

  useLayoutEffect(() => {
    if (projectContextRef.current === projectContext) return;
    projectContextRef.current = projectContext;
    focusRestoreGenerationRef.current += 1;
    pendingFocusRestoreRef.current = undefined;
    setIsCreateOpen(false);
    setCreateIntentProjectContext(undefined);
    setSelectedKeys([]);
    setSelectionMode(false);
    loadedSelectionKeys.current = new Set();
  }, [projectContext]);

  useLayoutEffect(
    () => () => {
      focusRestoreGenerationRef.current += 1;
    },
    [],
  );

  const closeCreateDialog = useCallback(() => {
    const closedProjectContext = projectContextRef.current;
    const generation = ++focusRestoreGenerationRef.current;
    pendingFocusRestoreRef.current = {
      generation,
      projectContext: closedProjectContext,
    };
    setIsCreateOpen(false);
    setCreateIntentProjectContext(undefined);
  }, []);
  const getCreateDialogFinalFocus = useCallback(() => {
    const pending = pendingFocusRestoreRef.current;
    const trigger = columnCreateTriggerRef.current?.isConnected
      ? columnCreateTriggerRef.current
      : createTriggerRef.current;
    if (
      !pending ||
      pending.generation !== focusRestoreGenerationRef.current ||
      pending.projectContext !== projectContextRef.current ||
      !trigger?.isConnected
    ) {
      return false;
    }
    pendingFocusRestoreRef.current = undefined;
    return trigger;
  }, []);
  const openCreateDialog = useCallback(
    (
      initialState?: { id: string; name: string },
      trigger?: HTMLButtonElement,
    ) => {
      if (!project?.id || !projectContext) return;
      columnCreateTriggerRef.current = trigger ?? null;
      setCreateInitialState(initialState);
      focusRestoreGenerationRef.current += 1;
      pendingFocusRestoreRef.current = undefined;
      setIsCreateOpen(true);
      setCreateIntentProjectContext(projectContext);
      setCreateDialogLoad("loading");
      loadWorkItemCreateDialogShell().then(
        (module) => {
          setCreateDialogShell(() => module.default);
          setCreateDialogLoad("idle");
        },
        () => {
          setCreateDialogLoad("failed");
          setIsCreateOpen(false);
          setCreateIntentProjectContext(undefined);
        },
      );
    },
    [project?.id, projectContext],
  );
  const openCreateDialogInState = useCallback(
    (state: { id: string; name: string }, trigger: HTMLButtonElement) =>
      openCreateDialog(state, trigger),
    [openCreateDialog],
  );

  const isTabularLayout = layout === "list" || layout === "table";
  // The board mounts with an ordinary update once its module is here, not as a Suspense retry
  // (see `useModuleReady`).
  const boardModuleReady = useModuleReady(
    loadWorkItemBoardView,
    isWorkItemBoardViewLoaded,
    layout === "board",
  );

  const {
    data: workItemsResult,
    isLoading: isWorkItemsLoading,
    isError: isWorkItemsError,
    error: workItemsError,
    refetch: refetchWorkItems,
    hasNextPage: hasMoreWorkItems,
    isFetchingNextPage: isLoadingMoreWorkItems,
    isLoadMoreError,
    isCursorChanged,
    restartFromFirstPage,
    isPlaceholderData,
    fetchNextPage: fetchMoreWorkItems,
    hasNewerChanges,
    refreshChangedList,
  } = useGetWorkItems({
    projectId: project?.id,
    projectSlug: project?.slug,
    workspaceId: workspace?.id,
    filter,
    columns,
    sort,
    dir,
    sorts,
    enabled: isTabularLayout,
    realtimeStatus:
      realtimeStatus && realtimeStatus.projectId === project?.id
        ? realtimeStatus.status
        : "connecting",
  });
  const isLoading =
    isWorkspaceLoading ||
    isProjectsLoading ||
    (!!project && isWorkItemsLoading);
  const [toolbarReady, setToolbarReady] = useState(
    () => !(layout === "list" && !isFiltered),
  );
  const showToolbarControls = toolbarReady || layout !== "list" || isFiltered;
  const createDialogPreloadedRef = useRef(false);
  // Defer secondary toolbar chunks until the unfiltered list's primary rows have committed a paint frame (G11 LCP).
  useEffect(() => {
    if (showToolbarControls) return;
    if (isWorkspaceLoading || isProjectsLoading || isWorkItemsLoading) return;
    let cancelled = false;
    let innerFrame = 0;
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        if (!cancelled) setToolbarReady(true);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(outerFrame);
      if (innerFrame) cancelAnimationFrame(innerFrame);
    };
  }, [
    showToolbarControls,
    isWorkspaceLoading,
    isProjectsLoading,
    isWorkItemsLoading,
  ]);
  // Not needed to paint (G11), but create intent should open the dialog without a network wait,
  // so fetch it after first paint once the toolbar controls have mounted.
  useEffect(() => {
    if (createDialogPreloadedRef.current || !showToolbarControls) return;
    let cancelled = false;
    void afterFirstPaint().then(() => {
      if (!cancelled && !createDialogPreloadedRef.current) {
        createDialogPreloadedRef.current = true;
        preloadWorkItemCreateDialogShell();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [showToolbarControls]);
  // A missing or out-of-reach Project is not a load failure: it gets the not-found denial
  // below instead of the Retry alert, since a retry cannot help.
  const isError = isWorkspaceError || isProjectsError || isWorkItemsError;
  const boardModulePlaceholder = useDelayedPending(
    Boolean(project && !isTabularLayout && !boardModuleReady),
  );

  useEffect(() => {
    if (!project?.id) return;
    setRealtimeProjectId(project.id);
    setRealtimeStatus({ projectId: project.id, status: "connecting" });
  }, [project?.id]);

  // Restore the user's last-used layout for this project (`VW-2`) when navigating to the
  // work route without an explicit `?layout=` search parameter. The server preference
  // (`layout.<projectId>`) wins so it follows the person across browsers and devices; this
  // browser's own memory is the fallback while signed out, offline or never synced.
  const layoutPreference = useProjectViewPreference({
    projectId: project?.id,
    name: "layout",
    parse: parseProjectLayout,
  });

  const handleRealtimeAvailabilityChange = useCallback(
    (projectId: string, status: WorkItemRealtimeStatus) => {
      if (projectId !== project?.id) return;
      setRealtimeStatus({ projectId, status });
    },
    [project?.id],
  );

  const handleSortChange = useCallback(
    (nextSort: WorkItemSortField, nextDir: WorkItemSortDirection) => {
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          sort: nextSort,
          dir: nextDir,
          sorts: undefined,
        }),
        replace: true,
      });
    },
    [navigate],
  );

  const handleSortsChange = useCallback(
    (
      nextSorts: { field: WorkItemSortField; order: WorkItemSortDirection }[],
    ) => {
      const primary = nextSorts[0] ?? {
        field: "key" as const,
        order: "asc" as const,
      };
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          sort: primary.field,
          dir: primary.order,
          sorts: nextSorts.length > 1 ? nextSorts : undefined,
        }),
        replace: true,
      });
    },
    [navigate],
  );

  // The filter bar pushes the first change of a session and replaces the rest, so the back
  // button is not buried under one entry per click (`VW-1`).
  const handleFilterApply = useCallback(
    (nextFilter: string, options?: { replace?: boolean }) => {
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          filter: nextFilter.trim() ? nextFilter : undefined,
        }),
        replace: options?.replace ?? false,
      });
    },
    [navigate],
  );

  const handleFilterModeChange = useCallback(
    (nextMode: WorkItemFilterMode) => {
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          filterMode: nextMode,
        }),
      });
    },
    [navigate],
  );

  const handleColumnsChange = useCallback(
    (nextColumns: WorkItemSearchColumn[] | undefined) => {
      setColumnsPreference(nextColumns?.length ? nextColumns : null);
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          columns: nextColumns?.length ? nextColumns : undefined,
        }),
        replace: true,
      });
    },
    [navigate, setColumnsPreference],
  );

  const setLayoutPreference = layoutPreference.set;
  const layoutProjectId = project?.id;
  const handleLayoutChange = useCallback(
    (nextLayout: WorkItemListSearch["layout"]) => {
      if (layoutProjectId) {
        writeProjectLayoutPreference(layoutProjectId, nextLayout);
        setLayoutPreference(nextLayout);
      }
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          layout: nextLayout,
        }),
        replace: true,
      });
    },
    [navigate, layoutProjectId, setLayoutPreference],
  );

  // `VW-13`: the grouping lives in the URL (`VW-1`) and survives a layout switch; the default
  // (state) is never written.
  const handleGroupChange = useCallback(
    (nextGroup: ProjectViewGroup) => {
      const workItemGroup = parseWorkItemGroup(nextGroup);
      if (!workItemGroup) return;
      navigate({
        search: (prev: WorkItemListSearch) => ({
          ...prev,
          group: workItemGroup === "state" ? undefined : workItemGroup,
        }),
        replace: true,
      });
    },
    [navigate],
  );

  const handleCombinedChange = useCallback(() => {
    navigate({
      search: (prev: WorkItemWorkSearch) => ({
        ...prev,
        combined: prev.combined === "descendants" ? undefined : "descendants",
      }),
      replace: true,
    });
  }, [navigate]);

  const handleCloseSidePane = useCallback(() => {
    pendingSidePaneOpenRef.current = undefined;
    navigate({
      search: (prev: WorkItemListSearch) => ({
        ...prev,
        item: undefined,
      }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);

  const handleSidePaneReady = useCallback((key?: string) => {
    readySidePaneKeyRef.current = key;
    const pendingOpen = pendingSidePaneOpenRef.current;
    if (pendingOpen && pendingOpen.key === key) pendingOpen.ready = true;
  }, []);

  const handlePendingSidePaneKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Enter") {
        if (
          event.defaultPrevented ||
          event.repeat ||
          event.ctrlKey ||
          event.metaKey
        ) {
          return;
        }
        rememberWorkItemOpener(event.target);
        return;
      }

      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.nativeEvent.isComposing
      ) {
        return;
      }

      const pendingOpen = pendingSidePaneOpenRef.current;
      if (!pendingOpen || pendingOpen.ready) return;
      if (
        !pendingOpen.opener.isConnected ||
        !routeContentRef.current?.contains(pendingOpen.opener)
      ) {
        pendingSidePaneOpenRef.current = undefined;
        return;
      }
      if (
        getWorkItemOpener(event.target) !== pendingOpen.opener ||
        document.querySelector('[data-task-dragging="true"]')
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      handleCloseSidePane();
    },
    [handleCloseSidePane, rememberWorkItemOpener],
  );

  const handleWorkItemClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) {
        return;
      }
      rememberWorkItemOpener(event.target);
    },
    [rememberWorkItemOpener],
  );

  useEffect(
    () => () => {
      openerCandidateRef.current = undefined;
      pendingSidePaneOpenRef.current = undefined;
      readySidePaneKeyRef.current = undefined;
    },
    [],
  );

  const handleRetry = useCallback(() => {
    refetchProjects();
    if (project) refetchWorkItems();
  }, [project, refetchProjects, refetchWorkItems]);

  const handleLoadMore = useCallback(() => {
    void fetchMoreWorkItems();
  }, [fetchMoreWorkItems]);

  const handleRestartFromFirstPage = useCallback(() => {
    void restartFromFirstPage();
  }, [restartFromFirstPage]);

  const handleSelectionChange = useCallback((key: string, checked: boolean) => {
    setSelectedKeys((current) =>
      checked
        ? current.includes(key) || current.length >= 500
          ? current
          : [...current, key]
        : current.filter((selected) => selected !== key),
    );
  }, []);

  const visibleItems = isTabularLayout ? workItemsResult?.items : undefined;
  const handleSelectAll = useCallback(
    (checked: boolean) => {
      const keys = (visibleItems ?? [])
        .filter((item) => !item.unavailableFields.includes("key"))
        .map((item) => item.key);
      setSelectedKeys((current) =>
        checked
          ? [...new Set([...current, ...keys])].slice(0, 500)
          : current.filter((key) => !keys.includes(key)),
      );
    },
    [visibleItems],
  );

  // A selected item that has left the loaded set (deleted, moved out of reach, reassigned
  // away) must not stay selected: the bulk bar would count and send a key the user can no
  // longer see. The board view reports its own loaded set through the same callback.
  const pruneSelection = useCallback((present: Set<string>) => {
    loadedSelectionKeys.current = present;
    setSelectedKeys((current) =>
      current.every((key) => present.has(key))
        ? current
        : current.filter((key) => present.has(key)),
    );
  }, []);
  useEffect(() => {
    if (visibleItems) {
      pruneSelection(
        new Set(
          visibleItems
            .filter((item) => !item.unavailableFields.includes("key"))
            .map((item) => item.key),
        ),
      );
    }
  }, [visibleItems, pruneSelection]);

  const selectLoadedKeys = useCallback(() => {
    setSelectionMode(true);
    setSelectedKeys([...loadedSelectionKeys.current].slice(0, 500));
  }, []);
  const clearBulkSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedKeys([]);
  }, []);
  const [hasEnteredSelectionMode, setHasEnteredSelectionMode] = useState(false);
  const toggleSelectionMode = useCallback(() => {
    setHasEnteredSelectionMode(true);
    setSelectionMode((on) => !on);
    setSelectedKeys([]);
  }, []);
  // One polite region for selection state (accessibility.md): entering or leaving the mode and
  // every change of the selected count.
  const selectionAnnouncement = selectionMode
    ? selectedKeys.length > 0
      ? t("workItems:bulk.selected", { count: selectedKeys.length })
      : t("workItems:bulk.modeOn")
    : hasEnteredSelectionMode
      ? t("workItems:bulk.modeOff")
      : "";

  const combinedButton = (
    <Suspense fallback={<span className="inline-block h-5 w-44" />}>
      <CombinedDescendantsSwitch
        checked={combinedActive}
        disabled={group !== "state"}
        onChange={handleCombinedChange}
      />
    </Suspense>
  );

  if (projectNotFound)
    return (
      <>
        <PageTitle title={t("workItems:list.pageTitle")} />
        <ProjectNotFound />
      </>
    );

  return (
    <>
      <PageTitle
        title={
          project
            ? t("workItems:list.pageTitleWithProject", {
                project: project.name,
              })
            : t("workItems:list.pageTitle")
        }
      />
      <div
        ref={routeContentRef}
        className="flex h-full min-h-0 min-w-0 w-full flex-col overflow-y-auto"
        data-scroll-owner="virtualized"
        onClickCapture={handleWorkItemClickCapture}
        onKeyDownCapture={handlePendingSidePaneKeyDownCapture}
      >
        <ScrollOwnerProvider>
          <p className="sr-only" role="status" aria-live="polite">
            {selectionAnnouncement}
          </p>
          <h1 className="sr-only">
            {project ? project.name : projectKey} ·{" "}
            {t("workItems:list.heading")}
          </h1>
          <div className="border-border/80 border-b bg-card/80 backdrop-blur supports-[backdrop-filter]:bg-card/70">
            <div className="flex min-h-11 items-center px-3 py-2 md:px-5">
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {showToolbarControls ? (
                    <>
                      <Suspense fallback={<WorkItemListControlsPlaceholder />}>
                        <WorkItemListControls
                          filter={filter ?? ""}
                          mode={filterMode ?? "visual"}
                          workItemsError={
                            layout === "board"
                              ? boardFilterError
                              : workItemsError
                          }
                          onModeChange={handleFilterModeChange}
                          onApply={handleFilterApply}
                          columns={columns}
                          onColumnsChange={
                            layout === "table" ? handleColumnsChange : undefined
                          }
                          workspaceId={workspace?.id}
                          projectSlug={project?.slug}
                          sort={sort}
                          dir={dir}
                        />
                      </Suspense>
                      <Suspense fallback={<WorkItemSortControlPlaceholder />}>
                        <SortControl
                          fields={
                            layout === "board" && isFiltered
                              ? ["title", "priority", "dueDate", "number"]
                              : [
                                  "position",
                                  "title",
                                  "priority",
                                  "dueDate",
                                  "number",
                                ]
                          }
                          sort={{
                            field: toControlSortField(
                              layout === "board" ? boardSort : sort,
                            ),
                            direction: layout === "board" ? boardDir : dir,
                          }}
                          onSortChange={(next) => {
                            if (next.field === "createdAt") return;
                            handleSortChange(
                              next.field === "number" ? "key" : next.field,
                              next.direction,
                            );
                          }}
                        />
                      </Suspense>
                    </>
                  ) : (
                    <>
                      <WorkItemListControlsPlaceholder />
                      <WorkItemSortControlPlaceholder />
                    </>
                  )}
                  {layout === "board" ? (
                    <>
                      {!combinedActive ? (
                        <Suspense fallback={null}>
                          <GroupControl
                            group={group}
                            onGroupChange={handleGroupChange}
                            groups={groupOptions}
                            groupLabels={groupLabels}
                          />
                        </Suspense>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {t("workItems:board.combinedScope")}
                        </span>
                      )}
                      {group !== "state" ? (
                        // A disabled Button ignores pointer events, so the reason tooltip sits on a wrapper.
                        <LazyActionTooltip
                          label={t(
                            "workItems:board.combinedStateGroupingRequired",
                          )}
                        >
                          <span className="inline-flex">{combinedButton}</span>
                        </LazyActionTooltip>
                      ) : (
                        combinedButton
                      )}
                    </>
                  ) : null}
                </div>
                <div className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-2 sm:w-auto">
                  {project && showToolbarControls ? (
                    <Suspense fallback={<WorkItemSelectionTogglePlaceholder />}>
                      <WorkItemSelectionToggle
                        workspaceId={project.workspaceId}
                        projectId={project.id}
                        selectionMode={selectionMode}
                        onToggle={toggleSelectionMode}
                        onCapabilityChange={setCanBulkAct}
                      />
                    </Suspense>
                  ) : project || isWorkspaceLoading || isProjectsLoading ? (
                    <WorkItemSelectionTogglePlaceholder />
                  ) : null}
                  <fieldset
                    aria-label={t("workItems:list.layoutGroup")}
                    className="m-0 inline-flex min-w-0 items-center gap-0.5 rounded-[10px] border-0 bg-muted p-[3px] max-sm:order-first"
                  >
                    {(
                      [
                        ["board", PanelsTopLeft, "tasks:view.board"],
                        ["list", Rows3, "tasks:view.list"],
                        ["table", Table2, "workItems:list.tableLayout"],
                      ] as const
                    ).map(([mode, Icon, label]) => (
                      <Button
                        key={mode}
                        variant="ghost"
                        type="button"
                        className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition-colors ${layout === mode ? "bg-card text-foreground shadow-xs/5" : "text-muted-foreground hover:text-foreground"}`}
                        aria-pressed={layout === mode}
                        onClick={() => handleLayoutChange(mode)}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {t(label)}
                      </Button>
                    ))}
                  </fieldset>
                  {project && showToolbarControls ? (
                    <Suspense fallback={<WorkItemCreateTriggerPlaceholder />}>
                      <WorkItemCreateTrigger
                        workspaceId={project.workspaceId}
                        projectId={project.id}
                        buttonRef={createTriggerRef}
                        pending={createDialogLoad === "loading"}
                        onClick={() => openCreateDialog()}
                      />
                    </Suspense>
                  ) : project || isWorkspaceLoading || isProjectsLoading ? (
                    <WorkItemCreateTriggerPlaceholder />
                  ) : null}
                </div>
              </div>
            </div>
          </div>
          {createDialogLoad === "failed" ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 text-sm"
            >
              <span>{t("workItems:create.loadFailed")}</span>
              {/* A failed dynamic import is remembered by the browser for this document, so a
                second attempt cannot succeed; a reload is the retry that works. */}
              <Button
                size="sm"
                variant="outline"
                onClick={() => window.location.reload()}
              >
                {t("workItems:create.reload")}
              </Button>
            </div>
          ) : null}
          {project && selectedKeys.length > 0 && canBulkAssign ? (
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
                onClear={clearBulkSelection}
              />
            </Suspense>
          ) : null}
          {combinedGroupMismatch ? (
            <Alert variant="warning" role="status">
              <AlertDescription>
                {t("workItems:board.combinedStateGroupingRequired")}
              </AlertDescription>
            </Alert>
          ) : null}
          {isTabularLayout && hasNewerChanges ? (
            <WorkListChangedNotice
              onRefresh={() => void refreshChangedList()}
            />
          ) : null}
          {isTabularLayout ? (
            <Suspense fallback={<WorkItemListLoading visible />}>
              <WorkItemsPanel
                layout={layout === "list" ? "list" : "table"}
                project={project}
                workItemsResult={workItemsResult as WorkItemsResult | undefined}
                isLoading={isLoading}
                isError={isError}
                realtimeProjectId={realtimeProjectId}
                realtimeStatus={realtimeStatus}
                sort={sort}
                dir={dir}
                sorts={sorts}
                onSortChange={handleSortChange}
                onSortsChange={handleSortsChange}
                onRealtimeAvailabilityChange={handleRealtimeAvailabilityChange}
                onRetry={handleRetry}
                columns={columns}
                isFiltered={isFiltered}
                hasMore={hasMoreWorkItems}
                onLoadMore={handleLoadMore}
                isLoadingMore={isLoadingMoreWorkItems}
                isLoadMoreError={isLoadMoreError}
                isCursorChanged={isCursorChanged}
                onRestartFromFirstPage={handleRestartFromFirstPage}
                isPlaceholderData={isPlaceholderData}
                selectedKeys={selectedKeys}
                canBulkAssign={canBulkAssign}
                onSelectionChange={handleSelectionChange}
                onSelectAll={handleSelectAll}
                onOpenItem={openSidePane}
                onCreateInState={openCreateDialogInState}
              />
            </Suspense>
          ) : !isError &&
            project &&
            (!boardModuleReady || boardModulePlaceholder) ? (
            <div
              style={{
                visibility: boardModulePlaceholder ? "visible" : "hidden",
              }}
            >
              <WorkItemListLoading visible={boardModulePlaceholder} />
            </div>
          ) : project ? (
            <Suspense fallback={<WorkItemListLoading visible />}>
              <WorkItemBoardView
                group={boardGroup}
                customField={registeredCustomField}
                sort={boardSort}
                dir={boardDir}
                project={project}
                workspaceId={workspace?.id}
                filter={filter}
                combined={combinedActive}
                realtimeProjectId={realtimeProjectId}
                realtimeStatus={realtimeStatus}
                onRealtimeAvailabilityChange={handleRealtimeAvailabilityChange}
                canSelect={canBulkAssign}
                selectedKeys={selectedKeys}
                onSelectionChange={handleSelectionChange}
                onPruneSelection={pruneSelection}
                onOpenItem={openSidePane}
                onErrorChange={setBoardFilterError}
                onCreateInState={
                  boardGroup === "state" ? openCreateDialogInState : undefined
                }
              />
            </Suspense>
          ) : (
            <Suspense fallback={<WorkItemListLoading visible />}>
              <WorkItemsPanel
                layout="table"
                project={project}
                workItemsResult={undefined}
                isLoading={isLoading}
                isError={isError}
                realtimeProjectId={realtimeProjectId}
                realtimeStatus={realtimeStatus}
                sort={sort}
                dir={dir}
                sorts={sorts}
                onSortChange={handleSortChange}
                onSortsChange={handleSortsChange}
                onRealtimeAvailabilityChange={handleRealtimeAvailabilityChange}
                onRetry={handleRetry}
              />
            </Suspense>
          )}
          <WorkItemSidePaneHost
            visibleItems={visibleItems}
            onClose={handleCloseSidePane}
            onReady={handleSidePaneReady}
          />
          <ProjectLayoutPreferenceRestorer
            projectId={project?.id}
            projectKey={projectKey}
            layout={layout}
            settled={layoutPreference.settled}
            preferredLayout={layoutPreference.value}
            navigate={navigate}
          />
          <Suspense fallback={null}>
            <SelectionShortcuts
              enabled={canBulkAct && !isCreateOpenForProject}
              selectAll={selectLoadedKeys}
              clearSelection={clearBulkSelection}
            />
          </Suspense>
          {project && isCreateOpenForProject && CreateDialogShell ? (
            <CreateDialogShell
              projectId={project.id}
              workspaceId={project.workspaceId}
              onClose={closeCreateDialog}
              finalFocus={getCreateDialogFinalFocus}
              initialState={createInitialState}
            />
          ) : null}
        </ScrollOwnerProvider>
      </div>
    </>
  );
}
