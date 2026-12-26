import { useQuery } from "@tanstack/react-query";
import { client } from "@taskdesk/libs";
import { useMemo, useRef } from "react";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useGetActiveWorkspaceUser } from "@/hooks/queries/workspace-users/use-active-workspace-user";

export type PermissionLevel = "owner" | "admin" | "member";

// S3 (issue #6, retrofit plan §3, matrix row 15): native replacement for the
// 16-way authClient.organization.hasPermission() fan-out, replaced by one
// call to GET /api/capabilities (apps/api/src/capabilities/index.ts), which
// computes the exact same 16 keys server-side over hasWorkspacePermission --
// see apps/api/src/capabilities/capability-checks.ts, a deliberate
// server-side duplicate of the map this file used to carry.
type CapabilityMap = Record<keyof typeof EMPTY_CAPABILITIES, boolean> & {
  createPublicComments?: boolean;
  createInternalComments?: boolean;
  // Strict work_item:transition / work_item:rank, exactly as /api/capabilities returns
  // them. Optional so an older server fails closed; never inferred from `updateTasks`,
  // which is a different, broader capability.
  transitionTasks?: boolean;
  rankTasks?: boolean;
  exportTasks?: boolean;
  setPriorityTasks?: boolean;
  // Strict project:create (owner/admin/manager) -- the server rule for listing customer
  // organisations and binding a project to one. Since A-06 the server also reports
  // `createProjects` from this same strict check, so the create entry point follows what the
  // route accepts. The label flags still follow the legacy statement the label routes enforce.
  bindProjectOrganisation?: boolean;
  // Strict project:manage_settings (owner/admin/manager) -- gates project-level settings such
  // as CA-2's default comment visibility. Never inferred from `manageProjects`/`updateProjects`,
  // which follow the broader legacy statement (#708).
  manageProjectSettings?: boolean;
  // Strict project:archive (owner/admin/manager) -- what archive, unarchive and restore
  // enforce (A8-2). Never inferred from `updateProjects`: a lead holds project:update only.
  archiveProjects?: boolean;
  // Strict per-area settings capabilities (workspace:manage_roles, webhook:manage,
  // custom_field:manage), exactly what each settings API enforces. Optional so an older server
  // fails closed; never inferred from `manageWorkspaceSettings`.
  manageRequestTypes?: boolean;
  manageRoles?: boolean;
  manageWebhooks?: boolean;
  manageOrganisations?: boolean;
  manageApiKeys?: boolean;
  manageCustomFields?: boolean;
  manageLabels?: boolean;
  // Strict time_entry:manage_rates, workflow:manage and budget:read: what the Rates, Workflows
  // (CAB template) and project Budget APIs enforce. Optional so an older server fails closed.
  manageRates?: boolean;
  manageWorkflows?: boolean;
  readBudgets?: boolean;
  // Strict time_entry:create: gates the Timesheet entry and the work item Time section.
  logTime?: boolean;
  createAttachments?: boolean;
  triageIntake?: boolean;
  // Strict saved_view:create, exactly what `POST /api/views` enforces (the built-in Viewer role
  // lacks it). Optional so an older server fails closed.
  createSavedViews?: boolean;
  // Strict sla_policy:manage, what the SLA policy APIs enforce. Optional so an older server
  // fails closed; never inferred from `manageServiceCalendars`.
  manageSlaPolicies?: boolean;
};

// Mirrors apps/api/src/capabilities/response.ts's capabilitiesResponseSchema
// key-for-key. Used only as the "no data yet" fallback -- the real values
// always come from the server.
const EMPTY_CAPABILITIES = {
  manageProjects: false,
  createProjects: false,
  updateProjects: false,
  deleteProjects: false,
  updateTasks: false,
  createTasks: false,
  deleteTasks: false,
  assignTasks: false,
  createLabels: false,
  updateLabels: false,
  deleteLabels: false,
  manageWorkspace: false,
  deleteWorkspace: false,
  inviteUsers: false,
  manageTeam: false,
  removeMembers: false,
  manageServiceCalendars: false,
  // saved_view:share and workspace:manage_settings, exactly as /api/capabilities returns them:
  // they decide which audiences a saved view may be given (`SV-15`, `SV-18`). The server still
  // enforces every create and update; these only decide which choices are offered.
  shareSavedViews: false,
  manageWorkspaceSettings: false,
} as const satisfies Record<string, boolean>;

