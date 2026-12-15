import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    canManage: true,
    canManageWorkspaceSettings: true,
    statesLoading: false,
    inheritanceError: false,
    states: [] as Array<Record<string, unknown>>,
    inheritance: {
      projectId: "p1",
      workspaceId: "w1",
      projectVersion: 3,
      workspaceVersion: 4,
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
        effectiveId: null,
        effectiveName: null,
        source: "none",
      },
      states: {
        mode: "override",
        activeTemplateIds: ["a"],
        workspaceTemplateIds: ["a", "b"],
      },
    },
    updateState: vi.fn(),
    archiveState: vi.fn(),
    invalidate: vi.fn(),
    removeQueries: vi.fn(),
    setQueryData: vi.fn(),
    inheritStateSet: vi.fn(),
    onDragEnd: undefined as ((event: unknown) => void) | undefined,
    sensors: undefined as unknown,
  },
}));

vi.mock("@/components/settings/entity-history-button", () => ({
  EntityHistoryButton: ({ target }: { target: unknown }) => (
    <span data-testid="history-target">{JSON.stringify(target)}</span>
  ),
}));

// The per-state limit field has its own tests and its own queries.
vi.mock("./state-wip-limit-field", () => ({ default: () => null }));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      mocks.onDragEnd = props.onDragEnd as typeof mocks.onDragEnd;
      mocks.sensors = props.accessibility;
      return <actual.DndContext {...props} />;
    },
  };
});
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options?.name ? `${key}:${options.name}` : key,
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: { mutationFn: (v: unknown) => unknown }) => ({
    mutateAsync: (v: unknown) => options.mutationFn(v),
  }),
  useQueryClient: () => ({
    invalidateQueries: mocks.invalidate,
    removeQueries: mocks.removeQueries,
    setQueryData: mocks.setQueryData,
  }),
  useQuery: () => ({
    data: mocks.inheritance,
    isLoading: false,
    isError: mocks.inheritanceError,
    refetch: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: React.ReactNode;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageProjectSettings: () => mocks.canManage,
    canManageWorkspaceSettings: () => mocks.canManageWorkspaceSettings,
  }),
}));
vi.mock("@/hooks/queries/project/use-get-project-states", () => ({
  default: () => ({
    data: mocks.states,
    isLoading: mocks.statesLoading,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/queries/project/use-get-project-state-templates", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/mutations/project/use-create-project-state", () => ({
  default: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/mutations/project/use-update-project-state", () => ({
  default: () => ({ mutateAsync: mocks.updateState }),
}));
vi.mock("@/hooks/mutations/project/use-archive-project-state", () => ({
  default: () => ({ mutateAsync: mocks.archiveState, isPending: false }),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/fetchers/project-settings-inheritance", () => ({
  getProjectSettingsInheritance: vi.fn(async () => mocks.inheritance),
  inheritProjectStateSet: mocks.inheritStateSet,
  WorkspaceSettingsError: class extends Error {
    status: number;
    constructor(status: number) {
      super();
      this.status = status;
    }
  },
}));

import ProjectStatesEditor from "./project-states-editor";

const state = (id: string, name: string, isDefault = false) => ({
  id,
  name,
  group: "started",
  isDefault,
});

beforeEach(() => {
  mocks.statesLoading = false;
  mocks.inheritanceError = false;
  mocks.canManage = true;
  mocks.canManageWorkspaceSettings = true;
  mocks.states = [
    state("a", "Open", true),
    state("b", "Doing"),
    state("c", "Done"),
  ];
  mocks.updateState.mockReset().mockResolvedValue({});
  mocks.archiveState.mockReset().mockResolvedValue({});
  mocks.invalidate.mockReset().mockResolvedValue(undefined);
  mocks.removeQueries.mockReset();
  mocks.inheritStateSet.mockReset().mockResolvedValue(mocks.inheritance);
  mocks.setQueryData.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("project states editor reorder (PR-17)", () => {
  it("is a dnd-kit sortable list with a labelled, focusable handle per state, not HTML5 draggable", () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    const items = document.querySelectorAll("[data-state-id]");
    expect(items).toHaveLength(3);
    for (const item of items) expect(item.getAttribute("draggable")).toBeNull();
    const handle = screen.getByRole("button", {
      name: "settings:projectStates.reorder:Doing",
    });
    expect(handle).toHaveAttribute("aria-roledescription", "sortable");
    expect(handle.tabIndex).toBe(0);
  });

  it("persists the dropped position of the moved state", async () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    mocks.onDragEnd?.({ active: { id: "c" }, over: { id: "a" } });
    await waitFor(() =>
      expect(mocks.updateState).toHaveBeenCalledWith({
        workspaceId: "w1",
        projectId: "p1",
        stateId: "c",
        position: 0,
      }),
    );
  });

  it("ignores a drop on itself and gives anyone without manage_settings no handle", () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    mocks.onDragEnd?.({ active: { id: "b" }, over: { id: "b" } });
    expect(mocks.updateState).not.toHaveBeenCalled();
    cleanup();
    mocks.canManage = false;
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    for (const handle of screen.getAllByRole("button", {
      name: /settings:projectStates.reorder/,
    }))
      expect(handle).toBeDisabled();
    mocks.onDragEnd?.({ active: { id: "c" }, over: { id: "a" } });
    expect(mocks.updateState).not.toHaveBeenCalled();
  });

  it("passes localised announcements and keyboard instructions to the drag context", () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    expect(mocks.sensors).toMatchObject({
      screenReaderInstructions: {
        draggable: "common:a11y.dnd.instructions",
      },
    });
  });

  it("syncs the concrete state membership to the workspace set with both CAS versions", async () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    await waitFor(() =>
      expect(screen.getByTestId("project-state-inheritance")).toHaveTextContent(
        "settings:projectInheritance.workspaceSet",
      ),
    );
    const useButton = screen.getByRole("button", {
      name: "settings:projectInheritance.useWorkspace",
    });
    fireEvent.click(useButton);
    await waitFor(() =>
      expect(mocks.inheritStateSet).toHaveBeenCalledWith({
        projectId: "p1",
        expectedProjectVersion: 3,
        expectedWorkspaceVersion: 4,
      }),
    );
  });
});

it("shows an inheritance error immediately when states resolve during retention", () => {
  vi.useFakeTimers();
  mocks.statesLoading = true;
  const view = render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
  act(() => vi.advanceTimersByTime(200));
  mocks.statesLoading = false;
  mocks.inheritanceError = true;
  view.rerender(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "settings:projectInheritance.loadError",
  );
  expect(
    screen.queryByText("settings:projectStates.loading"),
  ).not.toBeInTheDocument();
});

it("shows project-scoped state history without edit permission", () => {
  mocks.canManage = false;
  render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
  expect(screen.getAllByTestId("history-target")).toHaveLength(3);
  expect(
    JSON.parse(screen.getAllByTestId("history-target")[0].textContent ?? ""),
  ).toEqual({
    kind: "entity",
    type: "state",
    id: "a",
    scope: { kind: "project", workspaceId: "w1", projectId: "p1" },
  });
});

it("links workspace settings admins to state templates", () => {
  mocks.canManage = true;
  mocks.canManageWorkspaceSettings = true;
  render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
  const link = screen.getByRole("link", {
    name: "settings:projectStates.manageTemplates",
  });
  expect(link).toHaveAttribute("href", "/dashboard/settings/workspace/states");
  cleanup();

  mocks.canManageWorkspaceSettings = false;
  render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
  expect(
    screen.queryByRole("link", {
      name: "settings:projectStates.manageTemplates",
    }),
  ).toBeNull();
});

describe("project states editor remove (PR-17 / ADR 0011)", () => {
  it("shows a remove button only for non-default states when editable and more than one state exists", () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    expect(
      screen.queryByRole("button", {
        name: "settings:projectStates.removeNamed:Open",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Done",
      }),
    ).toBeInTheDocument();

    cleanup();
    mocks.canManage = false;
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    expect(
      screen.queryByRole("button", {
        name: /settings:projectStates.removeNamed/,
      }),
    ).not.toBeInTheDocument();

    cleanup();
    mocks.canManage = true;
    mocks.states = [state("a", "Open", false)];
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    expect(
      screen.queryByRole("button", {
        name: /settings:projectStates.removeNamed/,
      }),
    ).not.toBeInTheDocument();
  });

  it("confirms and archives a non-default state, then invalidates state queries", async () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );
    await waitFor(() =>
      expect(mocks.archiveState).toHaveBeenCalledWith({
        workspaceId: "w1",
        projectId: "p1",
        stateId: "b",
      }),
    );
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(5));
    const combinedCall = mocks.invalidate.mock.calls.find(
      ([arg]) => typeof arg?.predicate === "function",
    );
    expect(
      combinedCall?.[0].predicate({
        queryKey: ["work-items", "p1", "combined", "descendants"],
      }),
    ).toBe(true);
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "states"],
      refetchType: "all",
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["work-items", "transitions"],
      refetchType: "all",
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      predicate: expect.any(Function),
      refetchType: "all",
    });
  });

  // refetchType "all" refetches inactive caches too; if that background refetch fails the
  // query keeps old data under an error status, and refetchOnMount is off app-wide, so a
  // reopened board would sit on the cached error and fire no request. The refresh evicts
  // an inactive query left in error so the next mount fetches fresh.
  it("evicts an inactive errored combined-board query so reopening the board fetches fresh", async () => {
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );
    await waitFor(() => expect(mocks.removeQueries).toHaveBeenCalled());
    expect(mocks.removeQueries).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "states"],
      type: "inactive",
      predicate: expect.any(Function),
    });
    expect(mocks.removeQueries).toHaveBeenCalledWith({
      queryKey: ["work-items", "transitions"],
      type: "inactive",
      predicate: expect.any(Function),
    });
    const combinedCall = mocks.removeQueries.mock.calls.find(
      ([arg]) => arg?.type === "inactive" && !("queryKey" in arg),
    );
    const predicate = combinedCall?.[0].predicate;
    // The filter's `type: "inactive"` already limits the sweep to queries with no
    // observer; the predicate only needs the board-key match and the error status.
    const boardQuery = (status: string) => ({
      queryKey: ["work-items", "p1", "combined", "descendants"],
      state: { status },
    });
    expect(predicate?.(boardQuery("error"))).toBe(true);
    expect(predicate?.(boardQuery("success"))).toBe(false);
    expect(
      predicate?.({
        queryKey: ["work-items", "p1", "list"],
        state: { status: "error" },
      }),
    ).toBe(false);
  });

  it("shows the in-use error when the server refuses to remove a state with work items", async () => {
    const { HttpError } = await import("@/lib/http-error");
    mocks.archiveState.mockRejectedValueOnce(
      new HttpError(409, "project_state_in_use"),
    );
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "settings:projectStates.failure.inUse",
      ),
    );
    expect(
      screen.getByText("settings:projectStates.removeDialogTitle"),
    ).toBeInTheDocument();
  });
});
