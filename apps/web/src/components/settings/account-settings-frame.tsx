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
  Bell,
  ClipboardCheck,
  Code,
  Settings,
  ShieldCheck,
  User,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import SettingsSidebar, {
  useSettingsSidebarFilter,
} from "@/components/SettingsSidebar";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { cn } from "@/lib/cn";
import { getInitials } from "@/lib/get-initials";
import {
  isSettingsDestinationVisible,
  settingsRegistry,
} from "@/lib/settings-registry";

export function AccountSettingsFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const location = useLocation();
  const sidebarFilter = useSettingsSidebarFilter();
  const isActivePath = (path: string) =>
    location.pathname === path || location.pathname.startsWith(`${path}/`);
  const icons = {
    "account-information": User,
    "account-notifications": Bell,
    "account-preferences": Settings,
    "account-security": ShieldCheck,
    "account-pending-actions": ClipboardCheck,
    "account-developer": Code,
  };
  const accountEntries = settingsRegistry.filter(
    (entry) =>
      entry.scope === "account" &&
      isSettingsDestinationVisible(entry, { "account.self": true }),
  );
  const menuItems = accountEntries
    .filter((entry) => entry.id !== "account-developer")
    .map((entry) => ({
      title: t(entry.titleKey),
      url: entry.path,
      icon: icons[entry.id as keyof typeof icons],
    }))
    .filter(
      (item) =>
        !sidebarFilter ||
        item.title.toLocaleLowerCase().includes(sidebarFilter),
    );
  const developerEntry = accountEntries.find(
    (entry) => entry.id === "account-developer",
  );

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1248px] gap-6 lg:gap-8">
      <SettingsSidebar>
        <div className="p-2">
          <div className="mb-1 flex items-center gap-3 rounded-md px-2 py-2">
            <Avatar className="h-9 w-9">
              <AvatarImage src={user?.image ?? ""} alt={user?.name || ""} />
              <AvatarFallback className="text-xs font-medium border border-border/30">
                {getInitials(user?.name)}
              </AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-col md:min-w-fit">
              <p className="truncate text-sm md:overflow-visible md:text-clip md:whitespace-normal">
                {user?.name}
              </p>
              <p className="truncate text-xs text-sidebar-foreground md:overflow-visible md:text-clip md:whitespace-normal">
                {user?.email}
              </p>
            </div>
          </div>

          <nav aria-label={t("settings:account")}>
            {menuItems.length > 0 ? (
              <SidebarGroup className="gap-1 p-1">
                <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                  {t("settings:account")}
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
            ) : null}

            {developerEntry &&
            (!sidebarFilter ||
              t(developerEntry.titleKey)
                .toLocaleLowerCase()
                .includes(sidebarFilter)) ? (
              <SidebarGroup className="gap-1 p-1">
                <SidebarGroupLabel className="h-7 px-2 text-xs uppercase tracking-wide text-sidebar-foreground">
                  {t("settings:developer")}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu className="gap-0.5">
                    <SidebarMenuItem>
                      {(() => {
                        const active = isActivePath(developerEntry?.path ?? "");
                        return (
                          <Button
                            render={
                              <Link
                                to={
                                  developerEntry?.path ??
                                  "/dashboard/settings/account/developer"
                                }
                              />
                            }
                            variant="ghost"
                            size="sm"
                            aria-current={active ? "page" : undefined}
                            className={cn(
                              "h-9 w-full justify-start gap-2.5 rounded-lg px-2.5 text-sm font-normal text-sidebar-foreground",
                              active &&
                                "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                            )}
                          >
                            <Code className="h-4 w-4" aria-hidden="true" />
                            <span>
                              {t(
                                developerEntry?.titleKey ?? "settings:apiKeys",
                              )}
                            </span>
                          </Button>
                        );
                      })()}
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ) : null}
          </nav>
        </div>
      </SettingsSidebar>

      {/* Keyboard-reachable scroll region (axe scrollable-region-focusable). */}
      <section
        id={SETTINGS_CONTENT_ID}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
        tabIndex={0}
        aria-label={t("settings:account")}
        data-scroll-owner="page"
        className="flex-1 min-w-0 overflow-y-auto px-1 pb-6 sm:px-2 lg:px-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
      >
        <ScrollOwnerProvider>{children}</ScrollOwnerProvider>
      </section>
    </div>
  );
}
