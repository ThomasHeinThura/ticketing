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
  Building2,
  CalendarDays,
  Clock,
  Columns3,
  Inbox,
  Languages,
  LayoutTemplate,
  MessageSquareText,
  PiggyBank,
  Settings,
  Shield,
  SlidersHorizontal,
  Tag,
  Timer,
  UserCog,
  UserPlus,
  Users,
  Webhook,
  Workflow,
  Zap,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import SettingsSidebar, {
  useSettingsSidebarFilter,
} from "@/components/SettingsSidebar";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { useWorkspaceSettingsAccess } from "@/hooks/use-workspace-settings-access";
import { cn } from "@/lib/cn";
import { getInitials } from "@/lib/get-initials";
import { routes } from "@/lib/routes";
import {
  isSettingsDestinationVisible,
  settingsRegistry,
} from "@/lib/settings-registry";

export function WorkspaceSettingsFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { workspace, role } = useWorkspacePermission();
  const location = useLocation();
  const sidebarFilter = useSettingsSidebarFilter();
  const access = useWorkspaceSettingsAccess(workspace?.id, { enabled: true });
  const allMenuItems = [
    {
      title: t("settings:workspaceGeneral.title"),
      url: "/dashboard/settings/workspace/general",
      icon: Settings,
      visible: access["workspace.read"],
    },
    {
      title: t("settings:workspaceFeatures.title"),
      url: routes.workspaceFeatures.path,
      icon: SlidersHorizontal,
      visible: access["workspace.settings"],
    },
    {
      title: t("settings:terminology.title", { defaultValue: "Terminology" }),
      url: routes.workspaceTerminology.path,
      icon: Languages,
      visible: access["workspace.settings"],
    },
    {
      title: t("settings:workspaceRoles.title", { defaultValue: "Roles" }),
      url: "/dashboard/settings/workspace/roles",
      icon: Shield,
      visible: access["workspace.read"],
    },
    {
      title: t("settings:workspaceLabels.title", { defaultValue: "Labels" }),
      url: "/dashboard/settings/workspace/labels",
      icon: Tag,
      visible: access["workspace.read"],
    },
    {
      title: t("settings:cannedResponses.title"),
      url: "/dashboard/settings/workspace/canned-responses",
      icon: MessageSquareText,
      visible: access["workspace.settings"],
    },
    {
      title: t("settings:workItemTemplates.title"),
      url: "/dashboard/settings/workspace/work-item-templates",
      icon: LayoutTemplate,
      visible: access["workspace.settings"],
    },
    {
      title: t("serviceCalendars:list.title"),
      url: "/dashboard/settings/workspace/calendars",
      icon: CalendarDays,
      visible: access["workspace.calendars"],
    },
    {
      title: t("slaPolicies:list.title"),
      url: "/dashboard/settings/workspace/sla-policies",
      icon: Timer,
      visible: access["feature.sla"],
    },
    {
      title: t("requestTypes:title"),
      url: "/dashboard/settings/workspace/request-types",
      icon: Inbox,
      visible: access["request-types.manage"],
    },
    {
      title: t("settings:workspaceStateTemplates.navTitle"),
      url: routes.workspaceStates.path,
      icon: Columns3,
      visible: access["workspace.settings"],
    },
    {
      title: t("settings:workflows.title"),
      url: "/dashboard/settings/workspace/workflows",
      icon: Workflow,
      visible: access["workspace.workflows"],
    },
    {
      // Role changes, removal and invites are gated inside the readable members list.
      title: t("navigation:sidebar.members"),
      url: routes.workspaceMembers.path,
      icon: UserCog,
      visible: access["workspace.read"],
    },
    {
      title: t("teams:list.title"),
      url: "/dashboard/settings/workspace/teams",
      icon: Users,
      visible: access["workspace.read"],
    },
    {
      title: t("timeTracking:activities.title"),
      url: "/dashboard/settings/workspace/time-activities",
      icon: Clock,
      visible: access["time.log"],
    },
    {
      title: t("timeTracking:rates.title"),
      url: "/dashboard/settings/workspace/rates",
      icon: PiggyBank,
      visible: access["time.rates"],
    },
    {
      title: t("customFields:list.title"),
      url: "/dashboard/settings/workspace/custom-fields",
      icon: SlidersHorizontal,
      visible: access["workspace.read"],
    },
    {
      title: t("customerInvitations:title"),
      url: "/dashboard/settings/workspace/customer-invitations",
      icon: UserPlus,
      visible: access["workspace.invite"],
    },
    {
      title: t("customerOrganisations:title"),
      url: routes.customerOrganisations.path,
      icon: Building2,
      visible: access["workspace.organisations"],
    },
    {
      title: t("automations:workspace.title"),
      url: "/dashboard/settings/workspace/automations",
      icon: Zap,
      visible: access["workspace.settings"],
    },
    {
      title: t("webhooks:list.title"),
      url: "/dashboard/settings/workspace/webhooks",
      icon: Webhook,
      visible: access["workspace.webhooks"],
    },
  ];
  const menuItems = settingsRegistry
    .filter((entry) => entry.scope === "workspace")
    .flatMap((entry) => {
      const item = allMenuItems.find(
        (candidate) => candidate.url === entry.path,
      );
      return item &&
        isSettingsDestinationVisible(entry, {
          [entry.requires]: item?.visible,
        })
        ? [
            {
              ...item,
              title: t(entry.titleKey),
              url: entry.path,
              group: entry.group,
            },
          ]
        : [];
    });
  const groups = [
    ...new Set(
      settingsRegistry
        .filter((entry) => entry.scope === "workspace")
        .map((entry) => entry.group),
    ),
  ].map((title) => ({
    title,
    items: menuItems.filter(
      (item) =>
        item.group === title &&
        (!sidebarFilter ||
          item.title.toLocaleLowerCase().includes(sidebarFilter)),
    ),
  }));
  const visibleGroups = groups.filter((group) => group.items.length > 0);
  const displayGroups =
    visibleGroups.length > 0
      ? visibleGroups.map((group) => ({
          key: group.title,
          label: t(`settings:sidebarGroups.${group.title}`),
          items: group.items,
        }))
      : [
          {
            key: "workspace",
            label: t("navigation:page.settingsWorkspaceTab"),
            items: [],
          },
        ];
  const isActivePath = (path: string) =>
    location.pathname === path || location.pathname.startsWith(`${path}/`);
  const workspaceInitials = getInitials(workspace?.name, "WS");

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

          <nav aria-label={t("navigation:page.settingsWorkspaceTab")}>
            {displayGroups.map((group) => (
              <SidebarGroup key={group.key} className="gap-1 p-1">
                <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                  {group.label}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu className="gap-0.5">
                    {group.items.map((item) => {
                      const active = isActivePath(item.url);
                      return (
                        <SidebarMenuItem key={item.title}>
                          <Button
                            render={<Link to={item.url} />}
                            variant="ghost"
                            size="sm"
                            aria-current={active ? "page" : undefined}
                            className={cn(
                              "h-9 w-full justify-start gap-2.5 rounded-lg px-2.5 text-sm font-normal text-sidebar-foreground",
                              active &&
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
            ))}
          </nav>
        </div>
      </SettingsSidebar>

      {/* Keyboard-reachable scroll region (axe scrollable-region-focusable). */}
      <section
        id={SETTINGS_CONTENT_ID}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        aria-label={t("navigation:page.settingsWorkspaceTab")}
        data-scroll-owner="page"
        className="flex-1 min-w-0 overflow-y-auto px-1 pb-6 sm:px-2 lg:px-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      >
        <ScrollOwnerProvider>{children}</ScrollOwnerProvider>
      </section>
    </div>
  );
}
