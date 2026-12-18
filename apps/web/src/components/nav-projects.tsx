import { useQuery } from "@tanstack/react-query";
import { useMatch, useNavigate, useParams } from "@tanstack/react-router";
import {
  Alert,
  AlertAction,
  AlertDescription,
  Badge,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  DropdownMenu,
  DropdownMenuTrigger,
  Popover,
  PopoverTrigger,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@taskdesk/ui";
import {
  ChevronRight,
  Folder,
  MoreHorizontal,
  Pin,
  SlidersHorizontal,
} from "lucide-react";
import {
  Component,
  type ComponentType,
  type ReactNode,
  lazy as reactLazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ActionTooltip } from "@/components/common/action-tooltip";
import NamespaceBoundary from "@/components/common/namespace-boundary";
import {
  filterProjectsForDisplay,
  intersectProjectListPreference,
  moveProjectInPreference,
  partitionProjectsForDisplay,
  projectListMoveAvailability,
} from "@/components/project-list/project-list-order";
import type getProjects from "@/fetchers/project/get-projects";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useDeferredEnhancement } from "@/hooks/use-deferred-enhancement";
import { useLiveAnnouncement } from "@/hooks/use-live-announcement";
import { useProjectListPreference } from "@/hooks/use-project-list-preference";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { whenAllNamespacesLoaded } from "@/lib/i18n";
import {
  getDefaultAgentTerm,
  useAgentTranslation,
} from "@/lib/i18n/agent-translation";
import {
  importWithRetry,
  isChunkLoadError,
  rememberCssPreloadFailure,
  resettableLazy,
} from "@/lib/lazy-retry";

// The closed creation form pulls in the icon catalogue and editor controls.
// Load it on creation intent instead of competing with sidebar/palette startup.
const CreateProjectModal = reactLazy(
  () => import("./shared/modals/create-project-modal"),
);

// biome-ignore lint/suspicious/noExplicitAny: the same constraint as `React.lazy`, so component props are kept.
function lazySurface<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
) {
  const preload = rememberCssPreloadFailure(load);
  const holder = resettableLazy(preload);
  return {
    preload,
    get Component() {
      return holder.Component;
    },
  };
}

function importNavProjectsSortable() {
  return Promise.all([
    importWithRetry(() => import("./nav-projects-sortable")),
    whenAllNamespacesLoaded(),
  ]).then(([module]) => module);
}
function importNavProjectsOptions() {
  return importWithRetry(() => import("./nav-projects-options-popover"));
}
function importNavProjectsItemMenu() {
  return importWithRetry(() => import("./nav-projects-item-menu"));
}
const SortableSurface = lazySurface(importNavProjectsSortable);
const OptionsSurface = lazySurface(importNavProjectsOptions);
const ItemMenuSurface = lazySurface(importNavProjectsItemMenu);
const loadNavProjectsSortable = SortableSurface.preload;
const loadNavProjectsOptions = OptionsSurface.preload;
const loadNavProjectsItemMenu = ItemMenuSurface.preload;

