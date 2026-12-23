import { useLocation } from "@tanstack/react-router";
import { Button, SkipToMainLink, useIsMobile } from "@taskdesk/ui";
import { ChevronLeft, PanelLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionTooltip } from "@/components/common/action-tooltip";
import PageTitle from "@/components/page-title";
import {
  SettingsBackButton,
  SettingsSidebarProvider,
} from "@/components/SettingsSidebar";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { isGodModePath } from "@/lib/god-mode-paths";
import { routes } from "@/lib/routes";

export type SettingsScope = "account" | "workspace" | "project" | "instance";

/** The scope a settings URL belongs to; the shared `/dashboard/settings` layout spans three. */
export function settingsScopeFromPath(pathname: string): SettingsScope {
  if (pathname.startsWith("/dashboard/settings/account")) return "account";
  if (pathname.startsWith("/dashboard/settings/projects")) return "project";
  if (isGodModePath(pathname)) return "instance";
  return "workspace";
}

const SETTINGS_MENU_SHEET_BREAKPOINT = 1024;

const scopeTitleKeys: Record<SettingsScope, string> = {
  account: "settings:account",
  workspace: "navigation:page.settingsWorkspaceTab",
  project: "navigation:projectList.projectSettings",
  instance: "navigation:sidebar.godMode",
};

/** Kaneo settings chrome shared by its existing account, workspace, project and instance areas. */
export function SettingsShell({
  children,
  scope,
  hasSidebar = true,
}: {
  children: ReactNode;
  /** The settings scope; without it the scope follows the URL. */
  scope?: SettingsScope;
  /** Hide the mobile settings drawer button when no SettingsSidebar is mounted (e.g. denied states). */
  hasSidebar?: boolean;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  // Matches SettingsSidebar: below lg the settings menu is a sheet, not a column (UX-10).
  const isMobile = useIsMobile(SETTINGS_MENU_SHEET_BREAKPOINT);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const { data: workspace, isLoading: isWorkspaceLoading } =
    useActiveWorkspace();
  const resolvedScope = scope ?? settingsScopeFromPath(location.pathname);
  const title = t(scopeTitleKeys[resolvedScope]);
  // Project settings go back to that project's board; the other scopes go back to the workspace.
  const settingsProjectId =
    resolvedScope === "project"
      ? location.pathname.match(
          /^\/dashboard\/settings\/projects\/([^/]+)/,
        )?.[1]
      : undefined;
  const { data: settingsProject } = useGetProjects(
    { workspaceId: workspace?.id ?? "" },
    Boolean(settingsProjectId),
    (projects) =>
      projects?.find(
        (project) => project.id === decodeURIComponent(settingsProjectId ?? ""),
      ),
  );
  const backToProject = settingsProject?.slug
    ? routes.workItemList.build(
        { projectKey: settingsProject.slug },
        { layout: "board", sort: "position", dir: "asc" },
      )
    : undefined;

  useEffect(() => {
    if (location.pathname) setSettingsMenuOpen(false);
  }, [location.pathname]);

  useLayoutEffect(() => {
    if (!isMobile) setSettingsMenuOpen(false);
  }, [isMobile]);

  return (
    <>
      <PageTitle title={title} />

      <div className="flex h-full w-full flex-col bg-sidebar p-2 sm:p-4">
        <div className="relative flex h-full min-h-0 flex-col gap-6 overflow-hidden rounded-md border border-border bg-card p-3 md:gap-4 sm:p-4">
          {/* The banner landmark holds the skip link, back button, and area title (axe region). */}
          <header className="shrink-0">
            <div
              className={
                resolvedScope !== "instance"
                  ? "mx-auto w-full max-w-[1248px]"
                  : "mx-auto w-full max-w-[1440px]"
              }
            >
              {/* WCAG 2.4.1 bypass block: the first Tab stop skips the back button and the settings
                  menu to the page content column (each settings frame marks it; else `main`). */}
              <SkipToMainLink
                label={t("common:a11y.skipToContent")}
                targetId={SETTINGS_CONTENT_ID}
              />
              <div className="flex items-center">
                {hasSidebar ? (
                  <ActionTooltip label={t("settings:openSettingsMenu")}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 lg:hidden"
                      aria-label={t("settings:openSettingsMenu")}
                      onClick={() => setSettingsMenuOpen(true)}
                    >
                      <PanelLeftIcon className="size-4" aria-hidden="true" />
                    </Button>
                  </ActionTooltip>
                ) : null}

                <div className="flex items-center gap-1 lg:hidden">
                  <ChevronLeft
                    className="size-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <p className="text-lg font-semibold">{title}</p>
                </div>

                <SettingsBackButton
                  workspaceId={workspace?.id}
                  workspaceLoading={Boolean(isWorkspaceLoading)}
                  backToProject={backToProject}
                  className="hidden lg:inline-flex"
                  wrapperClassName="hidden lg:inline-flex"
                />
              </div>

              {/* The settings area's name, not the page's heading: each settings page renders its
                  own h1, so the page has exactly one (axe page-has-heading-one). */}
              <p className="mt-4 hidden pl-1 text-xl/7 font-semibold tracking-tight lg:block">
                {title}
              </p>
            </div>
          </header>

          {/* Each settings area owns its existing sidebar; mobile opens that same scoped menu.
              `main-content` is the id the skip link targets (SidebarInset's id). */}
          <main id="main-content" className="min-h-0 flex-1 overflow-hidden">
            <SettingsSidebarProvider
              workspaceId={workspace?.id}
              workspaceLoading={Boolean(isWorkspaceLoading)}
              backToProject={backToProject}
              menuOpen={settingsMenuOpen}
              setMenuOpen={setSettingsMenuOpen}
            >
              {children}
            </SettingsSidebarProvider>
          </main>
        </div>
      </div>
    </>
  );
}
