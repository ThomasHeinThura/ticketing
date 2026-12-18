import { useQuery } from "@tanstack/react-query";
import { useMatch, useNavigate, useParams } from "@tanstack/react-router";
import {
  Badge,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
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
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Folder,
  Forward,
  MoreHorizontal,
  Pin,
  PinOff,
  Settings,
  SlidersHorizontal,
  Trash2,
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
import { ActionTooltip } from "@/components/common/action-tooltip";
import NamespaceBoundary from "@/components/common/namespace-boundary";
import {
  filterProjectsForDisplay,
  intersectProjectListPreference,
  moveProjectByOffsetInPreference,
  moveProjectInPreference,
  partitionProjectsForDisplay,
  pinProjectInPreference,
  projectListMoveAvailability,
  unpinProjectInPreference,
} from "@/components/project-list/project-list-order";
import { loadedModuleThenable } from "@/components/work-item/loaded-module-thenable";
import type getProjects from "@/fetchers/project/get-projects";
import useDeleteProject from "@/hooks/mutations/project/use-delete-project";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useDeferredEnhancement } from "@/hooks/use-deferred-enhancement";
import { useLiveAnnouncement } from "@/hooks/use-live-announcement";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useProjectListPreference } from "@/hooks/use-project-list-preference";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import {
  getDefaultAgentTerm,
  useAgentTranslation,
} from "@/lib/i18n/agent-translation";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";

// The closed creation form pulls in the icon catalogue and editor controls.
// Load it on creation intent instead of competing with sidebar/palette startup.
const CreateProjectModal = lazy(
  () => import("./shared/modals/create-project-modal"),
);

type NavProjectsSortableModule = typeof import("./nav-projects-sortable");
let navProjectsSortablePromise: Promise<NavProjectsSortableModule> | undefined;
let navProjectsSortableModule: NavProjectsSortableModule | undefined;
function loadNavProjectsSortable(): Promise<NavProjectsSortableModule> {
  if (navProjectsSortableModule)
    return loadedModuleThenable(navProjectsSortableModule);
  if (navProjectsSortablePromise) return navProjectsSortablePromise;
  navProjectsSortablePromise = import("./nav-projects-sortable").then(
    (module) => {
      navProjectsSortableModule = module;
      return module;
    },
    (error) => {
      navProjectsSortablePromise = undefined;
      throw error;
    },
  );
  return navProjectsSortablePromise;
}
const SortableProjectList = lazy(loadNavProjectsSortable);