class LazySurfaceErrorBoundary extends Component<
  {
    children: ReactNode;
    fallback: ReactNode;
    resetKey: unknown;
    onError?: (error: unknown) => void;
  },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }
  componentDidUpdate(prevProps: Readonly<typeof this.props>) {
    if (this.state.failed && this.props.resetKey !== prevProps.resetKey)
      this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function ChunkRetryAlert({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: (byKeyboard: boolean) => void;
}) {
  const { t } = useAgentTranslation();
  const chunkError = isChunkLoadError(error);
  const pointerActivated = useRef(false);
  return (
    <div className="mt-1 px-1">
      <Alert variant="error">
        <AlertDescription>
          {t(
            chunkError
              ? "common:error.messages.chunkLoad"
              : "common:error.messages.unknown",
          )}
        </AlertDescription>
        <AlertAction>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onPointerDown={() => {
              pointerActivated.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ")
                pointerActivated.current = false;
            }}
            onClick={() => {
              const byKeyboard = !pointerActivated.current;
              pointerActivated.current = false;
              if (chunkError) window.location.reload();
              else onRetry(byKeyboard);
            }}
          >
            {t(chunkError ? "common:actions.tryAgain" : "common:actions.retry")}
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}

type ProjectRecord = NonNullable<
  Awaited<ReturnType<typeof getProjects>>
>[number];

/**
 * The project of the work item detail the page loads (same key as `workItemDetailKey`). The
 * sidebar observes that query but never fetches it, and it passes no query function on
 * purpose: TanStack keeps one options object per query, so a `skipToken` here replaced the
 * page's fetcher and its refetch after a version conflict sent nothing. A query without a
 * query function borrows the fetcher of the observer that has one.
 */
export function useCachedWorkItemProjectId(key: string | undefined) {
  const { data } = useQuery<{ projectId?: string } | null>({
    queryKey: ["work-items", "detail", key ?? ""],
    enabled: false,
  });
  return key ? data?.projectId : undefined;
}

export function NavProjects() {
  const { t, i18n } = useAgentTranslation();
  const { isMobile } = useSidebar();
  const { data: workspace } = useActiveWorkspace();
  const workspaceId = workspace?.id;
  const { data: projects } = useGetProjects({
    workspaceId: workspaceId || "",
  });
  const preference = useProjectListPreference(workspaceId);
  const { canCreateProjects, canDeleteProjects } = useWorkspacePermission();
  const canCreate = canCreateProjects();
  const canDeleteProject = canDeleteProjects();
  const navigate = useNavigate();
  const {
    workspaceId: currentWorkspaceId,
    projectId: currentProjectId,
    projectKey: currentProjectKey,
  } = useParams({
    strict: false,
  });

  // A work item page (`/agent/work-items/$key`) carries no project param: its project is
  // the loaded item's, or, before the detail has loaded, the key's prefix (`HELP-8` -> `HELP`;
  // a project key may itself contain hyphens, so only the last segment is the number).
  const workItemMatch = useMatch({
    from: "/_layout/_authenticated/agent/work-items/$key",
    shouldThrow: false,
  });
  const workItemKey = workItemMatch?.params.key;
  const workItemProjectId = useCachedWorkItemProjectId(workItemKey);
  const workItemProjectKey = workItemKey?.match(/^(.+)-\d+$/u)?.[1];

  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] =
    useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [optionsError, setOptionsError] = useState<unknown>(null);
  const [openMenuProjectId, setOpenMenuProjectId] = useState<string | null>(
    null,
  );
  const [menuError, setMenuError] = useState<{
    projectId: string;
    error: unknown;
  } | null>(null);
  const openOptionsByKeyboard = useRef(false);
  const optionsTriggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusRestoreFrameRef = useRef(0);
  const [liveMessage, announce] = useLiveAnnouncement();
  useEffect(() => () => cancelAnimationFrame(focusRestoreFrameRef.current), []);

  const updateOptionsOpen = useCallback((open: boolean) => {
    setOptionsOpen(open);
    if (open) {
      setOptionsError(null);
      return;
    }
    openOptionsByKeyboard.current = false;
  }, []);

  // Search and pinned-only stay out of the URL and out of storage (VW-4): they are
  // per-surface memory and reset whenever the workspace underneath them changes.
  const [transientFilters, setTransientFilters] = useState<{
    workspaceId: string | undefined;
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

  // Reset is shared with the projects page through the preference entry. Track the
  // generation per workspace so an account/workspace switch itself is not mistaken for one.
  const resetSeenRef = useRef({
    workspaceId,
    generation: preference.resetGeneration,
  });
  useEffect(() => {
    const seen = resetSeenRef.current;
    if (seen.workspaceId !== workspaceId) {
      resetSeenRef.current = {
        workspaceId,
        generation: preference.resetGeneration,
      };
      return;
    }
    if (seen.generation === preference.resetGeneration) return;
    seen.generation = preference.resetGeneration;
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
  }, [preference.resetGeneration, workspaceId]);

  const partition = useMemo(
    () =>
      partitionProjectsForDisplay(
        projects ?? [],
        preference.value,
        i18n.language,
      ),
    [projects, preference.value, i18n.language],
  );
  const visibleProjects = useMemo(
    () =>
      filterProjectsForDisplay(partition.orderedProjects, {
        query: search,
        kind: preference.value.kind,
        pinnedOnly,
        pinnedIds: partition.pinnedIdSet,
        locale: i18n.language,
      }),
    [partition, search, pinnedOnly, preference.value.kind, i18n.language],
  );
  const visibleIds = useMemo(
    () => visibleProjects.map((project) => project.id),
    [visibleProjects],
  );
  useEffect(() => {
    if (openMenuProjectId && !visibleIds.includes(openMenuProjectId))
      setOpenMenuProjectId(null);
  }, [openMenuProjectId, visibleIds]);
  const liveProjectIds = useMemo(
    () =>
      projects === undefined
        ? undefined
        : new Set(projects.map((project) => project.id)),
    [projects],
  );

  // A disappearing/revoked project must not make an unrelated personal write fail with a
  // stale-reference 404. Intersect only once the live list is known; while it is loading,
  // never guess an empty live set and destroy stored order.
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
    if (projects === undefined) return;
    trimToProjects(projects.map((project) => project.id));
  }, [projects, trimToProjects]);

  // One O(N) pass over the already grouped visible order replaces two full partition/sort
  // computations per row. A row can move only to a visible neighbour in its own pin group.
  const moveAvailability = useMemo(
    () => projectListMoveAvailability(visibleIds, partition.pinnedIdSet),
    [visibleIds, partition.pinnedIdSet],
  );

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

  const restoreFocusAfterProjectRemoval = useCallback(
    (projectId: string) => {
      const index = visibleIds.indexOf(projectId);
      if (index === -1) return;
      const survivors = visibleIds.filter((id) => id !== projectId);
      const survivorId =
        survivors[Math.min(index, Math.max(survivors.length - 1, 0))];
      focusRestoreFrameRef.current = requestAnimationFrame(() => {
        const item = survivorId
          ? listRef.current?.querySelector<HTMLElement>(
              `[data-project-item="${window.CSS.escape(survivorId)}"]`,
            )
          : undefined;
        const focusable = item?.querySelector<HTMLElement>(
          "a[href], button:not([disabled])",
        );
        (focusable ?? optionsTriggerRef.current)?.focus();
      });
    },
    [visibleIds],
  );

  const saveSort = useCallback(
    (sort: typeof preference.value.sort) => {
      if (sort === preference.value.sort) return;
      savePreference({ ...preference.value, sort });
    },
    [preference.value, savePreference],
  );
  const saveKind = useCallback(
    (kind: typeof preference.value.kind) => {
      if (kind === preference.value.kind) return;
      savePreference({ ...preference.value, kind });
    },
    [preference.value, savePreference],
  );

  const resetAll = useCallback(() => {
    if (!preference.reset()) return;
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
  }, [preference, workspaceId]);

  const clearTransientFilters = useCallback(() => {
    setTransientFilters({ workspaceId, search: "", pinnedOnly: false });
    if (preference.value.kind !== "all")
      savePreference({ ...preference.value, kind: "all" });
    // The Clear control disappears with the banner; move focus to the surviving options
    // trigger instead of dropping it on <body>.
    focusRestoreFrameRef.current = requestAnimationFrame(() => {
      optionsTriggerRef.current?.focus();
    });
  }, [preference.value, workspaceId, savePreference]);

  // Rows upgrade to dnd-kit sortables after paint, once no focus or pointer is inside.
  const enhance = useDeferredEnhancement(
    listRef,
    Boolean(workspace && projects && projects.length > 0),
    loadNavProjectsSortable,
  );

  const isCurrentProject = (project: ProjectRecord) => {
    if (workItemKey)
      return workItemProjectId
        ? workItemProjectId === project.id
        : workItemProjectKey === project.slug;
    return (
      currentProjectKey === project.slug ||
      (currentProjectId === project.id && currentWorkspaceId === workspace?.id)
    );
  };

  // S3: a project opens on its Overview; the work view is one tab away.
  const handleProjectClick = (project: ProjectRecord) => {
    navigate({
      to: "/agent/projects/$projectKey",
      params: {
        projectKey: project.slug,
      },
    });
  };

  const renderProjectContents = (
    project: ProjectRecord,
    dragHandle?: ReactNode,
  ) => {
    const pinned = partition.pinnedIdSet.has(project.id);
    const { canMoveUp = false, canMoveDown = false } =
      moveAvailability.get(project.id) ?? {};
    return (
      <>
        <SidebarMenuButton
          isActive={isCurrentProject(project)}
          size="default"
          className="min-h-9 gap-2.5 ps-2 pe-16 text-sm hover:bg-transparent hover:text-sidebar-accent-foreground active:bg-transparent"
          onClick={() => handleProjectClick(project)}
        >
          <Folder aria-hidden="true" />
          <span title={project.name} className="truncate">
            {project.name}
          </span>
          {pinned ? (
            <>
              <Pin
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground"
              />
              <span className="sr-only">
                {t("navigation:projectList.pinned")}
              </span>
            </>
          ) : null}
        </SidebarMenuButton>

        {dragHandle}

        <DropdownMenu
          open={openMenuProjectId === project.id}
          onOpenChange={(open) => {
            if (open) setMenuError(null);
            setOpenMenuProjectId(open ? project.id : null);
          }}
        >
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  void loadNavProjectsItemMenu().catch(() => undefined);
                }}
                onFocus={() =>
                  void loadNavProjectsItemMenu().catch(() => undefined)
                }
                className="absolute top-1/2 -translate-y-1/2 end-1 flex size-7 items-center justify-center rounded-lg p-0 text-sidebar-foreground outline-hidden ring-sidebar-ring transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 peer-hover/menu-button:text-sidebar-accent-foreground after:-inset-2 after:absolute md:after:hidden group-data-[collapsible=icon]:hidden group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 data-popup-open:opacity-100 peer-data-[active=true]/menu-button:text-sidebar-accent-foreground md:opacity-0"
              />
            }
          >
            <MoreHorizontal />
            <span className="sr-only">
              {t("navigation:sidebar.more")} {project.name}
            </span>
          </DropdownMenuTrigger>
          {openMenuProjectId === project.id ? (
            <LazySurfaceErrorBoundary
              fallback={null}
              resetKey={openMenuProjectId === project.id}
              onError={(error) => {
                setMenuError({ projectId: project.id, error });
                setOpenMenuProjectId((current) =>
                  current === project.id ? null : current,
                );
              }}
            >
              <NamespaceBoundary
                preload={loadNavProjectsItemMenu}
                fallback={null}
              >
                <Suspense fallback={null}>
                  <ItemMenuSurface.Component
                    project={project}
                    projects={projects ?? []}
                    pinned={pinned}
                    pinnedOnly={pinnedOnly}
                    pinnedIds={partition.pinnedIdSet}
                    canMoveUp={canMoveUp}
                    canMoveDown={canMoveDown}
                    canDeleteProject={canDeleteProject}
                    isMobile={isMobile}
                    preferenceValue={preference.value}
                    visibleProjectIds={visibleIds}
                    savePreference={savePreference}
                    onRestoreFocus={restoreFocusAfterProjectRemoval}
                    onAnnounce={announce}
                    onOpenProject={handleProjectClick}
                  />
                </Suspense>
              </NamespaceBoundary>
            </LazySurfaceErrorBoundary>
          ) : null}
        </DropdownMenu>
      </>
    );
  };

  if (!workspace) return null;

  const hiddenCount = partition.orderedProjects.length - visibleProjects.length;
  const staticProjectList = visibleProjects.map((project) => (
    <SidebarMenuItem key={project.id} data-project-item={project.id}>
      {renderProjectContents(project)}
    </SidebarMenuItem>
  ));
  const filtersActive =
    Boolean(search.trim()) ||
    pinnedOnly ||
    preference.value.kind !== "all" ||
    preference.value.sort !== "custom";

  return (
    <>
      <Collapsible defaultOpen className="group/collapsible">
        <SidebarGroup className="group-data-[collapsible=icon]:hidden gap-1 p-2 pt-1">
          <div className="relative flex items-center">
            <ActionTooltip label={getDefaultAgentTerm(i18n, "project", 2)}>
              <CollapsibleTrigger
                className="flex-1 data-panel-open:[&_svg]:rotate-90"
                render={
                  <SidebarGroupLabel className="relative h-7 w-full cursor-pointer px-0 pe-11 text-sidebar-accent-foreground" />
                }
              >
                <span className="min-w-0 flex-1 truncate">
                  {t("navigation:sidebar.projects")}
                </span>
                <ChevronRight className="absolute end-0 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-sidebar-foreground transition-transform duration-base" />
              </CollapsibleTrigger>
            </ActionTooltip>
            <Popover open={optionsOpen} onOpenChange={updateOptionsOpen}>
              <PopoverTrigger
                render={
                  <SidebarGroupAction
                    ref={optionsTriggerRef}
                    type="button"
                    aria-label={t("navigation:projectList.options")}
                    className="right-auto top-1/2 -translate-y-1/2 ltr:end-6 rtl:end-6"
                    onKeyDown={(event) => {
                      openOptionsByKeyboard.current =
                        event.key === "Enter" || event.key === " ";
                    }}
                    onPointerDown={() => {
                      openOptionsByKeyboard.current = false;
                      void loadNavProjectsOptions().catch(() => undefined);
                    }}
                    onFocus={() =>
                      void loadNavProjectsOptions().catch(() => undefined)
                    }
                  />
                }
              >
                <SlidersHorizontal aria-hidden="true" />
                {filtersActive ? (
                  <span
                    data-testid="project-list-options-active"
                    aria-hidden="true"
                    className="absolute -end-0.5 -top-0.5 size-1.5 rounded-full bg-primary"
                  />
                ) : null}
              </PopoverTrigger>
              {optionsOpen ? (
                <LazySurfaceErrorBoundary
                  fallback={null}
                  resetKey={optionsOpen}
                  onError={(error) => {
                    setOptionsOpen(false);
                    openOptionsByKeyboard.current = false;
                    setOptionsError(error);
                  }}
                >
                  <NamespaceBoundary
                    preload={loadNavProjectsOptions}
                    fallback={null}
                  >
                    <Suspense fallback={null}>
                      <OptionsSurface.Component
                        search={search}
                        onSearchChange={setSearch}
                        kind={preference.value.kind}
                        onKindChange={saveKind}
                        sort={preference.value.sort}
                        onSortChange={saveSort}
                        pinnedOnly={pinnedOnly}
                        onPinnedOnlyChange={setPinnedOnly}
                        onReset={resetAll}
                        autoFocusSearch={openOptionsByKeyboard.current}
                      />
                    </Suspense>
                  </NamespaceBoundary>
                </LazySurfaceErrorBoundary>
              ) : null}
            </Popover>
          </div>
          <CollapsiblePanel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-0.5" ref={listRef}>
                {enhance ? (
                  <LazySurfaceErrorBoundary
                    fallback={staticProjectList}
                    resetKey={`${workspace.id}:${visibleProjects.length}:${enhance}`}
                  >
                    <Suspense fallback={staticProjectList}>
                      <SortableSurface.Component
                        projects={visibleProjects}
                        pinnedIds={partition.pinnedIdSet}
                        renderProjectContents={renderProjectContents}
                        onMoveProject={moveProject}
                        containerRef={listRef}
                      />
                    </Suspense>
                  </LazySurfaceErrorBoundary>
                ) : (
                  staticProjectList
                )}

                {canCreate && (
                  <SidebarMenuItem className="mt-1">
                    <SidebarMenuButton
                      size="default"
                      className="min-h-9 ps-2 text-sm hover:bg-transparent hover:text-sidebar-accent-foreground active:bg-transparent"
                      onClick={() => setIsCreateProjectModalOpen(true)}
                    >
                      <span>{t("navigation:projectList.addProject")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
              </SidebarMenu>
              {optionsError ? (
                <ChunkRetryAlert
                  error={optionsError}
                  onRetry={(byKeyboard) => {
                    openOptionsByKeyboard.current = byKeyboard;
                    optionsTriggerRef.current?.focus({ preventScroll: true });
                    void loadNavProjectsOptions().catch(() => undefined);
                    updateOptionsOpen(true);
                  }}
                />
              ) : null}
              {menuError ? (
                <ChunkRetryAlert
                  error={menuError.error}
                  onRetry={() => {
                    const projectId = menuError.projectId;
                    setMenuError(null);
                    void loadNavProjectsItemMenu().catch(() => undefined);
                    setOpenMenuProjectId(projectId);
                  }}
                />
              ) : null}
              {preference.unsent ? (
                <div className="px-1 pt-1">
                  <Badge
                    variant="outline"
                    className="text-xs"
                    data-testid="sidebar-project-list-unsent"
                  >
                    {t("navigation:projectList.savePendingShort")}
                  </Badge>
                </div>
              ) : null}
              {hiddenCount > 0 ? (
                <div className="mt-1 flex items-center justify-between gap-2 px-1">
                  <span className="text-xs text-muted-foreground">
                    {t("navigation:projectList.filtersHideItems")}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground"
                    onClick={clearTransientFilters}
                  >
                    {t("navigation:projectList.clearFilters")}
                  </Button>
                </div>
              ) : null}
            </SidebarGroupContent>
          </CollapsiblePanel>
        </SidebarGroup>
      </Collapsible>

      {isCreateProjectModalOpen ? (
        <Suspense fallback={null}>
          <CreateProjectModal
            open
            onClose={() => setIsCreateProjectModalOpen(false)}
          />
        </Suspense>
      ) : null}

      {createPortal(
        <div role="status" aria-live="polite" className="sr-only">
          {liveMessage}
        </div>,
        document.body,
      )}
    </>
  );
}
