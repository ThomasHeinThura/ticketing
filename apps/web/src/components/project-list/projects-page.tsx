import { Link, useNavigate } from "@tanstack/react-router";
import { isPastDue } from "@taskdesk/domain/due-date";
import {
  Badge,
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  LoadingStatus,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
  useIsMobile,
} from "@taskdesk/ui";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  LayoutGrid,
  ListFilter,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
} from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import WorkspaceLayout from "@/components/common/workspace-layout";
import { ErrorDisplay } from "@/components/errors/error-display";
import PageTitle from "@/components/page-title";
import { JoinProject } from "@/components/project/join-project";
import { ProjectListSortPinControls } from "@/components/project-list/project-list-controls";
import {
  filterProjectsForDisplay,
  intersectProjectListPreference,
  moveProjectByOffsetInPreference,
  moveProjectInPreference,
  partitionProjectsForDisplay,
  pinProjectInPreference,
  projectListMoveAvailability,
  resolveEffectiveProjectListKind,
  unpinProjectInPreference,
} from "@/components/project-list/project-list-order";
import { loadedModuleThenable } from "@/components/work-item/loaded-module-thenable";
import ResizeHandle from "@/components/work-item/work-item-column-resize-handle";
import icons from "@/constants/project-icons";
import { shortcuts } from "@/constants/shortcuts";
import useRestoreProject from "@/hooks/mutations/project/use-restore-project";
import useUnarchiveProject from "@/hooks/mutations/project/use-unarchive-project";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import { useDeferredEnhancement } from "@/hooks/use-deferred-enhancement";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useLiveAnnouncement } from "@/hooks/use-live-announcement";
import { useProjectListPreference } from "@/hooks/use-project-list-preference";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { formatDateMedium, formatDueDateMedium } from "@/lib/format";
import { HttpError } from "@/lib/http-error";
import type { AgentHomeKindFilter } from "@/lib/routes";
import { toast } from "@/lib/toast";
import { useUserPreferencesStore } from "@/store/user-preferences";

const CreateProjectModal = lazy(
  () => import("@/components/shared/modals/create-project-modal"),
);

type ProjectsPageSortableModule =
  typeof import("@/components/project-list/projects-page-sortable");
let projectsPageSortablePromise:
  | Promise<ProjectsPageSortableModule>
  | undefined;
let projectsPageSortableModule: ProjectsPageSortableModule | undefined;
function loadProjectsPageSortable(): Promise<ProjectsPageSortableModule> {
  if (projectsPageSortableModule)
    return loadedModuleThenable(projectsPageSortableModule);
  if (projectsPageSortablePromise) return projectsPageSortablePromise;
  projectsPageSortablePromise = import(
    "@/components/project-list/projects-page-sortable"
  ).then(
    (module) => {
      projectsPageSortableModule = module;
      return module;
    },
    (error) => {
      projectsPageSortablePromise = undefined;
      throw error;
    },
  );
  return projectsPageSortablePromise;
}
const ProjectsPageSortableTable = lazy(loadProjectsPageSortable);

const projectColumns = ["title", "progress", "dueDate", "status"] as const;
const recoveryColumns = ["title", "status", "actions"] as const;
const minWidth = {
  title: 160,
  progress: 136,
  dueDate: 112,
  status: 112,
  actions: 128,
};

type ProjectsPageView = "active" | "archived" | "deleted";
type ProjectsListView = "grid" | "table";

/** Preserve automatic sizing until the first adjustment, then freeze the other
 * measured columns so that resizing one divider does not move its neighbours. */
