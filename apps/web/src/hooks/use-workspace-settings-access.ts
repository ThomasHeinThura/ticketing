import { useQuery } from "@tanstack/react-query";
import { isForbiddenError } from "@/components/settings/settings-access";
import { getWorkflows } from "@/fetchers/workflow";
import useWorkspaceFeatures from "@/hooks/queries/feature-flag/use-workspace-features";
import { useServiceCalendars } from "@/hooks/queries/service-calendar/use-service-calendars";
import useWorkspaceRoles from "@/hooks/queries/workspace/use-workspace-roles";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";

export function useWorkspaceSettingsAccess(
  workspaceId: string | undefined,
  options?: { enabled?: boolean },
) {
  const enabled = options?.enabled ?? true;
  const permissions = useWorkspacePermission(workspaceId, undefined, {
    enabled,
  });
  const workspaceFeatures = useWorkspaceFeatures(workspaceId, enabled);
  const slaOn = workspaceFeatures.isOn("feature.sla");
  const rolesRead = useWorkspaceRoles(workspaceId, enabled);
  const workflowRead = useQuery({
    queryKey: ["workflows", workspaceId],
    queryFn: () => getWorkflows(workspaceId ?? ""),
    enabled: enabled && Boolean(workspaceId),
    retry: false,
  });
  const calendarRead = useServiceCalendars(
    workspaceId ?? "",
    undefined,
    enabled,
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
  const permissionsReady =
    enabled && Boolean(workspaceId) && !permissions.isCheckingPermissions;

  return {
    "workspace.read": enabled && Boolean(workspaceId) && mayRead(rolesRead),
    "workspace.workflows":
      enabled && Boolean(workspaceId) && mayRead(workflowRead),
    "workspace.calendars":
      enabled && Boolean(workspaceId) && mayRead(calendarRead),
    "feature.sla":
      enabled && Boolean(workspaceId) && slaOn && mayRead(calendarRead),
    "workspace.settings":
      permissionsReady && permissions.canManageWorkspaceSettings(),
    "workspace.invite": permissionsReady && permissions.canInviteUsers(),
    "workspace.organisations":
      permissionsReady && permissions.canManageOrganisations(),
    "request-types.manage":
      permissionsReady && permissions.canManageRequestTypes(),
    "workspace.webhooks": permissionsReady && permissions.canManageWebhooks(),
    "time.log": permissionsReady && permissions.canLogTime(),
    "time.rates": permissionsReady && permissions.canManageRates(),
  };
}
