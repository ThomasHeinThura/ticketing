import { useNavigate } from "@tanstack/react-router";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@taskdesk/ui";
import { Check, ChevronDown, Mail, Plus, Settings, Shield } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import NotificationDropdown from "@/components/notification/notification-dropdown";
import { UserAvatar } from "@/components/user-avatar";
import { shortcuts } from "@/constants/shortcuts";
import activateWorkspace from "@/fetchers/workspace/activate-workspace";
import { usePendingInvitations } from "@/hooks/queries/invitation/use-pending-invitations";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import useGetWorkspaces from "@/hooks/queries/workspace/use-get-workspaces";
import useCanCreateWorkspace from "@/hooks/use-can-create-workspace";
import {
  getModifierKeyText,
  useRegisterShortcuts,
} from "@/hooks/use-keyboard-shortcuts";
import { useUserWebSocket } from "@/hooks/use-user-websocket";
import { authClient } from "@/lib/auth-client";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";
import type { Workspace } from "@/types/workspace";

// Workspace creation is an explicit action; its form and mutation hooks need not load
// while the sidebar and command palette are warming on a cold page.
const CreateWorkspaceModalGate = React.lazy(
  () => import("./shared/modals/create-workspace-modal-gate"),
);

export function WorkspaceSwitcher() {
  const { t } = useTranslation();
  const { data: workspace } = useActiveWorkspace();

  // User-scoped WebSocket for real-time events (e.g. NOTIFICATION_CREATED)
  useUserWebSocket();
  const { data: workspaces } = useGetWorkspaces();
  const { data: session } = authClient.useSession();
  const isAdmin = session?.user?.role === "admin";
  // Only an instance administrator creates a workspace (owner decision D-A, 12 Nov 2026).
  const canCreateWorkspace = useCanCreateWorkspace();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = React.useState(false);
  const [isCreateWorkspaceModalOpen, setIsCreateWorkspaceModalOpen] =
    React.useState(false);
  const [isSwitching, setIsSwitching] = React.useState(false);
  const { data: invitations = [] } = usePendingInvitations();
  const pendingInvitations = invitations.length;

  // Timers that update this component are cleared on unmount, so none fires after it is gone.
  const timers = React.useRef<ReturnType<typeof setTimeout>[]>([]);
  React.useEffect(
    () => () => {
      for (const timer of timers.current) clearTimeout(timer);
    },
    [],
  );

  const handleWorkspaceChange = React.useCallback(
    async (selectedWorkspace: Workspace) => {
      if (isSwitching) return;

      setIsSwitching(true);
      try {
        // S8a: native replacement for authClient.organization.setActive().
        await activateWorkspace(selectedWorkspace.id);

        timers.current.push(
          setTimeout(() => {
            navigate({ to: "/agent" });
          }, 50),
        );
      } catch (error) {
        console.error("Failed to switch workspace:", error);
        toast.error(t("navigation:workspaceSwitcher.switchFailed"));
      } finally {
        timers.current.push(setTimeout(() => setIsSwitching(false), 100));
      }
    },
    [navigate, isSwitching, t],
  );

  React.useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!workspaces || workspaces.length === 0) return;

      if (
        (event.metaKey || event.ctrlKey) &&
        event.key >= "1" &&
        event.key <= "9"
      ) {
        event.preventDefault();
        const index = Number.parseInt(event.key, 10) - 1;
        if (index < workspaces.length) {
          handleWorkspaceChange(workspaces[index]);
          setIsOpen(false);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, workspaces, handleWorkspaceChange]);

  useRegisterShortcuts({
    sequentialShortcuts: {
      [shortcuts.workspace.prefix]: {
        [shortcuts.workspace.switch]: () => {
          setIsOpen(true);
        },
        [shortcuts.workspace.create]: () => {
          if (canCreateWorkspace) {
            setIsCreateWorkspaceModalOpen(true);
          }
        },
      },
    },
  });

  if (!workspace) {
    return null;
  }

  return (
    <>
      <div className="flex items-center justify-between w-full gap-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu open={isOpen} onOpenChange={setIsOpen}>
              <DropdownMenuTrigger
                render={
                  <SidebarMenuButton
                    className="group h-8 w-full rounded-md px-2 text-sidebar-foreground data-[active=true]:bg-sidebar-accent/50"
                    size="default"
                  />
                }
              >
                <div className="flex items-center min-w-0 w-full">
                  <span
                    className={`truncate text-sm font-medium text-foreground ${isSwitching ? "opacity-50" : ""}`}
                  >
                    {workspace.name}
                  </span>
                  {pendingInvitations > 0 && (
                    <span
                      className="ml-1.5 size-1.5 shrink-0 rounded-full bg-primary"
                      role="img"
                      aria-label={t(
                        "navigation:workspaceSwitcher.pendingInvitations",
                        {
                          count: pendingInvitations,
                        },
                      )}
                    />
                  )}
                </div>
                <ChevronDown
                  className={`ml-1 size-3.5 text-foreground opacity-90 group-hover:opacity-100 data-[state=open]:opacity-100 data-[state=open]:rotate-180 transition-[rotate,opacity] duration-base ease-out ${isSwitching ? "animate-spin" : ""}`}
                  data-state={isOpen ? "open" : "closed"}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                className="w-72 max-w-[calc(100vw-2rem)] rounded-xl p-0 text-sidebar-foreground"
                align="start"
                side="bottom"
                sideOffset={4}
              >
                <DropdownMenuGroup>
                  <DropdownMenuLabel>
                    {t("navigation:workspaceSwitcher.workspaces")}
                  </DropdownMenuLabel>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />

                {workspaces?.map((ws: Workspace, index: number) => (
                  <DropdownMenuItem
                    key={ws.id}
                    onClick={() => {
                      if (!isSwitching && ws.id !== workspace.id) {
                        handleWorkspaceChange(ws);
                        setIsOpen(false);
                      }
                    }}
                    disabled={isSwitching}
                    aria-current={ws.id === workspace.id ? "true" : undefined}
                    className="min-h-10 gap-3 rounded-lg px-3 text-sm data-highlighted:bg-sidebar-accent data-highlighted:text-sidebar-accent-foreground"
                  >
                    <span className="size-4 shrink-0">
                      {ws.id === workspace.id && (
                        <Check aria-hidden="true" className="size-4" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 wrap-anywhere text-start">
                      {isSwitching && ws.id === workspace?.id
                        ? t("navigation:workspaceSwitcher.switching")
                        : ws.name}
                    </span>
                    <DropdownMenuShortcut className="shrink-0 whitespace-nowrap">
                      {getModifierKeyText()} {index > 8 ? "0" : index + 1}
                    </DropdownMenuShortcut>
                  </DropdownMenuItem>
                ))}

                <DropdownMenuSeparator />
                {/* Workspace settings is offered to every member, like the frame's General page,
                    which non-managers see read-only; each settings API still enforces access. */}
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    onClick={() => {
                      setIsOpen(false);
                      navigate({ to: routes.workspaceGeneral.path });
                    }}
                    className="min-h-10 gap-3 rounded-lg px-3 text-sm data-highlighted:bg-sidebar-accent data-highlighted:text-sidebar-accent-foreground"
                  >
                    <Settings aria-hidden="true" />
                    {t("navigation:workspaceSwitcher.workspaceSettings")}
                  </DropdownMenuItem>
                  {/* Invitations the signed-in user received to other workspaces; offered only
                      while one is pending (it left the sidebar, 27 Nov 2026). */}
                  {pendingInvitations > 0 && (
                    <DropdownMenuItem
                      onClick={() => {
                        setIsOpen(false);
                        navigate({ to: "/dashboard/invitations" });
                      }}
                      className="min-h-10 gap-3 rounded-lg px-3 text-sm data-highlighted:bg-sidebar-accent data-highlighted:text-sidebar-accent-foreground"
                    >
                      <Mail aria-hidden="true" />
                      <span className="flex-1 text-left">
                        {t("navigation:sidebar.invitations")}
                      </span>
                      <DropdownMenuShortcut className="shrink-0 whitespace-nowrap">
                        {pendingInvitations}
                      </DropdownMenuShortcut>
                    </DropdownMenuItem>
                  )}
                  {isAdmin && (
                    <DropdownMenuItem
                      onClick={() => {
                        setIsOpen(false);
                        navigate({ to: routes.godModeHealth.path });
                      }}
                      className="min-h-10 gap-3 rounded-lg px-3 text-sm data-highlighted:bg-sidebar-accent data-highlighted:text-sidebar-accent-foreground"
                    >
                      <Shield aria-hidden="true" />
                      {t("navigation:sidebar.godMode")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>

                {canCreateWorkspace && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => {
                        setIsCreateWorkspaceModalOpen(true);
                        setIsOpen(false);
                      }}
                      className="min-h-10 gap-3 rounded-lg px-3 text-sm data-highlighted:bg-sidebar-accent data-highlighted:text-sidebar-accent-foreground"
                    >
                      <Plus aria-hidden="true" />
                      <span>
                        {t("navigation:workspaceSwitcher.addWorkspace")}
                      </span>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>

        <div className="flex items-center gap-1">
          <NotificationDropdown />
          <div className="h-8 w-8 shrink-0">
            <UserAvatar />
          </div>
        </div>
      </div>

      {isCreateWorkspaceModalOpen && (
        <React.Suspense fallback={null}>
          <CreateWorkspaceModalGate
            onClose={() => setIsCreateWorkspaceModalOpen(false)}
          />
        </React.Suspense>
      )}
    </>
  );
}