export function useWorkspacePermission(
  targetWorkspaceId?: string,
  targetProjectId?: string,
  /**
   * `refreshOnMount` trusts the capabilities only after a fresh read since the screen mounted.
   * `enabled: false` asks the server nothing and grants nothing (every `can*` is false and
   * `isCheckingPermissions` is false), for a caller that only sometimes has something to check.
   */
  options?: { refreshOnMount?: boolean; enabled?: boolean },
) {
  const enabled = options?.enabled ?? true;
  const { data: activeWorkspace } = useActiveWorkspace();
  const { data: activeMember, isLoading: isActiveMemberLoading } =
    useGetActiveWorkspaceUser({ enabled });
  const isTargetScoped = targetWorkspaceId !== undefined;
  const workspaceId = targetWorkspaceId ?? activeWorkspace?.id;
  const activeRole = activeMember?.role as string | undefined;
  const role = isTargetScoped ? undefined : activeRole;

  // A workspace-wide target read (no project) for the active workspace is the same GET as the
  // active-workspace read, so it shares that cache entry instead of asking twice on one screen.
  // While the caller's membership is still being read it waits, so the two never race into
  // separate requests. Any other target, or a project-scoped read, keeps its own entry.
  const targetsActiveWorkspace =
    isTargetScoped &&
    !targetProjectId &&
    targetWorkspaceId === activeWorkspace?.id;
  const sharesActiveRead =
    targetsActiveWorkspace &&
    !isActiveMemberLoading &&
    activeRole !== undefined;
  const awaitsActiveRead = targetsActiveWorkspace && isActiveMemberLoading;

  // One query per (workspaceId, role) that replaces all 16 round trips with
  // a single GET /api/capabilities call. Refetches when either changes,
  // e.g. when the admin edits the role's permissions in the Roles UI and we
  // invalidate this key -- see use-update-workspace-user-role.ts and
  // use-transfer-workspace-ownership.ts, which both already invalidate
  // ["workspace-capabilities", workspaceId] on role changes, and keep doing
  // so unmodified: this key's first two elements are unchanged, so those
  // existing invalidations still match this query.
  const queryKey = sharesActiveRead
    ? ["workspace-capabilities", workspaceId, activeRole]
    : isTargetScoped
      ? [
          "workspace-capabilities",
          workspaceId,
          "work-item-target",
          ...(targetProjectId ? [targetProjectId] : []),
        ]
      : ["workspace-capabilities", workspaceId, role];
  const {
    data: capabilities,
    isLoading,
    isFetching,
    isPaused,
    isError,
    fetchStatus,
    isFetchedAfterMount,
  } = useQuery({
    queryKey,
    enabled:
      enabled &&
      Boolean(workspaceId && (isTargetScoped ? !awaitsActiveRead : role)),
    staleTime: options?.refreshOnMount ? 0 : 5 * 60 * 1000,
    ...(options?.refreshOnMount ? { refetchOnMount: "always" as const } : {}),
    queryFn: async (): Promise<CapabilityMap> => {
      const response = await client.capabilities.$get({
        query: {
          workspaceId: workspaceId as string,
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
        },
      });

      if (!response.ok) {
        throw new Error("Failed to get capabilities");
      }

      return response.json();
    },
  });

  // `refreshOnMount` screens trust the capabilities only after a fresh read of this exact query
  // has settled since they mounted. Once it has, later refetches (reconnect, invalidation, a
  // failed retry) keep the last answer instead of sending the screen back to "checking", which
  // would unmount an open editor and drop its unsaved draft. A changed query (another workspace
  // or role) needs its own fresh read.
  const freshQuery = useRef<string | undefined>(undefined);
  const queryId = JSON.stringify(queryKey);
  if (
    options?.refreshOnMount &&
    capabilities &&
    isFetchedAfterMount &&
    !isFetching &&
    !isError
  )
    freshQuery.current = queryId;
  const isPermissionRefreshPending =
    Boolean(options?.refreshOnMount) && freshQuery.current !== queryId;

  const can: CapabilityMap = capabilities ?? EMPTY_CAPABILITIES;

  const helpers = useMemo(() => {
    return {
      canManageProjects: () => can.manageProjects,
      canCreateProjects: () => can.createProjects,
      canUpdateProjects: () => can.updateProjects,
      canDeleteProjects: () => can.deleteProjects,
      canUpdateTasks: () => can.updateTasks,
      canCreateTasks: () => can.createTasks,
      canCreateAttachments: () => can.createAttachments === true,
      canDeleteTasks: () => can.deleteTasks,
      canAssignTasks: () => can.assignTasks,
      canManageLabels: () => can.manageLabels === true,
      canCreateLabels: () => can.createLabels,
      canUpdateLabels: () => can.updateLabels,
      canDeleteLabels: () => can.deleteLabels,
      canManageWorkspace: () => can.manageWorkspace,
      canDeleteWorkspace: () => can.deleteWorkspace,
      canInviteUsers: () => can.inviteUsers,
      canManageTeam: () => can.manageTeam,
      canRemoveMembers: () => can.removeMembers,
      canManageServiceCalendars: () => can.manageServiceCalendars,
      canManageSlaPolicies: () => can.manageSlaPolicies === true,
      canCreateSavedViews: () => can.createSavedViews === true,
      canShareSavedViews: () => can.shareSavedViews,
      canTriageIntake: () => can.triageIntake === true,
      canManageWorkspaceSettings: () => can.manageWorkspaceSettings,
      canCreatePublicComments: () => can.createPublicComments === true,
      canCreateInternalComments: () => can.createInternalComments === true,
      canTransitionTasks: () => can.transitionTasks === true,
      canRankTasks: () => can.rankTasks === true,
      canExportTasks: () => can.exportTasks === true,
      canSetPriorityTasks: () => can.setPriorityTasks === true,
      canManageProjectSettings: () => can.manageProjectSettings === true,
      canArchiveProjects: () => can.archiveProjects === true,
      canManageRequestTypes: () => can.manageRequestTypes === true,
      canManageRoles: () => can.manageRoles === true,
      canManageWebhooks: () => can.manageWebhooks === true,
      canManageOrganisations: () => can.manageOrganisations === true,
      canManageApiKeys: () => can.manageApiKeys === true,
      canManageCustomFields: () => can.manageCustomFields === true,
      canManageRates: () => can.manageRates === true,
      canManageWorkflows: () => can.manageWorkflows === true,
      canReadBudgets: () => can.readBudgets === true,
      canLogTime: () => can.logTime === true,
      canBindProjectOrganisation: () => can.bindProjectOrganisation === true,
    };
  }, [can]);

  return {
    ...helpers,
    workspace: isTargetScoped ? undefined : activeWorkspace,
    member: isTargetScoped ? undefined : activeMember,
    isActiveMemberLoading: !isTargetScoped && isActiveMemberLoading,
    role,
    isOwner: !isTargetScoped && role === "owner",
    isAdmin: !isTargetScoped && (role === "owner" || role === "admin"),
    // True while the first capability fetch is in flight. Useful for hiding
    // action UI during the initial render instead of flashing it on then
    // off when the server check resolves.
    isCheckingPermissions:
      enabled &&
      Boolean(workspaceId && (isTargetScoped || role)) &&
      (awaitsActiveRead || isLoading || !capabilities),
    isRefetchingPermissions: isFetching,
    isPermissionCheckPaused: isPaused,
    isPermissionError: isError,
    permissionFetchStatus: fetchStatus,
    isPermissionRefreshPending,
  };
}
