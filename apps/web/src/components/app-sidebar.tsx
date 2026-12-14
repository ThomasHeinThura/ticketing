import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  useSidebar,
} from "@taskdesk/ui";
import type * as React from "react";
import { Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { NavMain } from "@/components/nav-main";
import { ThemeToggleDropdown } from "@/components/theme-toggle-dropdown";
import { VersionDisplay } from "@/components/version-display";
import { WorkspaceSwitcher } from "@/components/workspace-switcher";
import { shortcuts } from "@/constants/shortcuts";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { resettableLazy } from "@/lib/lazy-retry";
import { markSidebarShown } from "@/lib/sidebar-shown";
import { useUserPreferencesStore } from "@/store/user-preferences";
import Search from "./search";
import ResizeHandle from "./work-item/work-item-column-resize-handle";

// Replaced after a failed import, so a later render imports the project list afresh.
const NavProjects = resettableLazy(() =>
  import("@/components/nav-projects").then((module) => ({
    default: module.NavProjects,
  })),
);

/**
 * Rendered with the lazy project list, the sidebar's last piece: once it commits, the sidebar
 * has rendered and the command palette may mount (lib/sidebar-shown.ts).
 */
function SidebarShown() {
  useEffect(() => markSidebarShown(), []);
  return null;
}

type AppSidebarProps = Omit<
  React.ComponentProps<typeof Sidebar>,
  "closeLabel" | "mobileDescription" | "mobileTitle"
>;

function SidebarResize({ preview }: { preview: (width?: number) => void }) {
  const { t } = useTranslation();
  const { sidebarWidth, setSidebarWidth } = useUserPreferencesStore();
  const [viewport, setViewport] = useState(window.innerWidth);
  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return (
    <ResizeHandle
      label={t("common:a11y.resizeColumn", {
        column: t("common:sidebar.title"),
      })}
      testId="sidebar-resize"
      stretch
      edge
      currentWidth={Number.isFinite(sidebarWidth) ? sidebarWidth : 240}
      minWidth={200}
      maxWidth={Math.max(200, Math.min(800, viewport - 560))}
      onPreview={preview}
      onCancel={() => preview()}
      onCommit={(width) => {
        setSidebarWidth(width);
        preview();
      }}
      onReset={() => setSidebarWidth(undefined)}
    />
  );
}

export function AppSidebar({
  onResizePreview,
  ...props
}: AppSidebarProps & { onResizePreview?: (width?: number) => void }) {
  const { t } = useTranslation();
  const { toggleSidebar, isMobile, open } = useSidebar();

  useRegisterShortcuts({
    modifierShortcuts: {
      [shortcuts.sidebar.prefix]: {
        [shortcuts.sidebar.toggle]: toggleSidebar,
      },
    },
  });

  return (
    <Sidebar
      closeLabel={t("common:actions.close")}
      collapsible="offcanvas"
      mobileDescription={t("common:sidebar.mobileDescription")}
      mobileTitle={t("common:sidebar.title")}
      variant="inset"
      className="border-none pt-1.5"
      {...props}
    >
      <SidebarHeader className="pt-1 pb-1.5">
        <WorkspaceSwitcher />
      </SidebarHeader>
      <SidebarContent className="overflow-hidden gap-1 py-1" nativeScroll>
        <Search />
        <NavMain />
        <Suspense
          fallback={
            <SidebarGroup className="group-data-[collapsible=icon]:hidden gap-1 p-2 pt-1">
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuSkeleton />
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuSkeleton />
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
          }
        >
          <NavProjects.Component />
          <SidebarShown />
        </Suspense>
      </SidebarContent>
      <SidebarFooter>
        <div className="flex items-center justify-between">
          <VersionDisplay />
          <ThemeToggleDropdown />
        </div>
      </SidebarFooter>
      {open && !isMobile && onResizePreview && (
        <SidebarResize preview={onResizePreview} />
      )}
    </Sidebar>
  );
}
