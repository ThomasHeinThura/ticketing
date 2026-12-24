import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createContext, type ReactNode, useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { exerciseCallerRace } from "./project-write-race.test-helper";

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: null }),
    getSession: async () => ({
      data: { session: { id: "session-1" } },
      error: null,
    }),
  },
}));
vi.mock("@/fetchers/project/get-project", async () => ({
  default: async () => ({
    ...(await import("./project-write-race.test-helper")).race.server,
  }),
}));
vi.mock("@taskdesk/libs", async () => ({
  client: {
    project: {
      ":id": {
        $put: (...args: unknown[]) =>
          import("./project-write-race.test-helper").then(({ race }) =>
            race.writes(...args),
          ),
      },
    },
  },
}));

const { mocks } = vi.hoisted(() => ({
  mocks: {
    cycleCount: 0 as number | undefined,
    canManage: true,
    canUpdate: true,
    checking: false,
    project: undefined as Record<string, unknown> | undefined,
    projectState: { isLoading: false, isError: false },
    inheritance: {
      projectId: "project-1",
      workspaceId: "ws-1",
      projectVersion: 1,
      workspaceVersion: 1,
      slaPolicy: {
        mode: "inherit",
        overrideId: null as string | null,
        effectiveId: null as string | null,
        effectiveName: null as string | null,
        source: "none",
      },
      serviceCalendar: {
        mode: "inherit",
        overrideId: null,
        effectiveId: "cal-1",
        effectiveName: "Support hours",
        source: "workspace",
      },
      states: {
        mode: "inherit",
        activeTemplateIds: [],
        workspaceTemplateIds: [],
      },
    },
    inheritanceOptions: { data: [] as Array<{ id: string; name: string }> },
    getSlaPolicies: vi.fn(async () => ({
      data: [{ id: "sla-1", name: "Standard" }],
      page: { nextCursor: null },
    })),
    getServiceCalendars: vi.fn(async () => ({
      data: [{ id: "cal-1", name: "Support hours" }],
      page: { nextCursor: null },
    })),
    refetchQuery: vi.fn(),
    updateProject: vi.fn(),
    patchInheritance: vi.fn(),
    updateHealth: vi.fn(),
    invalidateQueries: vi.fn(),
    setQueryData: vi.fn(),
    refetch: vi.fn(),
    toastSuccess: vi.fn(),
  },
}));

type Item = { value: string; label: string };
const SelectContext = createContext<{
  items: Item[];
  value: string;
  disabled?: boolean;
  onValueChange?: (value: string) => void;
}>({ items: [], value: "" });

vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return {
    ...actual,
    Select: ({
      items,
      value,
      disabled,
      onValueChange,
      children,
    }: {
      items: Item[];
      value: string;
      disabled?: boolean;
      onValueChange?: (value: string) => void;
      children: ReactNode;
    }) => (
      <SelectContext.Provider value={{ items, value, disabled, onValueChange }}>
        {children}
      </SelectContext.Provider>
    ),
    SelectTrigger: ({ id }: { id?: string }) => {
      const ctx = useContext(SelectContext);
      return (
        // ui-exempt: test double for the shared Select value/change contract.
        <select
          id={id}
          value={ctx.value}
          disabled={ctx.disabled}
          onChange={(event) => ctx.onValueChange?.(event.currentTarget.value)}
        >
          {ctx.items.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      );
    },
    SelectContent: () => null,
    SelectItem: () => null,
    SelectValue: () => null,
  };
});
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: ({
    mutationFn,
  }: {
    mutationFn: (variables: unknown) => Promise<unknown>;
  }) => ({ mutateAsync: mutationFn }),
  useQueryClient: () => ({
    invalidateQueries: mocks.invalidateQueries,
    setQueryData: mocks.setQueryData,
  }),
  useQuery: ({
    queryKey,
    enabled,
    queryFn,
  }: {
    queryKey: unknown[];
    enabled?: boolean;
    queryFn?: () => Promise<unknown>;
  }) => {
    const key = queryKey.map(String).join("/");
    const isSlaQuery = queryKey[0] === "sla-policies";
    const isCalendarQuery = queryKey[0] === "service-calendars";
    const isError = isSlaQuery
      ? workspaceFeatureState.slaQueryError
      : isCalendarQuery
        ? workspaceFeatureState.calendarQueryError
        : false;
    const refetch = async () => {
      mocks.refetchQuery(queryKey[0]);
      await queryFn?.();
    };
    if (enabled && (isSlaQuery || isCalendarQuery)) void queryFn?.();
    if (key.includes("settings-inheritance"))
      return {
        data: mocks.inheritance,
        isLoading: false,
        isError: false,
        refetch: mocks.refetch,
      };
    return {
      data: mocks.inheritanceOptions.data,
      isLoading: false,
      isError,
      refetch,
    };
  },
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateProjects: () => mocks.canUpdate,
    canManageProjectSettings: () => mocks.canManage,
    isCheckingPermissions: mocks.checking,
  }),
}));
vi.mock("@/hooks/queries/agile/use-cycle-count", () => ({
  default: () => mocks.cycleCount,
}));
vi.mock("@/hooks/queries/project/use-get-project", () => ({
  default: () => ({
    data: mocks.project,
    ...mocks.projectState,
    refetch: mocks.refetch,
  }),
}));
vi.mock("@/fetchers/project-settings-inheritance", () => ({
  getProjectSettingsInheritance: vi.fn(async () => mocks.inheritance),
  patchProjectSettingsInheritance: mocks.patchInheritance,
  WorkspaceSettingsError: class extends Error {
    status: number;
    constructor(status: number) {
      super();
      this.status = status;
    }
  },
}));
vi.mock("@/fetchers/sla-policy", () => ({
  getSlaPolicies: mocks.getSlaPolicies,
}));
vi.mock("@/fetchers/service-calendar", () => ({
  getServiceCalendars: mocks.getServiceCalendars,
}));
// P4R2-M1: the SLA areas follow the workspace's resolved `feature.sla`.
const workspaceFeatureState = vi.hoisted(() => ({
  sla: true,
  loading: false,
  slaQueryError: false,
  calendarQueryError: false,
}));
vi.mock("@/hooks/queries/feature-flag/use-workspace-features", () => ({
  default: () => ({
    isOn: (key: string) => key === "feature.sla" && workspaceFeatureState.sla,
    isLoading: workspaceFeatureState.loading,
  }),
}));
vi.mock("@/hooks/mutations/project/use-update-project", () => ({
  default: () => ({ mutateAsync: mocks.updateProject, isPending: false }),
}));
vi.mock("@/fetchers/project/update-health", () => ({
  default: mocks.updateHealth,
  updateProjectHealth: mocks.updateHealth,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}));

import ProjectEngagementSettings from "./project-engagement-settings";

const KEY = "settings:projectGeneral.engagement";
const kind = () => screen.getByLabelText(`${KEY}.kind`);
const health = () => screen.getByLabelText(`${KEY}.health`);
const support = () => screen.getByLabelText(`${KEY}.supportLevel`);
const calendar = () =>
  screen.getByLabelText("settings:projectInheritance.serviceCalendar");
const save = () => screen.getByRole("button", { name: `${KEY}.save` });

