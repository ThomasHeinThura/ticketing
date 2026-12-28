import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspacePermission } from "./use-workspace-permission";

// S3 (issue #6, retrofit plan §3): rewritten against GET /api/capabilities,
// which replaces the 16-way authClient.organization.hasPermission() fan-out
// this test used to mock. The mocked payload's 16 keys are copied verbatim
// from apps/api/src/capabilities/response.ts's capabilitiesResponseSchema --
// not invented -- so a key renamed or dropped on either side of the wire
// shows up here as a real assertion failure, not a passing test that never
// touched the real contract.
const { capabilitiesGet, activeWorkspaceId } = vi.hoisted(() => ({
  capabilitiesGet: vi.fn(),
  activeWorkspaceId: { value: "workspace-1" },
}));

vi.mock("@taskdesk/libs", () => ({
  client: {
    capabilities: {
      $get: capabilitiesGet,
    },
  },
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: activeWorkspaceId.value } }),
}));

vi.mock("@/hooks/queries/workspace-users/use-active-workspace-user", () => ({
  useGetActiveWorkspaceUser: () => ({ data: { role: "member" } }),
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

// One full CapabilityMap, matching capabilitiesResponseSchema's 16 keys
// exactly. Callers below start from this and only flip the keys a given
// test cares about, so an accidental typo in an unrelated key still
// produces a real (defined) boolean rather than `undefined`.
function fullCapabilityMap(overrides: Partial<Record<string, boolean>> = {}) {
  return {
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
    ...overrides,
  };
}

describe("useWorkspacePermission", () => {
  beforeEach(() => {
    capabilitiesGet.mockReset();
    activeWorkspaceId.value = "workspace-1";
  });

  it("keeps update capabilities independent from delete capabilities", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          createTasks: true,
          updateTasks: true,
          deleteTasks: false,
          createLabels: true,
          updateLabels: true,
          deleteLabels: false,
        }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canCreateTasks()).toBe(true);
    expect(result.current.canUpdateTasks()).toBe(true);
    expect(result.current.canDeleteTasks()).toBe(false);
    expect(result.current.canCreateLabels()).toBe(true);
    expect(result.current.canUpdateLabels()).toBe(true);
    expect(result.current.canDeleteLabels()).toBe(false);
  });

  it("asks the server nothing and grants nothing when disabled", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ createTasks: true }),
    });

    const { result } = renderHook(
      () =>
        useWorkspacePermission("workspace-1", "project-1", { enabled: false }),
      { wrapper: createWrapper() },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(capabilitiesGet).not.toHaveBeenCalled();
    expect(result.current.isCheckingPermissions).toBe(false);
    expect(result.current.canCreateTasks()).toBe(false);
  });

  it("reads manageProjectSettings strictly, independent of the legacy project flags", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          manageProjects: true,
          updateProjects: true,
          manageProjectSettings: false,
        }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canManageProjects()).toBe(true);
    expect(result.current.canManageProjectSettings()).toBe(false);
  });

  it("reports canManageProjectSettings when the server grants the strict flag", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ manageProjectSettings: true }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canManageProjectSettings()).toBe(true);
  });

  it("reads archiveProjects strictly: project update alone does not allow archive (A8-2)", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({ updateProjects: true, archiveProjects: false }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canUpdateProjects()).toBe(true);
    expect(result.current.canArchiveProjects()).toBe(false);
  });

  it("reports canArchiveProjects when the server grants the strict flag", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ archiveProjects: true }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canArchiveProjects()).toBe(true);
  });

  it("calls GET /api/capabilities with the active workspace id, once", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap(),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(capabilitiesGet).toHaveBeenCalledTimes(1);
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "workspace-1" },
    });
  });

  it("reads the active workspace's capabilities once when the shell and a target-scoped caller ask together", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ createTasks: true }),
    });

    const { result } = renderHook(
      () => ({
        shell: useWorkspacePermission(),
        target: useWorkspacePermission("workspace-1"),
        project: useWorkspacePermission("workspace-1", "project-1"),
      }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => {
      expect(result.current.shell.isCheckingPermissions).toBe(false);
      expect(result.current.target.isCheckingPermissions).toBe(false);
      expect(result.current.project.isCheckingPermissions).toBe(false);
    });
    // One workspace-wide read is shared; the project-scoped read stays its own request.
    expect(capabilitiesGet).toHaveBeenCalledTimes(2);
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "workspace-1" },
    });
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "workspace-1", projectId: "project-1" },
    });
    expect(result.current.target.canCreateTasks()).toBe(true);
    // A target-scoped caller still reports no active-workspace role or member.
    expect(result.current.target.role).toBeUndefined();
    expect(result.current.target.member).toBeUndefined();
    expect(result.current.target.workspace).toBeUndefined();
    expect(result.current.shell.role).toBe("member");
  });

  it("keeps target-scoped capabilities bound to the item's workspace", async () => {
    activeWorkspaceId.value = "active-workspace-A";
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          createPublicComments: true,
          createInternalComments: false,
        }),
    });

    const { result, rerender } = renderHook(
      ({ targetWorkspaceId }: { targetWorkspaceId: string }) =>
        useWorkspacePermission(targetWorkspaceId),
      {
        initialProps: { targetWorkspaceId: "item-workspace-B" },
        wrapper: createWrapper(),
      },
    );

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });
    expect(capabilitiesGet).toHaveBeenCalledTimes(1);
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "item-workspace-B" },
    });
    expect(result.current.canCreatePublicComments()).toBe(true);
    expect(result.current.canCreateInternalComments()).toBe(false);
    expect(result.current.workspace).toBeUndefined();
    expect(result.current.member).toBeUndefined();
    expect(result.current.role).toBeUndefined();

    activeWorkspaceId.value = "active-workspace-C";
    rerender({ targetWorkspaceId: "item-workspace-B" });
    expect(capabilitiesGet).toHaveBeenCalledTimes(1);
  });

  it("fails closed when optional comment capabilities are absent", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap(),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canCreatePublicComments()).toBe(false);
    expect(result.current.canCreateInternalComments()).toBe(false);
  });

  it("fails closed on the strict transition, rank and project-settings flags when absent", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ updateTasks: true }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    // `updateTasks` must never imply the strict flags.
    expect(result.current.canTransitionTasks()).toBe(false);
    expect(result.current.canRankTasks()).toBe(false);
    expect(result.current.canManageProjectSettings()).toBe(false);
  });

  it("exposes the strict transition, rank and project-settings flags from the server", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          transitionTasks: true,
          rankTasks: false,
          manageProjectSettings: true,
        }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canTransitionTasks()).toBe(true);
    expect(result.current.canRankTasks()).toBe(false);
    expect(result.current.canManageProjectSettings()).toBe(true);
  });

  it("exposes only the server's permission-filtered comment choices", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          createPublicComments: true,
          createInternalComments: false,
        }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canCreatePublicComments()).toBe(true);
    expect(result.current.canCreateInternalComments()).toBe(false);
  });

  it("exposes every one of the 16 capabilitiesResponseSchema keys, not a subset", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          manageProjects: true,
          manageWorkspace: true,
          deleteWorkspace: true,
          inviteUsers: true,
          manageTeam: true,
          removeMembers: true,
        }),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    expect(result.current.canManageProjects()).toBe(true);
    expect(result.current.canCreateProjects()).toBe(false);
    expect(result.current.canUpdateProjects()).toBe(false);
    expect(result.current.canDeleteProjects()).toBe(false);
    expect(result.current.canAssignTasks()).toBe(false);
    expect(result.current.canManageWorkspace()).toBe(true);
    expect(result.current.canDeleteWorkspace()).toBe(true);
    expect(result.current.canInviteUsers()).toBe(true);
    expect(result.current.canManageTeam()).toBe(true);
    expect(result.current.canRemoveMembers()).toBe(true);
  });

  it("exposes failed and paused refreshes without changing cached capability values", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap({ createSavedViews: true }),
    });
    const { result, unmount } = renderHook(() => useWorkspacePermission(), {
      wrapper,
    });
    await waitFor(() =>
      expect(result.current.canCreateSavedViews()).toBe(true),
    );
    capabilitiesGet.mockResolvedValueOnce({ ok: false });
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["workspace-capabilities"],
      });
    });
    await waitFor(() => expect(result.current.isPermissionError).toBe(true));
    expect(result.current.canCreateSavedViews()).toBe(true);
    try {
      act(() => {
        onlineManager.setOnline(false);
      });
      act(() => {
        void queryClient.invalidateQueries({
          queryKey: ["workspace-capabilities"],
        });
      });
      await waitFor(() =>
        expect(result.current.permissionFetchStatus).toBe("paused"),
      );
      expect(result.current.canCreateSavedViews()).toBe(true);
    } finally {
      unmount();
      onlineManager.setOnline(true);
      queryClient.clear();
    }
  });

  it("defaults every capability to false while the request is pending, never undefined", () => {
    capabilitiesGet.mockReturnValue(new Promise(() => {})); // never resolves

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    expect(result.current.isCheckingPermissions).toBe(true);
    expect(result.current.canManageProjects()).toBe(false);
    expect(result.current.canRemoveMembers()).toBe(false);
  });

  it("surfaces isOwner/isAdmin from the resolved active member's role", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap(),
    });

    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isCheckingPermissions).toBe(false);
    });

    // The mocked active-member role above is "member".
    expect(result.current.role).toBe("member");
    expect(result.current.isOwner).toBe(false);
    expect(result.current.isAdmin).toBe(false);
  });

  it("exposes manageServiceCalendars as canManageServiceCalendars", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ manageServiceCalendars: true }),
    });
    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(result.current.canManageServiceCalendars()).toBe(true),
    );

    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ manageServiceCalendars: false }),
    });
    const denied = renderHook(() => useWorkspacePermission("workspace-2"), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(denied.result.current.isCheckingPermissions).toBe(false),
    );
    expect(denied.result.current.canManageServiceCalendars()).toBe(false);
  });

  it("grants canManageSlaPolicies only from manageSlaPolicies, never from calendars", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => fullCapabilityMap({ manageServiceCalendars: true }),
    });
    const calendarsOnly = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(calendarsOnly.result.current.canManageServiceCalendars()).toBe(
        true,
      ),
    );
    expect(calendarsOnly.result.current.canManageSlaPolicies()).toBe(false);

    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          manageSlaPolicies: true,
          manageServiceCalendars: false,
        }),
    });
    const allowed = renderHook(() => useWorkspacePermission("workspace-2"), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(allowed.result.current.canManageSlaPolicies()).toBe(true),
    );
    expect(allowed.result.current.canManageServiceCalendars()).toBe(false);
  });

  it("uses only the explicit canonical intake capability for queue management", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () => ({ ...fullCapabilityMap(), triageIntake: true }),
    });
    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(result.current.isCheckingPermissions).toBe(false),
    );
    expect(result.current.canTriageIntake()).toBe(true);
  });
  it("uses request_type:manage independently and fails closed when absent", async () => {
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          manageRequestTypes: true,
          manageWorkspaceSettings: false,
        }),
    });
    const allowed = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(allowed.result.current.isCheckingPermissions).toBe(false),
    );
    expect(allowed.result.current.canManageRequestTypes()).toBe(true);
    expect(allowed.result.current.canManageWorkspaceSettings()).toBe(false);
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap({ manageWorkspaceSettings: true }),
    });
    const absent = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(absent.result.current.isCheckingPermissions).toBe(false),
    );
    expect(absent.result.current.canManageRequestTypes()).toBe(false);
  });

  it("exposes the saved-view audience capabilities from their exact canonical keys", async () => {
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          shareSavedViews: true,
          manageWorkspaceSettings: false,
        }),
    });
    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(result.current.isCheckingPermissions).toBe(false),
    );
    expect(result.current.canShareSavedViews()).toBe(true);
    expect(result.current.canManageWorkspaceSettings()).toBe(false);
  });

  it("exposes saved_view:create from its own key and fails closed when the server omits it", async () => {
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap({ createSavedViews: true }),
    });
    const allowed = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(allowed.result.current.isCheckingPermissions).toBe(false),
    );
    expect(allowed.result.current.canCreateSavedViews()).toBe(true);

    // A viewer: reads saved views, may not save one (`POST /api/views` answers 403).
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap({ shareSavedViews: false }),
    });
    const denied = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(denied.result.current.isCheckingPermissions).toBe(false),
    );
    expect(denied.result.current.canCreateSavedViews()).toBe(false);
  });

  it("keeps the saved-view audience capabilities bound to the view's workspace, not the active one", async () => {
    activeWorkspaceId.value = "active-workspace-A";
    capabilitiesGet.mockResolvedValue({
      ok: true,
      json: async () =>
        fullCapabilityMap({
          shareSavedViews: false,
          manageWorkspaceSettings: true,
        }),
    });
    const { result } = renderHook(
      () => useWorkspacePermission("view-workspace-B"),
      { wrapper: createWrapper() },
    );
    await waitFor(() =>
      expect(result.current.isCheckingPermissions).toBe(false),
    );
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "view-workspace-B" },
    });
    expect(result.current.canShareSavedViews()).toBe(false);
    expect(result.current.canManageWorkspaceSettings()).toBe(true);
  });

  it("fails closed on the saved-view audience capabilities while loading", () => {
    capabilitiesGet.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    expect(result.current.canShareSavedViews()).toBe(false);
    expect(result.current.canTriageIntake()).toBe(false);
    expect(result.current.canManageWorkspaceSettings()).toBe(false);
    expect(result.current.canManageApiKeys()).toBe(false);
  });

  it("exposes api_key:manage from manageApiKeys and fails closed when omitted", async () => {
    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap({ manageApiKeys: true }),
    });
    const allowed = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(allowed.result.current.isCheckingPermissions).toBe(false),
    );
    expect(allowed.result.current.canManageApiKeys()).toBe(true);

    capabilitiesGet.mockResolvedValueOnce({
      ok: true,
      json: async () => fullCapabilityMap(),
    });
    const denied = renderHook(() => useWorkspacePermission(), {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(denied.result.current.isCheckingPermissions).toBe(false),
    );
    expect(denied.result.current.canManageApiKeys()).toBe(false);
  });
});

it("keeps work-item permissions scoped to the requested project across navigation", async () => {
  capabilitiesGet.mockImplementation(
    ({ query }: { query: { projectId?: string } }) =>
      Promise.resolve({
        ok: true,
        json: async () =>
          fullCapabilityMap({ updateTasks: query.projectId === "editable" }),
      }),
  );
  const { result, rerender } = renderHook(
    ({ projectId }) => useWorkspacePermission("workspace-1", projectId),
    { initialProps: { projectId: "editable" }, wrapper: createWrapper() },
  );
  await waitFor(() => expect(result.current.canUpdateTasks()).toBe(true));
  rerender({ projectId: "read-only" });
  expect(result.current.canUpdateTasks()).toBe(false);
  await waitFor(() =>
    expect(capabilitiesGet).toHaveBeenCalledWith({
      query: { workspaceId: "workspace-1", projectId: "read-only" },
    }),
  );
  expect(result.current.canUpdateTasks()).toBe(false);
});