function loadNavProjectsOptions() {
  return import("./nav-projects-options-popover");
}
const NavProjectsOptionsPopover = lazy(loadNavProjectsOptions);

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
  const openPendingAction = useOpenPendingAction();
  const { mutateAsync: deleteProject } = useDeleteProject();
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
  const openOptionsByKeyboard = useRef(false);
  const optionsTriggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusRestoreFrameRef = useRef(0);
  const [liveMessage, announce] = useLiveAnnouncement();
  useEffect(() => () => cancelAnimationFrame(focusRestoreFrameRef.current), []);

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

  const moveProjectByOffset = useCallback(
    (project: ProjectRecord, offset: -1 | 1) => {
      const result = moveProjectByOffsetInPreference({
        projects: projects ?? [],
        preference: preference.value,
        visibleProjectIds: visibleIds,
        projectId: project.id,
        offset,
        locale: i18n.language,
      });
      if (!result.changed) return;
      if (!savePreference(result.value)) return;
      const groupIds = visibleIds.filter(
        (id) => partition.pinnedIdSet.has(id) === (result.group === "pinned"),
      );
      const position = groupIds.indexOf(project.id) + offset + 1;
      if (position > 0) {
        announce(
          t("navigation:projectList.movedToPosition", {
            name: project.name,
            position,
            total: groupIds.length,
          }),
        );
      }
    },
    [
      projects,
      preference.value,
      visibleIds,
      partition,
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

  const togglePin = useCallback(
    (project: ProjectRecord) => {
      const unpinning = partition.pinnedIdSet.has(project.id);
      const next = unpinning
        ? unpinProjectInPreference(preference.value, project.id)
        : pinProjectInPreference(preference.value, project.id);
      if (savePreference(next) && unpinning && pinnedOnly)
        restoreFocusAfterProjectRemoval(project.id);
    },
    [
      partition,
      preference.value,
      savePreference,
      pinnedOnly,
      restoreFocusAfterProjectRemoval,
    ],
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
    true,
    loadNavProjectsSortable,
  );

  // The in-place approval dialog is the single confirmation (PA-3): no pre-confirm.
  const requestProjectDeletion = async (id: string) => {
    try {
      // Deletion is only requested; the project stays until the requester approves it.
      const pendingAction = await deleteProject({ id });
      await openPendingAction(pendingAction);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("common:pendingDeletion.requestFailed"),
      );
    }
  };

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

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                className="absolute top-1/2 -translate-y-1/2 end-1 flex size-7 items-center justify-center rounded-lg p-0 text-sidebar-foreground outline-hidden ring-sidebar-ring transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 peer-hover/menu-button:text-sidebar-accent-foreground after:-inset-2 after:absolute md:after:hidden group-data-[collapsible=icon]:hidden group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 data-popup-open:opacity-100 peer-data-[active=true]/menu-button:text-sidebar-accent-foreground md:opacity-0"
              />
            }
          >
            <MoreHorizontal />
            <span className="sr-only">
              {t("navigation:sidebar.more")} {project.name}
            </span>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-44 rounded-lg"
            side={isMobile ? "bottom" : "right"}
            align={isMobile ? "end" : "start"}
          >
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              onClick={() => handleProjectClick(project)}
            >
              <Folder className="text-muted-foreground" />
              <span>{t("navigation:projectList.viewProject")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              onClick={() => {
                navigator.clipboard.writeText(
                  `${window.location.origin}${routes.projectOverview.build({ projectKey: project.slug })}`,
                );
                toast.success(t("navigation:projectList.linkCopied"));
              }}
            >
              <Forward className="text-muted-foreground" />
              <span>{t("navigation:projectList.shareProject")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              onClick={() => togglePin(project)}
            >
              {pinned ? (
                <PinOff className="text-muted-foreground" />
              ) : (
                <Pin className="text-muted-foreground" />
              )}
              <span>
                {pinned
                  ? t("navigation:projectList.unpin")
                  : t("navigation:projectList.pinToTop")}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              disabled={!canMoveUp}
              onClick={() => moveProjectByOffset(project, -1)}
            >
              <ArrowUp className="text-muted-foreground" />
              <span>{t("navigation:projectList.moveUp")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              disabled={!canMoveDown}
              onClick={() => moveProjectByOffset(project, 1)}
            >
              <ArrowDown className="text-muted-foreground" />
              <span>{t("navigation:projectList.moveDown")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="min-h-9 items-center cursor-pointer text-sm"
              onClick={() => {
                navigate({
                  to: routes.projectSettingsGeneral.path,
                  params: { projectId: project.id },
                });
              }}
            >
              <Settings className="text-muted-foreground" />
              <span>{t("navigation:projectList.projectSettings")}</span>
            </DropdownMenuItem>
            {canDeleteProject && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="min-h-9 items-center text-destructive cursor-pointer text-sm"
                  onClick={() => void requestProjectDeletion(project.id)}
                >
                  <Trash2 className="text-destructive" />
                  <span>{t("navigation:projectList.deleteProject")}</span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </>
    );
  };

  if (!workspace) return null;

  const hiddenCount = partition.orderedProjects.length - visibleProjects.length;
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
            <Popover
              open={optionsOpen}
              onOpenChange={(open) => setOptionsOpen(open)}
            >
              <PopoverTrigger
                render={
                  <SidebarGroupAction
                    ref={optionsTriggerRef}
                    aria-label={t("navigation:projectList.options")}
                    className="right-auto top-1/2 -translate-y-1/2 ltr:end-6 rtl:end-6"
                    onKeyDown={(event) => {
                      openOptionsByKeyboard.current =
                        event.key === "Enter" || event.key === " ";
                    }}
                    onPointerDown={() => {
                      openOptionsByKeyboard.current = false;
                      void loadNavProjectsOptions();
                    }}
                    onFocus={() => void loadNavProjectsOptions()}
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
                <NamespaceBoundary
                  preload={loadNavProjectsOptions}
                  fallback={null}
                >
                  <Suspense fallback={null}>
                    <NavProjectsOptionsPopover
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
              ) : null}
            </Popover>
          </div>
          <CollapsiblePanel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-0.5" ref={listRef}>
                {enhance ? (
                  <Suspense
                    fallback={visibleProjects.map((project) => (
                      <SidebarMenuItem
                        key={project.id}
                        data-project-item={project.id}
                      >
                        {renderProjectContents(project)}
                      </SidebarMenuItem>
                    ))}
                  >
                    <SortableProjectList
                      projects={visibleProjects}
                      pinnedIds={partition.pinnedIdSet}
                      renderProjectContents={renderProjectContents}
                      onMoveProject={moveProject}
                      containerRef={listRef}
                    />
                  </Suspense>
                ) : (
                  visibleProjects.map((project) => (
                    <SidebarMenuItem
                      key={project.id}
                      data-project-item={project.id}
                    >
                      {renderProjectContents(project)}
                    </SidebarMenuItem>
                  ))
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