describe("ProjectEngagementSettings", () => {
  beforeEach(() => {
    mocks.cycleCount = 0;
    mocks.canUpdate = true;
    mocks.canManage = true;
    mocks.checking = false;
    mocks.projectState = { isLoading: false, isError: false };
    mocks.inheritance = {
      projectId: "project-1",
      workspaceId: "ws-1",
      projectVersion: 1,
      workspaceVersion: 1,
      slaPolicy: {
        mode: "inherit",
        overrideId: null,
        effectiveId: null,
        effectiveName: null,
        source: "none",
      },
      serviceCalendar: {
        mode: "inherit",
        overrideId: null,
        effectiveId: "cal-1",
        effectiveName: "Support hours",
        source: "workspace",
      },
      states: {
        mode: "inherit",
        activeTemplateIds: [],
        workspaceTemplateIds: [],
      },
    };
    mocks.project = {
      id: "project-1",
      name: "Service desk",
      slug: "SD",
      description: null,
      icon: "Folder",
      kind: "project",
      health: null,
      supportLevel: null,
      serviceCalendarId: null,
    };
    mocks.inheritanceOptions = {
      data: [{ id: "cal-1", name: "Support hours" }],
    };
    mocks.updateProject.mockReset().mockResolvedValue({});
    mocks.patchInheritance.mockReset().mockResolvedValue(mocks.inheritance);
    mocks.getSlaPolicies.mockClear();
    mocks.getServiceCalendars.mockClear();
    mocks.updateHealth.mockReset().mockResolvedValue({ health: "amber" });
    mocks.invalidateQueries.mockReset().mockResolvedValue(undefined);
    mocks.setQueryData.mockReset();
    mocks.refetch.mockReset();
    mocks.refetchQuery.mockReset();
    mocks.toastSuccess.mockReset();
    workspaceFeatureState.sla = true;
    workspaceFeatureState.loading = false;
    workspaceFeatureState.slaQueryError = false;
    workspaceFeatureState.calendarQueryError = false;
  });
  afterEach(() => cleanup());

  const render_ = () =>
    render(
      <ProjectEngagementSettings projectId="project-1" workspaceId="ws-1" />,
    );

  it("shows a loading state, then an error state with a retry", () => {
    mocks.projectState = { isLoading: true, isError: false };
    mocks.project = undefined;
    const { unmount } = render_();
    expect(
      screen.getByTestId("project-engagement-loading"),
    ).toBeInTheDocument();
    unmount();

    mocks.projectState = { isLoading: false, isError: true };
    render_();
    expect(screen.getByRole("alert")).toHaveTextContent(`${KEY}.loadError`);
    fireEvent.click(screen.getByRole("button", { name: `${KEY}.retry` }));
    expect(mocks.refetch).toHaveBeenCalled();
  });

  it("renders the saved values", () => {
    mocks.project = {
      ...mocks.project,
      kind: "managed_service",
      supportLevel: "L2",
      serviceCalendarId: "cal-1",
      health: "red",
    };
    render_();
    expect(kind()).toHaveValue("managed_service");
    expect(support()).toHaveValue("L2");
    expect(calendar()).toHaveValue("__inherit__");
    expect(health()).toHaveValue("red");
    expect(save()).toBeDisabled();
  });

  it("warns, without removing anything, when a managed service keeps an end date or cycles", () => {
    mocks.project = {
      ...mocks.project,
      kind: "managed_service",
      supportLevel: "L2",
      serviceCalendarId: "cal-1",
    };
    const { unmount } = render_();
    expect(screen.queryByTestId("managed-service-unused-notice")).toBeNull();
    unmount();
    mocks.cycleCount = 1;
    render_();
    expect(screen.getByTestId("managed-service-unused-notice")).toBeTruthy();
  });

  it("warns when the kind is switched to managed on a project that has an end date", () => {
    mocks.project = { ...mocks.project, endDate: "2026-12-31" };
    render_();
    expect(screen.queryByTestId("managed-service-unused-notice")).toBeNull();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    expect(screen.getByTestId("managed-service-unused-notice")).toBeTruthy();
  });

  it("keeps the original edit baseline when the project refetches", async () => {
    mocks.project = { ...mocks.project, supportLevel: "L1" };
    const view = render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });

    mocks.project = { ...mocks.project, supportLevel: "L2" };
    view.rerender(
      <ProjectEngagementSettings projectId="project-1" workspaceId="ws-1" />,
    );
    fireEvent.click(save());

    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith({
        id: "project-1",
        kind: "managed_service",
      }),
    );
  });

  it("requires a support level; calendar is configured in the inheritance control", () => {
    render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    fireEvent.click(save());

    expect(screen.getByText(`${KEY}.supportLevelRequired`)).toBeInTheDocument();
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("allows managed-service save when the effective calendar is inherited", async () => {
    render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    fireEvent.change(support(), { target: { value: "L1" } });
    fireEvent.click(save());
    await waitFor(() => expect(mocks.updateProject).toHaveBeenCalled());
  });

  it("saves a managed service without rewriting inherited calendar settings", async () => {
    render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    fireEvent.change(support(), { target: { value: "L2" } });
    fireEvent.click(save());

    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith({
        id: "project-1",
        kind: "managed_service",
        supportLevel: "L2",
      }),
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["projects"],
    });
  });

  it("saves a calendar override with both project and workspace CAS versions", async () => {
    render_();
    fireEvent.change(calendar(), { target: { value: "cal-1" } });
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectInheritance.save" }),
    );
    await waitFor(() =>
      expect(mocks.patchInheritance).toHaveBeenCalledWith("project-1", {
        expectedProjectVersion: 1,
        expectedWorkspaceVersion: 1,
        serviceCalendar: { mode: "override", id: "cal-1" },
      }),
    );
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("status")
          .filter((node) => node.textContent?.trim()),
      ).toHaveLength(1),
    );
    expect(
      screen
        .getAllByRole("status")
        .filter((node) => node.textContent?.trim())[0],
    ).toHaveTextContent("common:actions.saved");
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("clears the support level with an explicit null", async () => {
    mocks.project = {
      ...mocks.project,
      supportLevel: "L1",
      serviceCalendarId: "cal-1",
    };
    render_();
    fireEvent.change(support(), { target: { value: "none" } });
    fireEvent.click(save());

    // Only the changed field travels: the unchanged kind is not rewritten.
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith({
        id: "project-1",
        supportLevel: null,
      }),
    );
  });

  it("saving only the kind sends only the kind, leaving the saved support level alone", async () => {
    mocks.project = { ...mocks.project, supportLevel: "L1" };
    render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    fireEvent.click(save());

    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith({
        id: "project-1",
        kind: "managed_service",
      }),
    );
  });

  it("shows the server's PR-9 422 as a translated message", async () => {
    mocks.updateProject.mockRejectedValue(
      new HttpError(422, "PR-9: managed services require a support level"),
    );
    mocks.project = {
      ...mocks.project,
      kind: "managed_service",
      supportLevel: "L1",
      serviceCalendarId: "cal-1",
    };
    render_();
    fireEvent.change(support(), { target: { value: "L3" } });
    fireEvent.click(save());

    expect(
      await screen.findByText(`${KEY}.failure.managedServiceIncomplete`),
    ).toBeInTheDocument();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("sets health through the health route and clears it with null", async () => {
    render_();
    fireEvent.change(health(), { target: { value: "amber" } });
    await waitFor(() =>
      expect(mocks.updateHealth).toHaveBeenCalledWith("project-1", "amber"),
    );

    mocks.project = { ...mocks.project, health: "amber" };
    cleanup();
    render_();
    fireEvent.change(health(), { target: { value: "none" } });
    await waitFor(() =>
      expect(mocks.updateHealth).toHaveBeenLastCalledWith("project-1", null),
    );
  });

  it("handles a 403 on health: message shown, value reverts, capabilities refreshed", async () => {
    mocks.updateHealth.mockRejectedValue(
      new HttpError(403, "Insufficient permissions"),
    );
    render_();
    fireEvent.change(health(), { target: { value: "red" } });

    expect(
      await screen.findByTestId("project-engagement-health-error"),
    ).toHaveTextContent(`${KEY}.failure.forbidden`);
    expect(health()).toHaveValue("none");
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["workspace-capabilities", "ws-1"],
    });
  });

  it("without project:update engagement controls are disabled while inheritance follows settings capability", () => {
    mocks.canUpdate = false;
    render_();
    expect(kind()).toBeDisabled();
    expect(health()).toBeDisabled();
    expect(support()).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: `${KEY}.save` }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("project-engagement-readonly"),
    ).toBeInTheDocument();
    expect(mocks.updateHealth).not.toHaveBeenCalled();
  });

  it("with project:update but not manage_settings: engagement is read-only, health stays editable", async () => {
    mocks.canManage = false;
    render_();
    expect(kind()).toBeDisabled();
    expect(support()).toBeDisabled();
    expect(health()).not.toBeDisabled();
    expect(
      screen.queryByRole("button", { name: `${KEY}.save` }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("project-engagement-settings-readonly"),
    ).toHaveTextContent(`${KEY}.manageSettingsRequired`);
    expect(
      screen.queryByTestId("project-engagement-readonly"),
    ).not.toBeInTheDocument();
    fireEvent.change(health(), { target: { value: "green" } });
    await waitFor(() =>
      expect(mocks.updateHealth).toHaveBeenCalledWith("project-1", "green"),
    );
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("with both capabilities engagement controls are editable and no notice shows", () => {
    render_();
    for (const control of [kind(), health(), support()])
      expect(control).not.toBeDisabled();
    expect(
      screen.queryByTestId("project-engagement-settings-readonly"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("project-engagement-readonly"),
    ).not.toBeInTheDocument();
  });

  it("with manage_settings but no project:update nothing is editable (the server needs both)", () => {
    mocks.canUpdate = false;
    mocks.canManage = true;
    render_();
    for (const control of [kind(), health(), support()])
      expect(control).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: `${KEY}.save` }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("project-engagement-readonly"),
    ).toBeInTheDocument();
  });

  it("with neither capability everything is read-only and health writes nothing", () => {
    mocks.canUpdate = false;
    mocks.canManage = false;
    render_();
    for (const control of [kind(), health(), support()])
      expect(control).toBeDisabled();
    expect(mocks.updateHealth).not.toHaveBeenCalled();
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("handles a 403 on the engagement save: message shown, the unsaved edit is reverted, capabilities refreshed", async () => {
    mocks.updateProject.mockRejectedValue(
      new HttpError(403, "Insufficient permissions"),
    );
    render_();
    fireEvent.change(support(), { target: { value: "L2" } });
    expect(support()).toHaveValue("L2");
    fireEvent.click(save());

    expect(
      await screen.findByText(`${KEY}.failure.forbidden`),
    ).toBeInTheDocument();
    await waitFor(() => expect(support()).not.toHaveValue("L2"));
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["workspace-capabilities", "ws-1"],
    });
    // A failed save is not a saved one.
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("never renders or sends the customer organisation binding", async () => {
    mocks.project = { ...mocks.project, organisationId: "org-9" };
    render_();
    fireEvent.change(kind(), { target: { value: "managed_service" } });
    fireEvent.change(support(), { target: { value: "L1" } });
    fireEvent.click(save());
    await waitFor(() => expect(mocks.updateProject).toHaveBeenCalled());
    expect(mocks.updateProject.mock.calls[0]?.[0]).not.toHaveProperty(
      "organisationId",
    );
  });

  it("keeps calendars available while SLA policies are hidden and preserves a stored SLA override", async () => {
    workspaceFeatureState.sla = false;
    mocks.inheritance = {
      ...mocks.inheritance,
      slaPolicy: {
        mode: "override",
        overrideId: "sla-1",
        effectiveId: "sla-1",
        effectiveName: "Standard",
        source: "project",
      },
    };
    render_();
    expect(
      screen.queryByLabelText("settings:projectInheritance.slaPolicy"),
    ).toBeNull();
    expect(
      screen.getByLabelText("settings:projectInheritance.serviceCalendar"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("project-inheritance-loading")).toBeNull();
    await waitFor(() =>
      expect(mocks.getServiceCalendars).toHaveBeenCalledWith("ws-1", undefined),
    );
    expect(mocks.getSlaPolicies).not.toHaveBeenCalled();

    fireEvent.change(calendar(), { target: { value: "cal-1" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectInheritance.save",
      }),
    );
    await waitFor(() =>
      expect(mocks.patchInheritance).toHaveBeenCalledWith("project-1", {
        expectedProjectVersion: 1,
        expectedWorkspaceVersion: 1,
        serviceCalendar: { mode: "override", id: "cal-1" },
      }),
    );

    expect(kind()).toBeInTheDocument();
  });

  it("does not save an SLA choice that was made before SLA was turned off", async () => {
    const view = render_();
    fireEvent.change(
      await screen.findByLabelText("settings:projectInheritance.slaPolicy"),
      { target: { value: "sla-1" } },
    );
    workspaceFeatureState.sla = false;
    view.rerender(
      <ProjectEngagementSettings projectId="project-1" workspaceId="ws-1" />,
    );
    const saveInheritance = screen.getByRole("button", {
      name: "settings:projectInheritance.save",
    });
    // The hidden choice alone is nothing to save.
    expect(saveInheritance).toBeDisabled();
    fireEvent.change(calendar(), { target: { value: "cal-1" } });
    fireEvent.click(saveInheritance);
    await waitFor(() => expect(mocks.patchInheritance).toHaveBeenCalled());
    expect(mocks.patchInheritance.mock.calls[0]?.[1]).toEqual({
      expectedProjectVersion: 1,
      expectedWorkspaceVersion: 1,
      serviceCalendar: { mode: "override", id: "cal-1" },
    });
  });

  it("does not retry hidden SLA policies while retrying calendar settings", async () => {
    workspaceFeatureState.sla = false;
    workspaceFeatureState.slaQueryError = true;
    workspaceFeatureState.calendarQueryError = true;
    render_();

    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectInheritance.retry",
      }),
    );

    await waitFor(() =>
      expect(mocks.refetchQuery.mock.calls.map(([key]) => key)).toEqual([
        "service-calendars",
      ]),
    );
    expect(mocks.getSlaPolicies).not.toHaveBeenCalled();
  });

  it.each(["sibling first", "rename first"])(
    "preserves the key when engagement saves %s",
    async (order) => {
      render_();
      fireEvent.change(kind(), { target: { value: "managed_service" } });
      fireEvent.change(support(), { target: { value: "L2" } });
      await exerciseCallerRace(
        order,
        "project-1",
        () => fireEvent.click(save()),
        mocks.updateProject,
        { kind: "managed_service", supportLevel: "L2" },
      );
    },
  );
});