function ProjectsTable({
  view = "active",
  children,
}: {
  view?: ProjectsPageView;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const table = useRef<HTMLTableElement>(null);
  const columns = view === "active" ? projectColumns : recoveryColumns;
  const saved = useUserPreferencesStore((state) =>
    view === "active" ? state.projectColumns : state.recoveryColumns,
  );
  const save = useUserPreferencesStore((state) => state.setProjectColumns);
  const [preview, setPreview] = useState<{
    index: number;
    widths: number[];
  }>();
  const committed =
    Array.isArray(saved) &&
    saved.length === columns.length &&
    saved.every(
      (n, i) => Number.isFinite(n) && n >= minWidth[columns[i]] && n <= 1600,
    )
      ? saved
      : undefined;
  const widths = preview?.widths ?? committed;
  function measureWidths() {
    const cells = table.current?.tHead?.rows[0]?.cells;
    return columns.map((column, i) => {
      const raw =
        cells && cells.length === columns.length
          ? Math.round(cells[i].getBoundingClientRect().width)
          : minWidth[column];
      return Math.min(1600, Math.max(minWidth[column], raw));
    });
  }
  return (
    <Table
      ref={table}
      data-testid={
        view === "active"
          ? "g13-projects-content"
          : view === "archived"
            ? "workspace-projects-archived"
            : "workspace-projects-recovery"
      }
      scrollLabel={t("workspace:projects.pageTitle")}
      className={cn(
        view === "active" &&
          !widths &&
          "max-sm:mx-4 max-sm:w-[calc(100%-2rem)]",
        widths &&
          "table-fixed [&_td]:whitespace-normal [&_td]:wrap-anywhere [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:h-auto [&_[data-slot=badge]]:whitespace-normal",
      )}
      style={
        widths
          ? { width: widths.reduce((total, n) => total + n, 0) }
          : undefined
      }
    >
      <TableHeader>
        <TableRow>
          {columns.map((column, index) => {
            const label = t(`workspace:projects.${column}`);
            return (
              <TableHead
                key={column}
                style={{ width: widths?.[index], minWidth: minWidth[column] }}
                className={cn(
                  "relative text-foreground font-medium whitespace-normal wrap-anywhere",
                  !isMobile && "pr-5",
                )}
              >
                {label}
                {!isMobile && (
                  <ResizeHandle
                    label={t("common:a11y.resizeColumn", { column: label })}
                    testId={`projects-resize-${column}`}
                    edge
                    stretch
                    scopeKey={view}
                    minWidth={minWidth[column]}
                    maxWidth={1600}
                    currentWidth={widths?.[index]}
                    onPreview={(value) =>
                      setPreview((current) => {
                        if (current && current.index !== index) return current;
                        const next = [
                          ...(current?.widths ?? committed ?? measureWidths()),
                        ];
                        next[index] = value;
                        return { index, widths: next };
                      })
                    }
                    onCancel={() =>
                      setPreview((current) =>
                        !current || current.index === index
                          ? undefined
                          : current,
                      )
                    }
                    onCommit={(value) => {
                      if (preview && preview.index !== index) return;
                      const next = [
                        ...(committed ?? preview?.widths ?? measureWidths()),
                      ];
                      next[index] = value;
                      save(view !== "active", next);
                      setPreview((current) =>
                        !current || current.index === index
                          ? undefined
                          : current,
                      );
                    }}
                    onReset={() => {
                      if (preview && preview.index !== index) return;
                      setPreview(undefined);
                      save(view !== "active", undefined);
                    }}
                  />
                )}
              </TableHead>
            );
          })}
        </TableRow>
      </TableHeader>
      {children}
    </Table>
  );
}

function ProjectArchiveActionButton({
  workspaceId,
  projectId,
  disabled,
  label,
  onClick,
}: {
  workspaceId: string;
  projectId?: string;
  disabled: boolean;
  label: string;
  onClick: (event: React.MouseEvent) => void;
}) {
  const { canArchiveProjects, isCheckingPermissions } = useWorkspacePermission(
    workspaceId,
    projectId,
  );
  if (isCheckingPermissions || !canArchiveProjects()) return null;
  return (
    <Button variant="outline" size="xs" disabled={disabled} onClick={onClick}>
      {label}
    </Button>
  );
}

export default function ProjectsPage({
  workspaceId,
  view = "active",
  listView = "table",
  onListViewChange,
  onViewChange,
  kindFilter: controlledKindFilter,
  onKindFilterChange,
}: {
  workspaceId: string;
  /** The projects view: the default active list, or archived/deleted (`?view=` on `/agent`). */
  view?: ProjectsPageView;
  listView?: ProjectsListView;
  onListViewChange?: (view: ProjectsListView) => void;
  onViewChange?: (view: ProjectsPageView) => void;
  /** Kind deep link on `/agent` (`?kind=`); an explicit `all` still overrides the saved kind. */
  kindFilter?: AgentHomeKindFilter;
  onKindFilterChange?: (kind: AgentHomeKindFilter | undefined) => void;
}) {
  const timeZone = useInstanceTimezone();
  const archivedMode = view === "archived";
  const recoveryMode = view === "deleted";
  const { t, i18n } = useTranslation();
  // `/agent` keeps the kind override in the URL; the legacy dashboard route keeps it in
  // memory. Either way it only ever overrides: reading it never writes the preference.
  const [localKindFilter, setLocalKindFilter] = useState<AgentHomeKindFilter>();
  const kindOverride = onKindFilterChange
    ? controlledKindFilter
    : localKindFilter;
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const navigate = useNavigate();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const backToProjectsRef = useRef<HTMLButtonElement>(null);
  const emptyFallbackFocusRef = useRef<HTMLDivElement>(null);
  const focusRestoreFrameRef = useRef(0);
  useEffect(() => () => cancelAnimationFrame(focusRestoreFrameRef.current), []);
  const {
    data: listedProjects,
    isLoading,
    isError,
    error,
    refetch,
  } = useGetProjects({
    workspaceId,
    includeArchived: view !== "active",
    includeDeleted: recoveryMode,
  });
  const projects = recoveryMode
    ? listedProjects?.filter((project) => project.deletedAt !== null)
    : archivedMode
      ? listedProjects?.filter(
          (project) =>
            project.archivedAt !== null && project.deletedAt === null,
        )
      : listedProjects;
  const restoreProject = useRestoreProject();
  const unarchiveProject = useUnarchiveProject();
  const activeView = view === "active";
  // Recovery views are workspace-scoped administration surfaces: they neither mount the
  // personal preference synchronisation nor inherit its saved kind.
  const preference = useProjectListPreference(
    activeView ? workspaceId : undefined,
  );
  // PR-1: a child project names its parent next to its own name. The list keeps its flat,
  // draggable sidebar order; hierarchy is shown, not imposed on the ordering.
  const projectNameById = useMemo(
    () => new Map((projects ?? []).map((item) => [item.id, item.name])),
    [projects],
  );

  // Search and pinned-only stay out of the URL and out of storage (VW-4): per-surface
  // memory, reset whenever the workspace underneath them changes.
  const [transientFilters, setTransientFilters] = useState<{
    workspaceId: string;
    search: string;
    pinnedOnly: boolean;
  }>({ workspaceId, search: "", pinnedOnly: false });
  if (transientFilters.workspaceId !== workspaceId) {
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
  }
  const { search, pinnedOnly } = transientFilters;
  const setSearch = (value: string) =>
    setTransientFilters((current) => ({ ...current, search: value }));
  const setPinnedOnly = (value: boolean) =>
    setTransientFilters((current) => ({ ...current, pinnedOnly: value }));

  // A reset in either mounted surface clears transient page filters and the active
  // `?kind=` override only when the active list itself observed the generation advance.
  // Crossing into or out of a recovery view is just eligibility for that observer.
  const resetSeenRef = useRef({
    workspaceId,
    activeView,
    generation: preference.resetGeneration,
  });
  useEffect(() => {
    const seen = resetSeenRef.current;
    if (!activeView || !seen.activeView || seen.workspaceId !== workspaceId) {
      resetSeenRef.current = {
        workspaceId,
        activeView,
        generation: preference.resetGeneration,
      };
      return;
    }
    if (preference.resetGeneration <= seen.generation) {
      seen.generation = preference.resetGeneration;
      return;
    }
    seen.generation = preference.resetGeneration;
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
    if (onKindFilterChange) onKindFilterChange(undefined);
    else setLocalKindFilter(undefined);
  }, [activeView, preference.resetGeneration, workspaceId, onKindFilterChange]);

  // On the active list the URL kind wins while present and valid; absent or invalid, the
  // saved kind applies (VW-2). Recovery views use only an explicit URL override and
  // otherwise show every kind, so a personal active-list filter can never hide a row that
  // needs recovery.
  const effectiveKind = activeView
    ? resolveEffectiveProjectListKind(kindOverride, preference.value.kind)
    : (kindOverride ?? "all");

  const partition = useMemo(
    () =>
      activeView
        ? partitionProjectsForDisplay(
            projects ?? [],
            preference.value,
            i18n.language,
          )
        : undefined,
    [activeView, projects, preference.value, i18n.language],
  );
  const visibleProjects = useMemo(() => {
    if (!activeView || !partition) {
      // Recovery views keep their flat API order and only ever narrow by kind.
      if (effectiveKind === "all") return projects;
      return projects?.filter((project) => project.kind === effectiveKind);
    }
    return filterProjectsForDisplay(partition.orderedProjects, {
      query: search,
      kind: effectiveKind,
      pinnedOnly,
      pinnedIds: partition.pinnedIdSet,
      locale: i18n.language,
    });
  }, [
    activeView,
    partition,
    projects,
    effectiveKind,
    search,
    pinnedOnly,
    i18n.language,
  ]);
  const visibleIds = useMemo(
    () => (visibleProjects ?? []).map((project) => project.id),
    [visibleProjects],
  );
  const activeDragRef = useRef<{ id: string; name?: string } | undefined>(
    undefined,
  );
  const handleActiveDragChange = useCallback(
    (projectId: string | undefined, name?: string) => {
      activeDragRef.current = projectId ? { id: projectId, name } : undefined;
    },
    [],
  );
  const liveProjectIds = useMemo(
    () =>
      !activeView || listedProjects === undefined
        ? undefined
        : new Set(listedProjects.map((project) => project.id)),
    [activeView, listedProjects],
  );

  // Intersect outgoing personal writes with the live active list, but never guess an empty
  // live set while that list is still loading.
  const savePreference = useCallback(
    (next: typeof preference.value) =>
      preference.save(
        liveProjectIds
          ? intersectProjectListPreference(next, liveProjectIds)
          : next,
        liveProjectIds,
      ),
    [preference, liveProjectIds],
  );

  const trimToProjects = preference.trimToProjects;
  useEffect(() => {
    if (!activeView || listedProjects === undefined) return;
    trimToProjects(listedProjects.map((project) => project.id));
  }, [activeView, listedProjects, trimToProjects]);

  // One O(N) pass over the already grouped visible order replaces two full partition/sort
  // computations per row. A row can move only to a visible neighbour in its own pin group.
  const moveAvailability = useMemo(
    () =>
      activeView && partition
        ? projectListMoveAvailability(visibleIds, partition.pinnedIdSet)
        : new Map<string, { canMoveUp: boolean; canMoveDown: boolean }>(),
    [activeView, partition, visibleIds],
  );

  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow:
      !isLoading &&
      !isError &&
      Boolean(visibleProjects) &&
      visibleProjects?.length === 0,
  });

  const { canCreateProjects } = useWorkspacePermission();
  const canCreate = canCreateProjects();
  const kindItems = [
    { value: "all", label: t("workspace:projects.kindAll") },
    { value: "project", label: t("workspace:projects.kindProject") },
    {
      value: "managed_service",
      label: t("workspace:projects.kindManagedService"),
    },
  ];

  const tableContainerRef = useRef<HTMLDivElement>(null);

  // A page type selection is an explicit save AND updates the route to that selection
  // (VW-2). Reading, bookmarking or Back/Forward never writes.
  const selectKind = useCallback(
    (kind: AgentHomeKindFilter) => {
      if (kind !== preference.value.kind)
        savePreference({ ...preference.value, kind });
      if (onKindFilterChange) onKindFilterChange(kind);
      else setLocalKindFilter(kind);
    },
    [preference.value, onKindFilterChange, savePreference],
  );
  // Recovery kind inspection is URL/local state only. It must never become a personal
  // preference write; only the active list's selector saves through `selectKind`.
  const selectRecoveryKind = useCallback(
    (kind: AgentHomeKindFilter) => {
      if (onKindFilterChange) onKindFilterChange(kind);
      else setLocalKindFilter(kind);
    },
    [onKindFilterChange],
  );
  const clearRecoveryKind = useCallback(() => {
    backToProjectsRef.current?.focus();
    if (onKindFilterChange) onKindFilterChange(undefined);
    else setLocalKindFilter(undefined);
  }, [onKindFilterChange]);

  const saveSort = useCallback(
    (sort: typeof preference.value.sort) => {
      if (sort !== preference.value.sort)
        savePreference({ ...preference.value, sort });
    },
    [preference.value, savePreference],
  );
  const resetAll = useCallback(() => {
    if (!preference.reset()) return;
    // One click clears the resource, both transient filters and the page kind override.
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
    if (onKindFilterChange) onKindFilterChange(undefined);
    else setLocalKindFilter(undefined);
  }, [preference, workspaceId, onKindFilterChange]);

  // Clear only what makes the current list empty: transient search/pinned-only and the
  // kind filter. Sort, pins and custom order are personal arrangement data and survive.
  const clearFilters = useCallback(() => {
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
    if (activeView && preference.value.kind !== "all")
      savePreference({ ...preference.value, kind: "all" });
    if (onKindFilterChange) onKindFilterChange("all");
    else setLocalKindFilter("all");
    // The empty-state Clear button disappears when rows reappear; land on the persistent
    // search control instead of <body>.
    focusRestoreFrameRef.current = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }, [
    activeView,
    preference.value,
    workspaceId,
    onKindFilterChange,
    savePreference,
  ]);

  const [liveMessage, announce] = useLiveAnnouncement();
  const dragLiveRegion = createPortal(
    <div role="status" aria-live="polite" className="sr-only">
      {liveMessage}
    </div>,
    document.body,
  );
  const unsentBadge = preference.unsent ? (
    <Badge
      variant="outline"
      className="text-xs"
      data-testid="projects-project-list-unsent"
    >
      {t("navigation:projectList.savePendingShort")}
    </Badge>
  ) : null;

  // When the last visible row disappears, the entire table (and therefore the sortable
  // lifecycle) unmounts before that lifecycle can recover the drag. The parent owns the
  // terminal fallback: announce once and land focus on search or the empty state's anchor.
  useEffect(() => {
    if (!activeView) {
      activeDragRef.current = undefined;
      return;
    }
    const activeDrag = activeDragRef.current;
    if (!activeDrag || visibleIds.includes(activeDrag.id)) return;
    if ((visibleProjects?.length ?? 0) !== 0) return;
    activeDragRef.current = undefined;
    if (activeDrag.name)
      announce(t("common:a11y.dnd.cancelled", { item: activeDrag.name }));
    focusRestoreFrameRef.current = requestAnimationFrame(() => {
      focusRestoreFrameRef.current = 0;
      (searchInputRef.current ?? emptyFallbackFocusRef.current)?.focus();
    });
  }, [activeView, announce, t, visibleIds, visibleProjects?.length]);

  const moveProject = useCallback(
    (activeId: string, overId: string) => {
      const result = moveProjectInPreference({
        projects: projects ?? [],
        preference: preference.value,
        visibleProjectIds: visibleIds,
        activeId,
        overId,
        locale: i18n.language,
      });
      const saved = result.changed ? savePreference(result.value) : false;
      return {
        moved: result.changed && saved,
        saveRefused: result.changed && !saved,
      };
    },
    [projects, preference.value, visibleIds, i18n.language, savePreference],
  );

  const moveProjectByOffset = useCallback(
    (projectId: string, offset: -1 | 1) => {
      if (!partition) return;
      const result = moveProjectByOffsetInPreference({
        projects: projects ?? [],
        preference: preference.value,
        visibleProjectIds: visibleIds,
        projectId,
        offset,
        locale: i18n.language,
      });
      if (!result.changed) return;
      if (!savePreference(result.value)) return;
      const name = projectNameById.get(projectId) ?? projectId;
      const groupIds = visibleIds.filter(
        (id) => partition.pinnedIdSet.has(id) === (result.group === "pinned"),
      );
      const position = groupIds.indexOf(projectId) + offset + 1;
      if (position > 0) {
        announce(
          t("workspace:projects.movedToPosition", {
            name,
            position,
            total: groupIds.length,
          }),
        );
      }
    },
    [
      partition,
      projects,
      preference.value,
      visibleIds,
      projectNameById,
      i18n.language,
      announce,
      t,
      savePreference,
    ],
  );

  const restoreFocusAfterProjectRemoval = useCallback(
    (projectId: string) => {
      const index = visibleIds.indexOf(projectId);
      if (index === -1) return;
      const survivors = visibleIds.filter((id) => id !== projectId);
      const survivorId =
        survivors[Math.min(index, Math.max(survivors.length - 1, 0))];
      focusRestoreFrameRef.current = requestAnimationFrame(() => {
        const row = survivorId
          ? tableContainerRef.current?.querySelector<HTMLElement>(
              `[data-project-item="${window.CSS.escape(survivorId)}"]`,
            )
          : undefined;
        const focusable = row?.querySelector<HTMLElement>(
          "a[href], button:not([disabled])",
        );
        (focusable ?? searchInputRef.current)?.focus();
      });
    },
    [visibleIds],
  );

  const togglePin = useCallback(
    (projectId: string) => {
      if (!partition) return;
      const unpinning = partition.pinnedIdSet.has(projectId);
      const next = unpinning
        ? unpinProjectInPreference(preference.value, projectId)
        : pinProjectInPreference(preference.value, projectId);
      if (savePreference(next) && unpinning && pinnedOnly)
        restoreFocusAfterProjectRemoval(projectId);
    },
    [
      partition,
      preference.value,
      savePreference,
      pinnedOnly,
      restoreFocusAfterProjectRemoval,
    ],
  );

  // Rows upgrade to dnd-kit sortables after paint, once no focus or pointer is inside.
  const enhance = useDeferredEnhancement(
    tableContainerRef,
    activeView,
    loadProjectsPageSortable,
  );

  const handleRestoreProject = (projectId: string) => {
    restoreProject.mutate(
      { id: projectId },
      {
        onSuccess: () => toast.success(t("workspace:projects.restoreSuccess")),
        onError: () => toast.error(t("workspace:projects.restoreFailed")),
      },
    );
  };

  const handleUnarchiveProject = (projectId: string) => {
    unarchiveProject.mutate(
      { id: projectId },
      {
        onSuccess: () =>
          toast.success(t("workspace:projects.unarchiveSuccess")),
        onError: (error) =>
          toast.error(
            error instanceof HttpError && error.status === 409
              ? t("workspace:projects.unarchiveParentArchived")
              : t("workspace:projects.unarchiveFailed"),
          ),
      },
    );
  };

  const handleCreateProject = () => {
    if (!canCreate) return;
    setIsCreateProjectOpen(true);
  };

  useRegisterShortcuts({
    sequentialShortcuts: {
      [shortcuts.project.prefix]: {
        [shortcuts.project.create]: handleCreateProject,
      },
    },
  });

  // S3: a project opens on its Overview (/agent/projects/{key}), the same target as the
  // sidebar's project links (nav-projects.tsx); its work view is the Work items tab.
  const handleProjectClick = (projectKey: string) => {
    navigate({
      to: "/agent/projects/$projectKey",
      params: { projectKey },
    });
  };

  const renderKindSelect = (
    testId: string,
    triggerClassName?: string,
    onSelect: (kind: AgentHomeKindFilter) => void = selectKind,
  ) => (
    <Select
      items={kindItems}
      value={effectiveKind}
      onValueChange={(value) => {
        if (
          value === "all" ||
          value === "project" ||
          value === "managed_service"
        )
          onSelect(value);
      }}
    >
      <SelectTrigger
        size="sm"
        className={cn("w-auto min-w-32", triggerClassName)}
        aria-label={t("workspace:projects.kindFilterLabel")}
        data-testid={testId}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {kindItems.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const renderViewButtons = (size: "xs" | "sm", className?: string) => (
    <>
      <Button
        variant="outline"
        size={size}
        className={className}
        onClick={() => onViewChange?.("archived")}
      >
        {t("workspace:projects.showArchived")}
      </Button>
      <Button
        variant="outline"
        size={size}
        className={className}
        onClick={() => onViewChange?.("deleted")}
      >
        {t("workspace:projects.showDeleted")}
      </Button>
      {canCreate && (
        <Button
          variant="outline"
          size={size}
          onClick={handleCreateProject}
          className={cn("gap-1", className)}
        >
          <Plus className="w-3 h-3" />
          {t("workspace:projects.createProject")}
        </Button>
      )}
    </>
  );

  const recoveryHeaderActions = (
    <Button
      ref={backToProjectsRef}
      variant="outline"
      size="xs"
      onClick={() => onViewChange?.("active")}
    >
      {t("workspace:projects.showActive")}
    </Button>
  );
  const recoveryFilterControls = kindOverride ? (
    <div className="flex flex-wrap items-center gap-2 px-4 py-2">
      {renderKindSelect("recovery-kind-filter", undefined, selectRecoveryKind)}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={clearRecoveryKind}
      >
        {t("workspace:projects.showAllKinds")}
      </Button>
    </div>
  ) : null;

  if (!isError && (isLoading || (placeholderVisible && listedProjects))) {
    return (
      <>
        <WorkspaceLayout
          title={t("workspace:projects.pageTitle")}
          headerActions={
            canCreate ? (
              <Button
                variant="outline"
                size="xs"
                onClick={handleCreateProject}
                className="gap-1"
              >
                <Plus className="w-3 h-3" />
                {t("workspace:projects.createProject")}
              </Button>
            ) : null
          }
        >
          <LoadingStatus
            visible={placeholderVisible}
            label={t("common:empty.loading")}
          >
            <Table
              scrollLabel={t("workspace:projects.pageTitle")}
              data-testid="workspace-projects-loading"
            >
              <TableHeader>
                <TableRow>
                  <TableHead className="text-foreground font-medium">
                    {t("workspace:projects.title")}
                  </TableHead>
                  <TableHead className="text-foreground font-medium">
                    {t("workspace:projects.progress")}
                  </TableHead>
                  <TableHead className="text-foreground font-medium">
                    {t("workspace:projects.targetDate")}
                  </TableHead>
                  <TableHead className="text-foreground font-medium">
                    {t("workspace:projects.status")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              >
                {[1, 2, 3].map((i) => (
                  <TableRow key={i}>
                    <TableCell className="py-3">
                      <div className="flex items-center gap-3">
                        <Skeleton className="h-5 w-5" />
                        <Skeleton className="h-4 w-24" />
                      </div>
                    </TableCell>
                    <TableCell className="py-3">
                      <Skeleton className="h-2 w-20" />
                    </TableCell>
                    <TableCell className="py-3">
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell className="py-3">
                      <Skeleton className="h-5 w-16" />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </LoadingStatus>
          <PageTitle title={t("workspace:projects.pageTitle")} />
          <h1 className="sr-only">{t("workspace:projects.pageTitle")}</h1>
        </WorkspaceLayout>
        {dragLiveRegion}
      </>
    );
  }

  if (recoveryMode) {
    return (
      <WorkspaceLayout
        title={t("workspace:projects.pageTitle")}
        headerActions={recoveryHeaderActions}
      >
        {recoveryFilterControls}
        {isError ? (
          <div className="mx-auto max-w-2xl py-8">
            <ErrorDisplay error={error} onRetry={() => void refetch()} />
          </div>
        ) : !visibleProjects || visibleProjects.length === 0 ? (
          <Empty className="min-h-[60vh]">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LayoutGrid />
              </EmptyMedia>
              <EmptyTitle>
                {t("workspace:projects.deletedEmptyTitle")}
              </EmptyTitle>
              <EmptyDescription>
                {t("workspace:projects.deletedEmptyDescription")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ProjectsTable view="deleted">
            <TableBody>
              {visibleProjects.map((project) => {
                const IconComponent =
                  icons[project.icon as keyof typeof icons] || icons.Layout;
                return (
                  <TableRow key={project.id}>
                    <TableCell className="py-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <IconComponent className="w-5 h-5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 font-medium">
                          {project.name}
                        </span>
                        <Badge variant="outline">
                          {t("workspace:projects.deletedBadge")}
                        </Badge>
                      </div>
                    </TableCell>
                    <TableCell className="py-3">
                      {project.archivedAt ? (
                        <Badge variant="secondary">
                          {t("workspace:projects.archived")}
                        </Badge>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          {project.deletedAt
                            ? formatDateMedium(project.deletedAt)
                            : "—"}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="py-3">
                      <ProjectArchiveActionButton
                        workspaceId={project.workspaceId}
                        disabled={restoreProject.isPending}
                        label={t("workspace:projects.restore")}
                        onClick={() => handleRestoreProject(project.id)}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </ProjectsTable>
        )}
        <PageTitle title={t("workspace:projects.pageTitle")} />
        <h1 className="sr-only">{t("workspace:projects.pageTitle")}</h1>
      </WorkspaceLayout>
    );
  }

  // Archived projects open read-only at /agent/projects/{key}; the only row action is
  // Unarchive (project:archive, A8-2). No drag handles: the sidebar order belongs to the
  // active list.
  if (archivedMode) {
    return (
      <WorkspaceLayout
        title={t("workspace:projects.pageTitle")}
        headerActions={recoveryHeaderActions}
      >
        {recoveryFilterControls}
        {isError ? (
          <div className="mx-auto max-w-2xl py-8">
            <ErrorDisplay error={error} onRetry={() => void refetch()} />
          </div>
        ) : !visibleProjects || visibleProjects.length === 0 ? (
          <Empty className="min-h-[60vh]">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Archive />
              </EmptyMedia>
              <EmptyTitle>
                {t("workspace:projects.archivedEmptyTitle")}
              </EmptyTitle>
              <EmptyDescription>
                {t("workspace:projects.archivedEmptyDescription")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ProjectsTable view="archived">
            <TableBody>
              {visibleProjects.map((project) => {
                const IconComponent =
                  icons[project.icon as keyof typeof icons] || icons.Layout;
                return (
                  <TableRow
                    key={project.id}
                    interactive
                    onClick={() => handleProjectClick(project.slug)}
                  >
                    <TableCell className="py-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <IconComponent className="w-5 h-5 shrink-0 text-muted-foreground" />
                        <Link
                          to="/agent/projects/$projectKey"
                          params={{ projectKey: project.slug }}
                          className="min-w-0 rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {project.name}
                        </Link>
                        <Badge variant="secondary">
                          {t("workspace:projects.archived")}
                        </Badge>
                      </div>
                    </TableCell>
                    <TableCell className="py-3">
                      <span className="text-sm text-muted-foreground">
                        {project.archivedAt
                          ? formatDateMedium(project.archivedAt)
                          : "—"}
                      </span>
                    </TableCell>
                    <TableCell className="py-3">
                      <ProjectArchiveActionButton
                        workspaceId={project.workspaceId}
                        projectId={project.id}
                        disabled={unarchiveProject.isPending}
                        label={t("workspace:projects.unarchive")}
                        onClick={(event) => {
                          event.stopPropagation();
                          handleUnarchiveProject(project.id);
                        }}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </ProjectsTable>
        )}
        <PageTitle title={t("workspace:projects.pageTitle")} />
        <h1 className="sr-only">{t("workspace:projects.pageTitle")}</h1>
      </WorkspaceLayout>
    );
  }

  if (!isError && (!projects || projects.length === 0)) {
    return (
      <>
        <WorkspaceLayout
          title={t("workspace:projects.pageTitle")}
          headerActions={
            <div className="flex items-center gap-2">
              {/* Kaneo's header holds only Create project; on phones the breadcrumb keeps that
                  room and Archived/Recently deleted move into the page. */}
              <Button
                variant="outline"
                size="xs"
                className="hidden sm:inline-flex"
                onClick={() => onViewChange?.("archived")}
              >
                {t("workspace:projects.showArchived")}
              </Button>
              <Button
                variant="outline"
                size="xs"
                className="hidden sm:inline-flex"
                onClick={() => onViewChange?.("deleted")}
              >
                {t("workspace:projects.showDeleted")}
              </Button>
              {canCreate && (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={handleCreateProject}
                  className="hidden gap-1 sm:inline-flex"
                >
                  <Plus className="w-3 h-3" />
                  {t("workspace:projects.createProject")}
                </Button>
              )}
            </div>
          }
        >
          <Empty className="min-h-[60vh]">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LayoutGrid />
              </EmptyMedia>
              <EmptyTitle ref={emptyFallbackFocusRef} tabIndex={-1}>
                {t("workspace:projects.emptyTitle")}
              </EmptyTitle>
              <EmptyDescription>
                {canCreate
                  ? t("workspace:projects.emptyDescription")
                  : t("workspace:projects.emptyDescriptionReadOnly")}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {unsentBadge}
              {canCreate && (
                <Button onClick={handleCreateProject}>
                  <Plus />
                  {t("workspace:projects.createProject")}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="sm:hidden"
                onClick={() => onViewChange?.("archived")}
              >
                {t("workspace:projects.showArchived")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="sm:hidden"
                onClick={() => onViewChange?.("deleted")}
              >
                {t("workspace:projects.showDeleted")}
              </Button>
            </EmptyContent>
          </Empty>
          <PageTitle title={t("workspace:projects.pageTitle")} />
          <h1 className="sr-only">{t("workspace:projects.pageTitle")}</h1>
        </WorkspaceLayout>

        {isCreateProjectOpen ? (
          <Suspense fallback={null}>
            <CreateProjectModal
              open
              onClose={() => setIsCreateProjectOpen(false)}
            />
          </Suspense>
        ) : null}
        {dragLiveRegion}
      </>
    );
  }

  // The row action menu and the pin/move handlers are personal ordering controls: every
  // eligible session — Viewer included — uses them, and none of them touches the shared
  // workspace ordering (`/api/project/reorder` is never called here).
  const renderRowCells = (
    project: NonNullable<typeof projects>[number],
    dragHandle?: ReactNode,
  ) => {
    const IconComponent =
      icons[project.icon as keyof typeof icons] || icons.Layout;
    const pinned = partition?.pinnedIdSet.has(project.id) ?? false;
    const { canMoveUp = false, canMoveDown = false } =
      moveAvailability.get(project.id) ?? {};

    const lifecycleStatus = project.status?.trim() || "active";
    const lifecycleVariant =
      lifecycleStatus === "planning"
        ? "info"
        : lifecycleStatus === "active"
          ? "success"
          : lifecycleStatus === "on_hold"
            ? "warning"
            : lifecycleStatus === "closed"
              ? "secondary"
              : "outline";
    const lifecycleText =
      lifecycleStatus === "planning"
        ? t("projectOverview:status.planning")
        : lifecycleStatus === "active"
          ? t("projectOverview:status.active")
          : lifecycleStatus === "on_hold"
            ? t("projectOverview:status.on_hold")
            : lifecycleStatus === "closed"
              ? t("projectOverview:status.closed")
              : lifecycleStatus;

    return (
      <>
        <TableCell className="py-3">
          <div className="flex flex-wrap items-center gap-3">
            {dragHandle}
            <IconComponent className="w-5 h-5 shrink-0 text-muted-foreground" />
            <Link
              to="/agent/projects/$projectKey"
              params={{ projectKey: project.slug }}
              className="min-w-0 rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={(event) => event.stopPropagation()}
            >
              {project.name}
            </Link>
            {pinned ? (
              <>
                <Pin
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="sr-only">
                  {t("navigation:projectList.pinned")}
                </span>
              </>
            ) : null}
            {project.seenOnlyViaWorkspaceRole ? (
              <JoinProject
                projectId={project.id}
                workspaceId={project.workspaceId}
                canJoin={project?.canJoin === true}
                projectName={project.name}
                compact
              />
            ) : null}
            <Badge variant="secondary" data-testid="project-kind-badge">
              {project.kind === "managed_service"
                ? t("workspace:projects.managedServiceBadge")
                : t("common:modals.createProject.kindDelivery")}
            </Badge>
            {project.parentId && projectNameById.has(project.parentId) && (
              <Badge variant="outline" data-testid="project-parent-badge">
                {t("workspace:projects.inParent", {
                  name: projectNameById.get(project.parentId),
                })}
              </Badge>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    aria-label={`${t("navigation:sidebar.more")} ${project.name}`}
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    className="ms-auto size-7 text-muted-foreground md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 data-popup-open:opacity-100"
                  />
                }
              >
                <MoreHorizontal className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="min-w-44 rounded-lg" align="end">
                <DropdownMenuItem
                  className="min-h-9 items-center cursor-pointer text-sm"
                  onClick={(event) => {
                    event.stopPropagation();
                    togglePin(project.id);
                  }}
                >
                  {pinned ? (
                    <PinOff className="text-muted-foreground" />
                  ) : (
                    <Pin className="text-muted-foreground" />
                  )}
                  <span>
                    {pinned
                      ? t("workspace:projects.unpin")
                      : t("workspace:projects.pinToTop")}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-9 items-center cursor-pointer text-sm"
                  disabled={!canMoveUp}
                  onClick={(event) => {
                    event.stopPropagation();
                    moveProjectByOffset(project.id, -1);
                  }}
                >
                  <ArrowUp className="text-muted-foreground" />
                  <span>{t("workspace:projects.moveUp")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-9 items-center cursor-pointer text-sm"
                  disabled={!canMoveDown}
                  onClick={(event) => {
                    event.stopPropagation();
                    moveProjectByOffset(project.id, 1);
                  }}
                >
                  <ArrowDown className="text-muted-foreground" />
                  <span>{t("workspace:projects.moveDown")}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </TableCell>
        <TableCell className="py-3">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Progress
                aria-label={t("workspace:projects.completion", {
                  name: project.name,
                })}
                value={project.statistics?.completionPercentage ?? 0}
                className="w-16 h-2 shrink-0"
              />
              <span className="text-sm text-muted-foreground">
                {project.statistics?.completionPercentage ?? 0}%
              </span>
            </div>
            {project.descendantStatistics ? (
              <div
                className="flex flex-wrap items-center gap-2"
                data-testid="project-visible-tree-progress"
              >
                <Progress
                  aria-label={t("workspace:projects.visibleTreeStatistics", {
                    defaultValue: "Visible project tree",
                  })}
                  value={project.descendantStatistics.completionPercentage}
                  className="w-16 h-2 shrink-0"
                />
                <span className="min-w-0 text-xs text-muted-foreground">
                  {t("workspace:projects.visibleTreeStatistics", {
                    defaultValue: "Visible project tree",
                  })}
                  {": "}
                  {project.descendantStatistics.completionPercentage}%{" · "}
                  {project.descendantStatistics.totalTasks}
                </span>
              </div>
            ) : null}
          </div>
        </TableCell>
        <TableCell className="py-3">
          <span className="text-sm text-muted-foreground">
            {project.statistics?.dueDate
              ? formatDueDateMedium(project.statistics.dueDate, timeZone)
              : t("workspace:projects.noDueDate")}
          </span>
        </TableCell>
        <TableCell className="py-3">
          <Badge
            variant={lifecycleVariant}
            data-testid="project-lifecycle-status"
          >
            {lifecycleText}
          </Badge>
        </TableCell>
      </>
    );
  };

  const hiddenByFilters =
    activeView && partition && visibleProjects
      ? partition.orderedProjects.length - visibleProjects.length
      : 0;
  const controlsActive =
    Boolean(search.trim()) ||
    pinnedOnly ||
    effectiveKind !== "all" ||
    preference.value.sort !== "custom";

  return (
    <>
      <WorkspaceLayout title={t("workspace:projects.pageTitle")}>
        {/* One responsive toolbar above the table: search wraps to a full-width first row
            on phones and the view buttons wrap after the personal controls. */}
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          <Input
            ref={searchInputRef}
            type="search"
            size="sm"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("workspace:projects.searchPlaceholder")}
            aria-label={t("workspace:projects.searchLabel")}
            className="w-full sm:w-56"
            data-testid="projects-search"
          />
          {renderKindSelect("project-kind-filter")}
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  className="gap-1.5"
                  aria-label={t("workspace:projects.sortLabel")}
                  data-testid="projects-sort-trigger"
                />
              }
            >
              <ListFilter className="size-3.5" />
              <span>{t("workspace:projects.sortLabel")}</span>
              {controlsActive ? (
                <span
                  data-testid="projects-sort-active"
                  aria-hidden="true"
                  className="absolute end-1 top-1 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </PopoverTrigger>
            <PopoverContent className="w-64 p-3" align="start">
              <ProjectListSortPinControls
                sort={preference.value.sort}
                onSortChange={saveSort}
                pinnedOnly={pinnedOnly}
                onPinnedOnlyChange={setPinnedOnly}
                onReset={resetAll}
                idPrefix="projects-page"
              />
            </PopoverContent>
          </Popover>
          {unsentBadge}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {view === "active" && onListViewChange ? (
              <ButtonGroup aria-label={t("workspace:projects.listView")}>
                <Button
                  type="button"
                  variant={listView === "grid" ? "default" : "outline"}
                  size="sm"
                  aria-pressed={listView === "grid"}
                  onClick={() => onListViewChange?.("grid")}
                >
                  {t("workspace:projects.gridView")}
                </Button>
                <Button
                  type="button"
                  variant={listView === "table" ? "default" : "outline"}
                  size="sm"
                  aria-pressed={listView === "table"}
                  onClick={() => onListViewChange?.("table")}
                >
                  {t("workspace:projects.tableView")}
                </Button>
              </ButtonGroup>
            ) : null}
            {renderViewButtons("sm")}
          </div>
        </div>
        <div className="mx-4 grid min-h-16 grid-cols-1 items-center gap-2 rounded-lg border border-border/80 bg-card px-4 py-2 sm:grid-cols-3">
          <div className="flex items-baseline justify-between gap-2 text-sm sm:justify-start">
            <span className="text-muted-foreground">
              {t("workspace:projects.summary.active")}
            </span>
            <span className="font-semibold tabular-nums">
              {
                (projects ?? []).filter(
                  (project) => !project.archivedAt && !project.deletedAt,
                ).length
              }
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2 text-sm sm:justify-start">
            <span className="text-muted-foreground">
              {t("workspace:projects.summary.overdueProjects")}
            </span>
            <span className="font-semibold tabular-nums">
              {(() => {
                const now = new Date();
                return (projects ?? []).filter((project) => {
                  if (!project.statistics?.dueDate) return false;
                  const due = new Date(project.statistics.dueDate);
                  return (
                    !Number.isNaN(due.getTime()) &&
                    isPastDue(due, now, timeZone)
                  );
                }).length;
              })()}
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2 text-sm sm:justify-start">
            <span className="text-muted-foreground">
              {t("workspace:projects.summary.atRisk")}
            </span>
            <span className="font-semibold tabular-nums">
              {
                (projects ?? []).filter(
                  (project) =>
                    project.health === "red" || project.health === "amber",
                ).length
              }
            </span>
          </div>
        </div>
        {isError ? (
          <div className="mx-auto max-w-2xl py-8">
            <ErrorDisplay error={error} onRetry={() => void refetch()} />
          </div>
        ) : visibleProjects?.length === 0 ? (
          <Empty className="min-h-[60vh]" data-testid="projects-kind-empty">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LayoutGrid />
              </EmptyMedia>
              <EmptyTitle>
                {t("workspace:projects.filteredEmptyTitle")}
              </EmptyTitle>
              <EmptyDescription>
                {t("workspace:projects.filteredEmptyDescription")}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={clearFilters}>
                {t("navigation:projectList.clearFilters")}
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div ref={tableContainerRef}>
            {view === "active" && listView === "grid" ? (
              <div
                data-testid="g13-projects-content"
                className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3"
              >
                {(visibleProjects ?? []).map((project) => {
                  const lifecycleStatus = project.status?.trim() || "active";
                  const lifecycleVariant =
                    lifecycleStatus === "active"
                      ? "success"
                      : lifecycleStatus === "planning"
                        ? "info"
                        : lifecycleStatus === "on_hold"
                          ? "warning"
                          : "secondary";
                  const lifecycleText = t(
                    `projectOverview:status.${lifecycleStatus}`,
                  );
                  const IconComponent =
                    icons[project.icon as keyof typeof icons] || icons.Layout;
                  return (
                    <Link
                      key={project.id}
                      to="/agent/projects/$projectKey"
                      params={{ projectKey: project.slug }}
                      className="group rounded-lg border border-border/80 bg-card p-4 transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      aria-label={t("workspace:projects.openProject", {
                        name: project.name,
                      })}
                    >
                      <div className="flex min-w-0 items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <IconComponent className="size-5 shrink-0 text-muted-foreground" />
                          <span className="truncate font-medium">
                            {project.name}
                          </span>
                        </div>
                        <Badge variant={lifecycleVariant}>
                          {lifecycleText}
                        </Badge>
                      </div>
                      <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
                        <Progress
                          value={project.statistics?.completionPercentage ?? 0}
                          aria-label={t("workspace:projects.completion", {
                            name: project.name,
                          })}
                          className="h-2 flex-1"
                        />
                        <span className="tabular-nums">
                          {project.statistics?.completionPercentage ?? 0}%
                        </span>
                      </div>
                      <div className="mt-2 text-xs text-muted-foreground">
                        {project.slug} · {project.statistics?.totalTasks ?? 0}{" "}
                        {t("workspace:projects.totalWorkItems")}
                      </div>
                    </Link>
                  );
                })}
              </div>
            ) : (
              <ProjectsTable>
                {enhance ? (
                  <Suspense
                    fallback={
                      <TableBody>
                        {(visibleProjects ?? []).map((project) =>
                          !project?.id || !project.statistics ? null : (
                            <TableRow
                              key={project.id}
                              interactive
                              data-project-item={project.id}
                              className="group/row"
                              onClick={() => handleProjectClick(project.slug)}
                            >
                              {renderRowCells(project)}
                            </TableRow>
                          ),
                        )}
                      </TableBody>
                    }
                  >
                    <ProjectsPageSortableTable
                      projects={visibleProjects ?? []}
                      pinnedIds={partition?.pinnedIdSet ?? new Set()}
                      renderRowCells={renderRowCells}
                      onMoveProject={moveProject}
                      onRowClick={(project) => handleProjectClick(project.slug)}
                      containerRef={tableContainerRef}
                      onActiveDragChange={handleActiveDragChange}
                    />
                  </Suspense>
                ) : (
                  <TableBody>
                    {(visibleProjects ?? []).map((project) =>
                      !project?.id || !project.statistics ? null : (
                        <TableRow
                          key={project.id}
                          interactive
                          data-project-item={project.id}
                          className="group/row"
                          onClick={() => handleProjectClick(project.slug)}
                        >
                          {renderRowCells(project)}
                        </TableRow>
                      ),
                    )}
                  </TableBody>
                )}
              </ProjectsTable>
            )}
            {hiddenByFilters > 0 ? (
              <div className="flex items-center justify-between gap-2 px-4 py-2 text-xs text-muted-foreground">
                <span>{t("navigation:projectList.filtersHideItems")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={clearFilters}
                >
                  {t("navigation:projectList.clearFilters")}
                </Button>
              </div>
            ) : null}
          </div>
        )}
        <PageTitle title={t("workspace:projects.pageTitle")} />
        <h1 className="sr-only">{t("workspace:projects.pageTitle")}</h1>
      </WorkspaceLayout>

      {isCreateProjectOpen ? (
        <Suspense fallback={null}>
          <CreateProjectModal
            open
            onClose={() => setIsCreateProjectOpen(false)}
          />
        </Suspense>
      ) : null}

      {dragLiveRegion}
    </>
  );
}
