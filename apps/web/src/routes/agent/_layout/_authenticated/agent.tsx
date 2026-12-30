import {
  createFileRoute,
  Navigate,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  LoadingStatus,
  ScrollOwnerProvider,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { lazy, Suspense, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import Layout from "@/components/common/layout";
import WorkspaceLayout from "@/components/common/workspace-layout";
import { ErrorDisplay } from "@/components/errors/error-display";
import { loadedModuleThenable } from "@/components/work-item/loaded-module-thenable";
import activateWorkspace from "@/fetchers/workspace/activate-workspace";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import useGetWorkspaces from "@/hooks/queries/workspace/use-get-workspaces";
import {
  type CanonicalAgentProjectView,
  isAgentHomePath,
  isAgentShellBypassPath,
  matchCanonicalAgentProjectPath,
} from "@/lib/agent-shell-routes";
import { parseAgentHomeSearch } from "@/lib/routes";

// `/agent` home is kaneo's own projects page, and every other `/agent/*` page renders inside
// kaneo's layout (AppSidebar + SidebarInset + breadcrumb header), the same shell as
// `/dashboard/*` — docs/02-design/design-principles.md § Integrate, don't add.
// Project controls are needed only after the project resolves. Keep them out of
// unrelated agent pages; the inherited frame loads alongside project data.
type ProjectLayoutModule = typeof import("@/components/common/project-layout");
let projectLayoutModule: ProjectLayoutModule | undefined;
// Once the frame is here (it is fetched below on a direct visit), `lazy` reads it in the same
// render instead of committing the skeleton frame first and revealing the page a Suspense
// throttle later (G11 work-list LCP).
const loadProjectLayout = (): Promise<ProjectLayoutModule> =>
  projectLayoutModule
    ? loadedModuleThenable(projectLayoutModule)
    : import("@/components/common/project-layout").then((module) => {
        projectLayoutModule = module;
        return module;
      });
const ProjectLayout = lazy(loadProjectLayout);
// UI chunks may download during the session check; data access still waits for it.
if (
  typeof window !== "undefined" &&
  /^\/agent\/projects\/[^/]+\/(work|backlog)\/?$/u.test(
    window.location.pathname,
  )
) {
  void Promise.resolve(loadProjectLayout()).catch(() => {
    // Rendering the lazy component surfaces a failed chunk through the route boundary.
  });
}

type ProjectsPageModule =
  typeof import("@/components/project-list/projects-page");
let projectsPagePromise: Promise<ProjectsPageModule> | undefined;
let projectsPageModule: ProjectsPageModule | undefined;
const loadProjectsPage = (): Promise<ProjectsPageModule> => {
  if (projectsPageModule) return loadedModuleThenable(projectsPageModule);
  if (projectsPagePromise) return projectsPagePromise;
  projectsPagePromise = import("@/components/project-list/projects-page").then(
    (module) => {
      projectsPageModule = module;
      return module;
    },
    (error) => {
      projectsPagePromise = undefined;
      throw error;
    },
  );
  return projectsPagePromise;
};
const ProjectsPage = lazy(loadProjectsPage);

// Not split: every /agent page renders inside this shell, so on a direct visit its code
// must arrive with the entry rather than after the router resolves it (G11 work-list LCP).
export const Route = createFileRoute("/_layout/_authenticated/agent")({
  validateSearch: parseAgentHomeSearch,
  beforeLoad: ({ location }) => {
    if (location.pathname === "/agent" || location.pathname === "/agent/") {
      void Promise.resolve(loadProjectsPage()).catch(() => undefined);
    }
  },
  component: AgentRootRoute,
  codeSplitGroupings: [],
});

const SECTION_TITLE_KEYS: Record<string, string> = {
  "all-tasks": "navigation:allTasks.title",
  inbox: "navigation:sidebar.inbox",
  "my-work": "navigation:sidebar.myWork",
  triage: "navigation:sidebar.triage",
  projects: "navigation:sidebar.projects",
  views: "navigation:sidebar.savedViews",
  search: "navigation:sidebar.search",
  settings: "navigation:sidebar.settings",
  "god-mode": "navigation:sidebar.godMode",
  "service-management": "navigation:sidebar.serviceManagement",
  "work-items": "navigation:sidebar.workItem",
  kb: "navigation:sidebar.knowledgeBase",
  reports: "navigation:sidebar.reports",
  timesheet: "navigation:sidebar.timesheet",
  timeline: "navigation:sidebar.timeline",
  dashboard: "navigation:sidebar.dashboard",
};

export function agentSectionTitleKey(pathname: string): string {
  const section = pathname.replace(/^\/agent\/?/, "").split("/")[0] ?? "";
  return SECTION_TITLE_KEYS[section] ?? "navigation:sidebar.overview";
}

function AgentHome() {
  const { t } = useTranslation();
  const { view, kind } = Route.useSearch();
  const navigate = useNavigate();
  const { data: activeWorkspace, isLoading } = useActiveWorkspace();
  const {
    data: workspaces,
    isLoading: isWorkspacesLoading,
    error: workspacesError,
    refetch: refetchWorkspaces,
  } = useGetWorkspaces();
  const workspace = activeWorkspace ?? workspaces?.[0];
  const activatedWorkspaceRef = useRef<string | null>(null);
  useEffect(() => {
    const firstWorkspaceId = workspaces?.[0]?.id;
    if (
      activeWorkspace ||
      isLoading ||
      !firstWorkspaceId ||
      activatedWorkspaceRef.current === firstWorkspaceId
    )
      return;
    activatedWorkspaceRef.current = firstWorkspaceId;
    void activateWorkspace(firstWorkspaceId).catch(() => {});
  }, [activeWorkspace, isLoading, workspaces]);
  const pending = !workspace && (isLoading || isWorkspacesLoading);
  const placeholderVisible = useDelayedPending(pending);
  const fallback = (visible: boolean) => (
    <WorkspaceLayout title={t("navigation:sidebar.projects")}>
      <LoadingStatus visible={visible} label={t("common:empty.loading")}>
        <div
          data-testid="workspace-projects-route-pending"
          className="flex flex-col gap-4 p-6"
        >
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      </LoadingStatus>
    </WorkspaceLayout>
  );
  // No active workspace yet (activation still landing): show the first one. No workspace at
  // all: onboarding, as /dashboard does. Never bounce back to /dashboard, which would loop.
  if (!workspacesError && (pending || placeholderVisible))
    return (
      <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
        {fallback(placeholderVisible)}
      </div>
    );
  if (!workspace) {
    // Failed discovery is not evidence that this account has no workspace.
    if (workspacesError)
      return (
        <WorkspaceLayout title={t("navigation:sidebar.projects")}>
          <ErrorDisplay
            error={workspacesError}
            onRetry={() => void refetchWorkspaces()}
          />
        </WorkspaceLayout>
      );
    return <Navigate to="/onboarding" />;
  }
  return (
    <Suspense fallback={fallback(true)}>
      <ProjectsPage
        workspaceId={workspace.id}
        view={view === "archived" || view === "deleted" ? view : "active"}
        listView={view === "grid" ? "grid" : "table"}
        onListViewChange={(nextView) =>
          navigate({
            to: "/agent",
            search: {
              view: nextView === "table" ? undefined : nextView,
              ...(kind ? { kind } : {}),
            },
          })
        }
        onViewChange={(nextView) =>
          navigate({
            to: "/agent",
            search: {
              ...(nextView === "active" ? {} : { view: nextView }),
              // Recovery views are administration surfaces: ordinary navigation into them
              // must not carry a personal/deep-link kind that can hide rows needing recovery.
              ...(nextView === "active" && kind ? { kind } : {}),
            },
          })
        }
        kindFilter={kind}
        onKindFilterChange={(nextKind) =>
          navigate({
            to: "/agent",
            search: {
              ...(view ? { view } : {}),
              ...(nextKind ? { kind: nextKind } : {}),
            },
          })
        }
      />
    </Suspense>
  );
}

function AgentSectionTitle({ pathname }: { pathname: string }) {
  const { t } = useTranslation();
  return t(agentSectionTitleKey(pathname));
}

function CanonicalProjectFrame({
  projectKey,
  view,
}: {
  projectKey: string;
  view: CanonicalAgentProjectView;
}) {
  const backlog = view === "backlog";
  // The Timeline keeps Kaneo's Gantt live through the frame, as its old dashboard URL did.
  const timeline = view === "timeline";
  // Every view except the work list, backlog and Timeline (which scrolls its own grid)
  // scrolls its own page inside the frame.
  const agile = view !== "work" && !backlog && !timeline;
  const { data: workspace } = useActiveWorkspace();
  const { data: projects } = useGetProjects({
    workspaceId: workspace?.id ?? "",
  });
  const project = projects?.find((candidate) => candidate.slug === projectKey);
  return (
    <Suspense
      fallback={
        <WorkspaceLayout title={projectKey}>
          <Skeleton className="h-10 w-full" />
        </WorkspaceLayout>
      }
    >
      <ProjectLayout
        projectId={project?.id ?? ""}
        workspaceId={project?.workspaceId ?? workspace?.id ?? ""}
        showViewSwitcher={Boolean(project)}
        activeView={
          backlog
            ? "backlog"
            : view === "work"
              ? "board"
              : timeline
                ? "gantt"
                : view
        }
        realtimeMode={backlog || timeline ? "canonical" : "page"}
      >
        {agile ? (
          <section
            className="h-full overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            data-scroll-owner="page"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
            tabIndex={0}
            aria-label={project?.name ?? projectKey}
          >
            <ScrollOwnerProvider>
              <Outlet />
            </ScrollOwnerProvider>
          </section>
        ) : (
          <Outlet />
        )}
      </ProjectLayout>
    </Suspense>
  );
}

// No `useTranslation` here: a translation load would re-render this route and with it the
// whole page under `<Outlet />` (500 work-list rows, G11 LCP). Only the title subscribes.
function isWorkspaceTimelinePath(pathname: string): boolean {
  return pathname === "/agent/timeline" || pathname === "/agent/timeline/";
}

function AgentRootRoute() {
  const pathname = useLocation({ select: (location) => location.pathname });
  if (isAgentHomePath(pathname)) {
    return (
      <Layout>
        <AgentHome />
      </Layout>
    );
  }
  // Settings use kaneo's full-page settings shell, as /dashboard/settings does. A work item's
  // full page and a project's Calendar bring their own header, so they get no frame here.
  if (isAgentShellBypassPath(pathname)) {
    return <Outlet />;
  }
  // The project Overview (the bare project URL), its tabs, and the P5 agile and pages screens
  // (list and one level of detail) share the frame.
  const projectPath = matchCanonicalAgentProjectPath(pathname);
  if (projectPath) {
    let projectKey = projectPath.projectKey;
    try {
      projectKey = decodeURIComponent(projectKey);
    } catch {
      /* The route handles malformed identifiers. */
    }
    return (
      <Layout>
        <CanonicalProjectFrame
          projectKey={projectKey}
          view={projectPath.view}
        />
      </Layout>
    );
  }
  return (
    <Layout>
      <WorkspaceLayout
        title={<AgentSectionTitle pathname={pathname} />}
        scroll={!isWorkspaceTimelinePath(pathname)}
      >
        <Outlet />
      </WorkspaceLayout>
    </Layout>
  );
}
