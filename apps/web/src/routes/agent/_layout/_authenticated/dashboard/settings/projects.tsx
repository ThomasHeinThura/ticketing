import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  Button,
  ScrollOwnerProvider,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuItem,
} from "@taskdesk/ui";
import { useEffect, useId } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import ProjectNotFound from "@/components/project/project-not-found";
import SettingsSidebar, {
  useSettingsSidebarFilter,
} from "@/components/SettingsSidebar";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { getInitials } from "@/lib/get-initials";
import { getProjectSettingsMenuItems } from "@/lib/project-settings-navigation";
import {
  isSettingsDestinationVisible,
  settingsRegistry,
} from "@/lib/settings-registry";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/projects",
)({
  component: RouteComponent,
});

function RouteComponent() {
  const { t } = useTranslation();
  const projectLabelId = useId();
  const projectValueId = useId();
  const {
    workspace,
    role,
    canManageProjectSettings,
    canReadBudgets,
    canLogTime,
  } = useWorkspacePermission();
  const location = useLocation();
  const navigate = useNavigate();
  const selectedProjectMatch = location.pathname.match(
    /^\/dashboard\/settings\/projects\/([^/]+)\//,
  );
  const selectedProjectId = selectedProjectMatch?.[1] || "";
  const { data: projects, isSuccess: projectsLoaded } = useGetProjects({
    workspaceId: workspace?.id || "",
  });
  const selectedProject = projects?.find(
    (project) => project.id === selectedProjectId,
  );
  // The default list leaves archived projects out, so a miss is confirmed against the list
  // with archived projects before the URL is treated as missing or out of reach. That second
  // read runs only on a miss.
  const missingFromList =
    Boolean(selectedProjectId) && projectsLoaded && !selectedProject;
  const { data: listWithArchived, isSuccess: listWithArchivedLoaded } =
    useGetProjects(
      { workspaceId: workspace?.id || "", includeArchived: true },
      missingFromList,
    );
  const archivedProject = missingFromList
    ? listWithArchived?.find((project) => project.id === selectedProjectId)
    : undefined;
  const projectNotFound =
    missingFromList && listWithArchivedLoaded && !archivedProject;
  // An archived project still opens its settings (read-only guards live in each panel), so
  // the switcher label and sidebar links follow it the same way a live project does.
  const activeProject = selectedProject ?? archivedProject;
  const knownProjectId = activeProject?.id;
  // The budget API is project-scoped, so the Budget entry follows the selected project's own
  // capabilities (grants and ancestors) once the project is known; the workspace read is the
  // fallback until then, and for a project id that resolves to nothing.
  const projectAccess = useWorkspacePermission(
    knownProjectId ? workspace?.id : undefined,
    knownProjectId,
  );
  const menuItems = getProjectSettingsMenuItems(t, {
    canManageProjectSettings: canManageProjectSettings(),
    canManageFeatures: knownProjectId
      ? projectAccess.canManageProjectSettings()
      : canManageProjectSettings(),
    canReadBudgets: knownProjectId
      ? projectAccess.canReadBudgets()
      : canReadBudgets(),
    canLogTime: canLogTime(),
    canReadEstimates: Boolean(knownProjectId),
  });
  const sidebarFilter = useSettingsSidebarFilter();
  const visibleMenuItems = menuItems.filter((item) => {
    const entry = settingsRegistry.find(
      (candidate) => candidate.path === item.path,
    );
    return Boolean(
      entry &&
        isSettingsDestinationVisible(entry, { [entry.requires]: true }) &&
        (!sidebarFilter ||
          item.title.toLocaleLowerCase().includes(sidebarFilter)),
    );
  });

  const workspaceInitials = getInitials(workspace?.name, "WS");

  const selectedSegment =
    location.pathname.match(
      /^\/dashboard\/settings\/projects\/[^/]+\/([^/]+)/,
    )?.[1] || "general";

  useEffect(() => {
    const isProjectsRoot =
      location.pathname === "/dashboard/settings/projects" ||
      location.pathname === "/dashboard/settings/projects/";

    if (!isProjectsRoot || !projects || projects.length === 0) {
      return;
    }

    void navigate({
      to: "/dashboard/settings/projects/$projectId/general",
      params: { projectId: projects[0].id },
      replace: true,
    });
  }, [location.pathname, navigate, projects]);

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1248px] gap-6 lg:gap-8">
      <SettingsSidebar>
        <div className="p-2">
          <div className="mb-1 flex items-center gap-3 rounded-md px-2 py-2">
            <Avatar className="h-8 w-8">
              <AvatarImage
                src={workspace?.logo ?? ""}
                alt={workspace?.name || ""}
              />
              <AvatarFallback className="border border-sidebar-border/70 bg-sidebar-accent/70 text-xs font-medium text-sidebar-accent-foreground">
                {workspaceInitials}
              </AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-col md:min-w-fit">
              <p className="truncate text-sm md:overflow-visible md:text-clip md:whitespace-normal">
                {workspace?.name}
              </p>
              <p className="truncate text-xs text-sidebar-foreground capitalize md:overflow-visible md:text-clip md:whitespace-normal">
                {t(`team:roles.${role}`, { defaultValue: role })}
              </p>
            </div>
          </div>

          <SidebarGroup className="gap-1 p-1">
            <SidebarGroupLabel
              id={projectLabelId}
              className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground"
            >
              {t("navigation:projectSettings.projectLabel")}
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <Select
                value={selectedProjectId}
                onValueChange={(projectId) => {
                  if (!projectId) return;
                  const nextSegment = menuItems.some(
                    (item) => item.segment === selectedSegment,
                  )
                    ? selectedSegment
                    : "general";
                  const nextPath = menuItems.find(
                    (item) => item.segment === nextSegment,
                  )?.path;

                  void navigate({
                    to: (
                      nextPath ??
                      `/dashboard/settings/projects/$projectId/${nextSegment}`
                    ).replace("$projectId", projectId),
                  });
                }}
              >
                <SelectTrigger
                  aria-labelledby={`${projectLabelId} ${projectValueId}`}
                  className="h-8 text-sm font-normal text-foreground"
                  size="sm"
                >
                  <span
                    id={projectValueId}
                    className="truncate font-normal text-foreground"
                  >
                    {activeProject?.name ||
                      (projects?.length
                        ? t("settings:projectSwitcher.selectProject")
                        : t("settings:projectSwitcher.noProjects"))}
                  </span>
                </SelectTrigger>
                <SelectContent
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  alignItemWithTrigger={false}
                  className="w-(--anchor-width)"
                >
                  {projects?.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      <span className="font-normal text-foreground">
                        {project.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SidebarGroupContent>
          </SidebarGroup>

          {projectNotFound || visibleMenuItems.length === 0 ? null : (
            <SidebarGroup className="gap-1 p-1">
              <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                {t("navigation:page.settingsTitle")}
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="gap-0.5">
                  {visibleMenuItems.map((item) => {
                    const toUrl = activeProject
                      ? item.path.replace("$projectId", activeProject.id)
                      : "/dashboard/settings/projects";
                    const isActive = selectedSegment === item.segment;

                    return (
                      <SidebarMenuItem key={item.title}>
                        <Button
                          render={<Link to={toUrl} />}
                          variant="ghost"
                          size="sm"
                          disabled={!activeProject}
                          aria-current={isActive ? "page" : undefined}
                          className={cn(
                            "h-9 w-full justify-start gap-2.5 rounded-lg px-2.5 text-sm font-normal text-sidebar-foreground",
                            isActive &&
                              "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                          )}
                        >
                          <item.icon className="h-4 w-4" aria-hidden="true" />
                          <span>{item.title}</span>
                        </Button>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </div>
      </SettingsSidebar>

      {/* Keyboard-reachable scroll region (axe scrollable-region-focusable). */}
      <section
        id={SETTINGS_CONTENT_ID}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        aria-label={t("navigation:page.settingsTitle")}
        data-scroll-owner="page"
        className="flex-1 min-w-0 overflow-y-auto px-1 pb-6 sm:px-2 lg:px-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      >
        {/* A project id that is neither listed nor archived is missing or out of reach: one
            denial instead of each settings panel failing its own way. */}
        <ScrollOwnerProvider>
          {projectNotFound ? <ProjectNotFound /> : <Outlet />}
        </ScrollOwnerProvider>
      </section>
    </div>
  );
}
