import { useQuery } from "@tanstack/react-query";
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
import SettingsSidebar from "@/components/SettingsSidebar";
import { isForbiddenError } from "@/components/settings/settings-access";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { getWorkflows } from "@/fetchers/workflow";
import useWorkspaceFeatures from "@/hooks/queries/feature-flag/use-workspace-features";
import { useServiceCalendars } from "@/hooks/queries/service-calendar/use-service-calendars";
import useWorkspaceRoles from "@/hooks/queries/workspace/use-workspace-roles";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { getInitials } from "@/lib/get-initials";
import { routes } from "@/lib/routes";

export function WorkspaceSettingsFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const {
    workspace,
    role,
    canManageWorkspaceSettings,
    canManageRequestTypes,
    canManageWebhooks,
    canManageOrganisations,
    canInviteUsers,
    canManageRates,
    canLogTime,
  } = useWorkspacePermission();
  const location = useLocation();
  const canSettings = canManageWorkspaceSettings();
  const canRequestTypes = canManageRequestTypes();
  const canWebhooks = canManageWebhooks();
  const canInvite = canInviteUsers();
  const canOrganisations = canManageOrganisations();
  const canRates = canManageRates();
  // P4R2-M1: SLA policies and service calendars are `feature.sla` settings; off (or still
  // loading) they are not offered, like every other flagged area.
  const workspaceFeatures = useWorkspaceFeatures(workspace?.id);
  const slaOn = workspaceFeatures.isOn("feature.sla");
  // These are read surfaces. Reuse their existing read queries to distinguish permission from
  // management, including custom roles; a transient failure is not a permission denial.
  const rolesRead = useWorkspaceRoles(workspace?.id);
  const workflowRead = useQuery({
    queryKey: ["workflows", workspace?.id],
    queryFn: () => getWorkflows(workspace?.id ?? ""),
    enabled: Boolean(workspace?.id),
    retry: false,
  });
  const calendarRead = useServiceCalendars(
    workspace?.id ?? "",
    undefined,
    slaOn,
  );
  const mayRead = (query: {
    isSuccess: boolean;
    isError: boolean;
    error: unknown;
  }) => {
    const status = (query.error as { status?: unknown } | null)?.status;
    return (
      query.isSuccess ||
      (query.isError && !isForbiddenError(query.error) && status !== 404)
    );
  };
  const canReadWorkspace = mayRead(rolesRead);
  const canReadWorkflows = mayRead(workflowRead);
  const canReadCalendars = slaOn && mayRead(calendarRead);
  const allMenuItems = [
    {
      title: t("settings:workspaceGeneral.title"),
      url: "/dashboard/settings/workspace/general",
      icon: Settings,
      visible: canReadWorkspace,
    },
    {
      title: t("settings:workspaceFeatures.title"),
      url: routes.workspaceFeatures.path,
      icon: SlidersHorizontal,
      visible: canSettings,
    },
    {
      title: t("settings:terminology.title", { defaultValue: "Terminology" }),
      url: routes.workspaceTerminology.path,
      icon: Languages,
      visible: canSettings,
    },
    {
      title: t("settings:workspaceRoles.title", { defaultValue: "Roles" }),
      url: "/dashboard/settings/workspace/roles",
      icon: Shield,
      visible: canReadWorkspace,
    },
    {
      title: t("settings:workspaceLabels.title", { defaultValue: "Labels" }),
      url: "/dashboard/settings/workspace/labels",
      icon: Tag,
      visible: canReadWorkspace,
    },
    {
      title: t("settings:cannedResponses.title"),
      url: "/dashboard/settings/workspace/canned-responses",
      icon: MessageSquareText,
      visible: canSettings,
    },
    {
      title: t("settings:workItemTemplates.title"),
      url: "/dashboard/settings/workspace/work-item-templates",
      icon: LayoutTemplate,
      visible: canSettings,
    },
    {
      title: t("serviceCalendars:list.title"),
      url: "/dashboard/settings/workspace/calendars",
      icon: CalendarDays,
      visible: canReadCalendars,
    },
    {
      title: t("slaPolicies:list.title"),
      url: "/dashboard/settings/workspace/sla-policies",
      icon: Timer,
      visible: canReadCalendars,
    },
    {
      title: t("requestTypes:title"),
      url: "/dashboard/settings/workspace/request-types",
      icon: Inbox,
      visible: canRequestTypes,
    },
    {
      title: t("settings:workspaceStateTemplates.navTitle"),
      url: routes.workspaceStates.path,
      icon: Columns3,
      visible: canSettings,
    },
    {
      title: t("settings:workflows.title"),
      url: "/dashboard/settings/workspace/workflows",
      icon: Workflow,
      visible: canReadWorkflows,
    },
    {
      // Role changes, removal and invites are gated inside the readable members list.
      title: t("navigation:sidebar.members"),
      url: routes.workspaceMembers.path,
      icon: UserCog,
      visible: canReadWorkspace,
    },
    {
      title: t("teams:list.title"),
      url: "/dashboard/settings/workspace/teams",
      icon: Users,
      visible: canReadWorkspace,
    },
    {
      title: t("timeTracking:activities.title"),
      url: "/dashboard/settings/workspace/time-activities",
      icon: Clock,
      visible: canLogTime(),
    },
    {
      title: t("timeTracking:rates.title"),
      url: "/dashboard/settings/workspace/rates",
      icon: PiggyBank,
      visible: canRates,
    },
    {
      title: t("customFields:list.title"),
      url: "/dashboard/settings/workspace/custom-fields",
      icon: SlidersHorizontal,
      visible: canReadWorkspace,
    },
    {
      title: t("customerInvitations:title"),
      url: "/dashboard/settings/workspace/customer-invitations",
      icon: UserPlus,
      visible: canInvite,
    },
    {
      title: t("customerOrganisations:title"),
      url: routes.customerOrganisations.path,
      icon: Building2,
      visible: canOrganisations,
    },
    {
      title: t("automations:workspace.title"),
      url: "/dashboard/settings/workspace/automations",
      icon: Zap,
      visible: canSettings,
    },
    {
      title: t("webhooks:list.title"),
      url: "/dashboard/settings/workspace/webhooks",
      icon: Webhook,
      visible: canWebhooks,
    },
  ];
  const menuItems = allMenuItems.filter((item) => item.visible);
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
            <SidebarGroup className="gap-1 p-1">
              <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                {t("navigation:page.settingsWorkspaceTab")}
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="gap-0.5">
                  {menuItems.map((item) => {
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
