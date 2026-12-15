import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  restrictToParentElement,
  restrictToVerticalAxis,
} from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  LoadingStatus,
  motionDurationMs,
  motionEasing,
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
import { Archive, LayoutGrid, Plus } from "lucide-react";
import {
  type CSSProperties,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import WorkspaceLayout from "@/components/common/workspace-layout";
import { ErrorDisplay } from "@/components/errors/error-display";
import PageTitle from "@/components/page-title";
import { JoinProject } from "@/components/project/join-project";
import ResizeHandle from "@/components/work-item/work-item-column-resize-handle";
import icons from "@/constants/project-icons";
import { shortcuts } from "@/constants/shortcuts";
import useReorderProjects from "@/hooks/mutations/project/use-reorder-projects";
import useRestoreProject from "@/hooks/mutations/project/use-restore-project";
import useUnarchiveProject from "@/hooks/mutations/project/use-unarchive-project";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { formatDateMedium } from "@/lib/format";
import { HttpError } from "@/lib/http-error";
import { isProjectKind, type ProjectKind } from "@/lib/routes";
import { toast } from "@/lib/toast";
import { useUserPreferencesStore } from "@/store/user-preferences";

const CreateProjectModal = lazy(
  () => import("@/components/shared/modals/create-project-modal"),
);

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

function SortableProjectRow({
  id,
  canReorder,
  onClick,
  children,
}: {
  id: string;
  canReorder: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const {
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
    isSorting,
  } = useSortable({
    id,
    disabled: !canReorder,
    // The reorder already moves the row; animating the index change too
    // replays the same move from a stale offset.
    animateLayoutChanges: () => false,
    // dnd-kit defaults to `ease`; this is the app's curve.
    transition: {
      duration: motionDurationMs("base"),
      easing: motionEasing("out"),
    },
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    // Only while a drag is live, or the dropped row eases back from the drop
    // point over a list that has already reordered.
    transition: isSorting ? transition : undefined,
  };

  return (
    // `listeners` without `attributes`: the latter puts role="button" and a tab
    // stop on the row.
    <TableRow
      interactive
      ref={setNodeRef}
      style={style}
      data-dragging={isDragging ? "" : undefined}
      data-taskdesk-sortable=""
      className={cn(
        "group/row",
        isDragging && "relative z-10 bg-muted shadow-md",
      )}
      onClick={onClick}
      {...(canReorder ? listeners : {})}
    >
      {children}
    </TableRow>
  );
}

const ALL_KINDS = "all";

function ProjectArchiveActionButton({
  workspaceId,
  projectId,
  disabled,
  label,
  onClick,
}: {
  workspaceId: string;
  projectId: string;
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
  onViewChange,
  kindFilter: controlledKindFilter,
  onKindFilterChange,
}: {
  workspaceId: string;
  /** The projects view: the default active list, or archived/deleted (`?view=` on `/agent`). */
  view?: ProjectsPageView;
  onViewChange?: (view: ProjectsPageView) => void;
  /** Delivery projects or managed services only; URL state on `/agent` (`?kind=`). */
  kindFilter?: ProjectKind;
  onKindFilterChange?: (kind: ProjectKind | undefined) => void;
}) {
  const archivedMode = view === "archived";
  const recoveryMode = view === "deleted";
  const { t } = useTranslation();
  // `/agent` keeps the filter in the URL; the legacy dashboard route keeps it in memory.
  const [localKindFilter, setLocalKindFilter] = useState<ProjectKind>();
  const kindFilter = onKindFilterChange
    ? controlledKindFilter
    : localKindFilter;
  const setKindFilter = onKindFilterChange ?? setLocalKindFilter;
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const navigate = useNavigate();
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
  const reorderProjects = useReorderProjects();
  const restoreProject = useRestoreProject();
  const unarchiveProject = useUnarchiveProject();
  // PR-1: a child project names its parent next to its own name. The list keeps its flat,
  // draggable sidebar order; hierarchy is shown, not imposed on the ordering.
  const projectNameById = useMemo(
    () => new Map((projects ?? []).map((item) => [item.id, item.name])),
    [projects],
  );

  // React state, not the query cache: dnd-kit clears its transforms with a
  // setState in the same handler, while a cache write notifies a task later,
  // leaving a frame with the transforms gone and the rows not yet moved.
  const [droppedOrder, setDroppedOrder] = useState<string[] | null>(null);

  const orderedProjects = useMemo(() => {
    if (!projects || !droppedOrder) return projects;

    const rank = new Map(droppedOrder.map((id, index) => [id, index]));

    return [...projects].sort(
      (a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }, [projects, droppedOrder]);

  // Released once the server agrees, or a reorder made elsewhere stays pinned.
  useEffect(() => {
    if (!droppedOrder || !projects) return;
    if (projects.map((project) => project.id).join() === droppedOrder.join()) {
      setDroppedOrder(null);
    }
  }, [projects, droppedOrder]);

  const visibleProjects = useMemo(
    () =>
      kindFilter
        ? orderedProjects?.filter((project) => project.kind === kindFilter)
        : orderedProjects,
    [orderedProjects, kindFilter],
  );
  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow:
      !isLoading &&
      !isError &&
      Boolean(visibleProjects) &&
      visibleProjects?.length === 0,
  });

  const { canCreateProjects, canUpdateProjects } = useWorkspacePermission();
  const canCreate = canCreateProjects();
  // Matches the API, which gates /project/reorder on `project: ["update"]`
  // alone — not the create+update+delete bundle. A filtered list holds only part of the
  // workspace ordering, so reordering waits until every kind is shown again.
  const canReorder = canUpdateProjects() && !kindFilter;
  const kindItems = [
    { value: ALL_KINDS, label: t("workspace:projects.kindAll") },
    { value: "project", label: t("workspace:projects.kindProject") },
    {
      value: "managed_service",
      label: t("workspace:projects.kindManagedService"),
    },
  ];
  // The header row does not wrap, so below the desktop breakpoint the filter moves to its
  // own row above the list.
  const renderKindSelect = (testId: string, triggerClassName?: string) => (
    <Select
      items={kindItems}
      value={kindFilter ?? ALL_KINDS}
      onValueChange={(value) =>
        setKindFilter(isProjectKind(value) ? value : undefined)
      }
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

  // Below these thresholds the row is still a link and the page still scrolls;
  // above them the gesture becomes a drag.
  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 8 },
    }),
  );

  const handleDragStart = () => {
    document.body.classList.add("taskdesk-dragging");
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;

    document.body.classList.remove("taskdesk-dragging");

    if (!over || active.id === over.id || !orderedProjects) return;

    const oldIndex = orderedProjects.findIndex(
      (project) => project.id === active.id,
    );
    const newIndex = orderedProjects.findIndex(
      (project) => project.id === over.id,
    );

    if (oldIndex === -1 || newIndex === -1) return;

    const reordered = arrayMove(orderedProjects, oldIndex, newIndex);

    setDroppedOrder(reordered.map((project) => project.id));

    reorderProjects(workspaceId, reordered, {
      onError: () => {
        setDroppedOrder(null);
        toast.error(t("workspace:projects.reorderError"));
      },
    });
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

  if (!isError && (isLoading || (placeholderVisible && listedProjects))) {
    return (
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
          <Table data-testid="workspace-projects-loading">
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
              style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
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
    );
  }

  if (recoveryMode) {
    return (
      <WorkspaceLayout
        title={t("workspace:projects.pageTitle")}
        headerActions={
          <Button
            variant="outline"
            size="xs"
            onClick={() => onViewChange?.("active")}
          >
            {t("workspace:projects.showActive")}
          </Button>
        }
      >
        {!projects || projects.length === 0 ? (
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
              {projects.map((project) => {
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
                        projectId={project.id}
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
        headerActions={
          <Button
            variant="outline"
            size="xs"
            onClick={() => onViewChange?.("active")}
          >
            {t("workspace:projects.showActive")}
          </Button>
        }
      >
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

  if (!projects || projects.length === 0) {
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
              <EmptyTitle>{t("workspace:projects.emptyTitle")}</EmptyTitle>
              <EmptyDescription>
                {canCreate
                  ? t("workspace:projects.emptyDescription")
                  : t("workspace:projects.emptyDescriptionReadOnly")}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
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
      </>
    );
  }

  return (
    <>
      <WorkspaceLayout
        title={t("workspace:projects.pageTitle")}
        headerActions={
          <div className="flex items-center gap-2">
            <div className="hidden lg:flex">
              {renderKindSelect("project-kind-filter", "sm:min-h-6 sm:text-xs")}
            </div>
            {/* Kaneo's header holds only Create project; on phones the breadcrumb keeps that
                room and Archived/Recently deleted move to the row below with the kind filter. */}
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
        <div className="flex flex-wrap items-center gap-2 px-4 py-2 lg:hidden">
          {renderKindSelect("project-kind-filter-mobile", "w-full sm:w-auto")}
          {canCreate && (
            <Button
              variant="outline"
              size="sm"
              className="gap-1 sm:hidden"
              onClick={handleCreateProject}
            >
              <Plus className="w-3 h-3" />
              {t("workspace:projects.createProject")}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="shrink-0 sm:hidden"
            onClick={() => onViewChange?.("archived")}
          >
            {t("workspace:projects.showArchived")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0 sm:hidden"
            onClick={() => onViewChange?.("deleted")}
          >
            {t("workspace:projects.showDeleted")}
          </Button>
        </div>
        {visibleProjects?.length === 0 ? (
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
              <Button
                variant="outline"
                onClick={() => setKindFilter(undefined)}
              >
                {t("workspace:projects.showAllKinds")}
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={() =>
              document.body.classList.remove("taskdesk-dragging")
            }
          >
            <ProjectsTable>
              <TableBody>
                <SortableContext
                  items={visibleProjects?.map((project) => project.id) ?? []}
                  strategy={verticalListSortingStrategy}
                >
                  {visibleProjects?.map((project) => {
                    if (!project?.id || !project.statistics) return null;

                    const IconComponent =
                      icons[project.icon as keyof typeof icons] || icons.Layout;

                    const getStatusText = () => {
                      if (project.statistics.totalTasks === 0)
                        return t("workspace:projects.projectStatus.notStarted");
                      if (project.statistics.completionPercentage === 100)
                        return t("workspace:projects.projectStatus.complete");
                      return t("workspace:projects.projectStatus.inProgress");
                    };

                    const getStatusVariant = () => {
                      if (project.statistics.totalTasks === 0)
                        return "secondary";
                      if (project.statistics.completionPercentage === 100)
                        return "default";
                      return "outline";
                    };

                    return (
                      <SortableProjectRow
                        key={project.id}
                        id={project.id}
                        canReorder={canReorder}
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
                            {project.seenOnlyViaWorkspaceRole ? (
                              <JoinProject
                                projectId={project.id}
                                workspaceId={project.workspaceId}
                                canJoin={project?.canJoin === true}
                                projectName={project.name}
                                compact
                              />
                            ) : null}
                            <Badge
                              variant="secondary"
                              data-testid="project-kind-badge"
                            >
                              {project.kind === "managed_service"
                                ? t("workspace:projects.managedServiceBadge")
                                : t("common:modals.createProject.kindDelivery")}
                            </Badge>
                            {project.parentId &&
                              projectNameById.has(project.parentId) && (
                                <Badge
                                  variant="outline"
                                  data-testid="project-parent-badge"
                                >
                                  {t("workspace:projects.inParent", {
                                    name: projectNameById.get(project.parentId),
                                  })}
                                </Badge>
                              )}
                          </div>
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="flex flex-col gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Progress
                                aria-label={t("workspace:projects.completion", {
                                  name: project.name,
                                })}
                                value={project.statistics.completionPercentage}
                                className="w-16 h-2 shrink-0"
                              />
                              <span className="text-sm text-muted-foreground">
                                {project.statistics.completionPercentage}%
                              </span>
                            </div>
                            {project.descendantStatistics ? (
                              <div
                                className="flex flex-wrap items-center gap-2"
                                data-testid="project-visible-tree-progress"
                              >
                                <Progress
                                  aria-label={t(
                                    "workspace:projects.visibleTreeStatistics",
                                    { defaultValue: "Visible project tree" },
                                  )}
                                  value={
                                    project.descendantStatistics
                                      .completionPercentage
                                  }
                                  className="w-16 h-2 shrink-0"
                                />
                                <span className="min-w-0 text-xs text-muted-foreground">
                                  {t(
                                    "workspace:projects.visibleTreeStatistics",
                                    {
                                      defaultValue: "Visible project tree",
                                    },
                                  )}
                                  {": "}
                                  {
                                    project.descendantStatistics
                                      .completionPercentage
                                  }
                                  %{" · "}
                                  {project.descendantStatistics.totalTasks}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="py-3">
                          <span className="text-sm text-muted-foreground">
                            {project.statistics.dueDate
                              ? formatDateMedium(project.statistics.dueDate)
                              : t("workspace:projects.noDueDate")}
                          </span>
                        </TableCell>
                        <TableCell className="py-3">
                          <Badge variant={getStatusVariant()}>
                            {getStatusText()}
                          </Badge>
                        </TableCell>
                      </SortableProjectRow>
                    );
                  })}
                </SortableContext>
              </TableBody>
            </ProjectsTable>
          </DndContext>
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
    </>
  );
}
