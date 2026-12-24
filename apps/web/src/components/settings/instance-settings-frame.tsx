import { Link, useLocation } from "@tanstack/react-router";
import {
  Button,
  ScrollOwnerProvider,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuItem,
} from "@taskdesk/ui";
import {
  Activity,
  Bell,
  Bot,
  FileClock,
  FileInput,
  Gauge,
  HardDrive,
  KeyRound,
  Plug,
  Settings,
  Shield,
  ToggleRight,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import SettingsSidebar, {
  useSettingsSidebarFilter,
} from "@/components/SettingsSidebar";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { cn } from "@/lib/cn";
import { routes } from "@/lib/routes";
import {
  isSettingsDestinationVisible,
  settingsRegistry,
} from "@/lib/settings-registry";
export function InstanceSettingsFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const sidebarFilter = useSettingsSidebarFilter();
  const configuredItems = [
    {
      title: t("godModeHealth:title"),
      path: routes.godModeHealth.path,
      icon: Activity,
      // The landing page: its path is the prefix of every other God Mode page.
      exact: true,
    },
    {
      title: t("navigation:sidebar.observability"),
      path: routes.godModeObservability.path,
      icon: Gauge,
    },
    {
      title: t("godModeSettings:title"),
      path: routes.godModeGeneral.path,
      icon: Settings,
    },
    {
      title: t("navigation:workspaceSwitcher.instanceUsers"),
      path: routes.godModeUsers.path,
      icon: Users,
    },
    {
      title: t("identityConnections:list.title"),
      path: routes.identityConnections.path,
      icon: Shield,
    },
    {
      title: t("godModeOrganisations:title"),
      path: routes.godModeOrganisations.path,
      icon: Users,
    },
    {
      title: t("notificationProvider:title"),
      path: routes.notificationProvider.path,
      icon: Bell,
    },
    {
      title: t("godModeWebhooks:title"),
      path: routes.godModeWebhooks.path,
      icon: Shield,
    },
    {
      title: t("godModeJobs:title"),
      path: routes.godModeJobs.path,
      icon: FileClock,
    },
    {
      title: t("godModePlugins:title"),
      path: routes.godModePlugins.path,
      icon: Plug,
    },
    {
      title: t("godModeStorage:title"),
      path: routes.godModeStorage.path,
      icon: HardDrive,
    },
    {
      title: t("godModeMcpUsage:title"),
      path: routes.godModeMcpUsage.path,
      icon: Bot,
    },
    {
      title: t("godModeImports:title"),
      path: routes.godModeImports.path,
      icon: FileInput,
    },
    {
      title: t("godModeDeliveries:title"),
      path: routes.godModeDeliveries.path,
      icon: Bell,
    },
    {
      title: t("featureFlags:page.godModeTitle"),
      path: routes.godModeFeatures.path,
      icon: ToggleRight,
    },
    {
      title: t("settings:instanceApiKeys.title"),
      path: routes.godModeApiKeys.path,
      icon: KeyRound,
    },
    {
      title: t("common:navigation.auditLog", { defaultValue: "Audit log" }),
      path: routes.godModeAudit.path,
      icon: FileClock,
    },
  ];
  const registryItems = settingsRegistry
    .filter((entry) => entry.scope === "instance")
    .flatMap((entry) => {
      const item = configuredItems.find(
        (candidate) => candidate.path === entry.path,
      );
      return isSettingsDestinationVisible(entry, {
        [entry.requires]: Boolean(item),
      }) && item
        ? [{ ...item, title: t(entry.titleKey), group: entry.group }]
        : [];
    });
  const groups = [
    ...new Set(
      settingsRegistry
        .filter((entry) => entry.scope === "instance")
        .map((entry) => entry.group),
    ),
  ].map((title) => ({
    title,
    items: registryItems.filter(
      (item) =>
        item.group === title &&
        (!sidebarFilter ||
          item.title.toLocaleLowerCase().includes(sidebarFilter)),
    ),
  }));
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1440px] gap-6 lg:gap-8">
      <SettingsSidebar>
        <nav aria-label={t("navigation:sidebar.godMode")}>
          {groups
            .filter((group) => group.items.length > 0)
            .map((group) => (
              <SidebarGroup key={group.title} className="gap-1 p-1">
                <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                  {t(`settings:sidebarGroups.${group.title}`)}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu className="gap-0.5">
                    {group.items.map((item) => {
                      const active =
                        pathname === item.path ||
                        pathname === `${item.path}/` ||
                        (!("exact" in item) &&
                          pathname.startsWith(`${item.path}/`));
                      return (
                        <SidebarMenuItem key={item.path}>
                          <Button
                            render={<Link to={item.path} />}
                            variant="ghost"
                            size="sm"
                            aria-current={active ? "page" : undefined}
                            className={cn(
                              "h-auto min-h-9 w-full justify-start gap-2.5 whitespace-normal rounded-lg px-2.5 py-2 text-start text-sm font-normal text-sidebar-foreground",
                              active &&
                                "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                            )}
                          >
                            <item.icon aria-hidden="true" className="h-4 w-4" />
                            <span>{item.title}</span>
                          </Button>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ))}
        </nav>
      </SettingsSidebar>
      {/* Keyboard-reachable scroll region (axe scrollable-region-focusable). */}
      <section
        id={SETTINGS_CONTENT_ID}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        aria-label={t("navigation:sidebar.godMode")}
        data-scroll-owner="page"
        className="min-h-0 min-w-0 flex-1 overflow-y-auto px-1 pb-6 sm:px-2 lg:px-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      >
        <ScrollOwnerProvider>{children}</ScrollOwnerProvider>
      </section>
    </div>
  );
}
