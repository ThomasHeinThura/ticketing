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
    queryClient: undefined as unknown,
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
  useQueryClient: () =>
    mocks.queryClient ?? {
      invalidateQueries: mocks.invalidate,
      removeQueries: mocks.removeQueries,
      setQueryData: mocks.setQueryData,
      getQueryCache: () => ({
        findAll: () => [],
        subscribe: () => () => {},
      }),
    },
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
  mocks.queryClient = undefined;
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
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(7));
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
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "state-templates"],
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["projects", "p1", "settings-inheritance"],
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["project-overview", "p1", "overview"],
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["work-items", "transitions"],
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      queryKey: ["work-item-types"],
    });
    expect(mocks.invalidate).toHaveBeenCalledWith({
      predicate: expect.any(Function),
    });
  });

  // refetchType "all" used to start a background refetch on inactive caches; one that
  // began paused offline and failed after reconnect left old data under an error
  // status, and refetchOnMount is off app-wide, so a reopened board sat on the cached
  // error and fired no request. The refresh now evicts inactive queries before
  // awaiting, so a remount always fetches fresh. Runs against a real QueryClient.
  it("evicts an inactive errored combined-board query so reopening the board fetches fresh", async () => {
    const { QueryClient, QueryObserver } = await vi.importActual<
      typeof import("@tanstack/react-query")
    >("@tanstack/react-query");
    const realClient = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false, retry: false } },
    });
    mocks.queryClient = realClient;
    const boardKey = ["work-items", "p1", "combined", "descendants"];
    // An earlier board visit left an inactive query: data cached, then a background
    // refetch failed after a reconnect, leaving old data under an error status.
    realClient.setQueryData(boardKey, { items: ["stale"] });
    const boardFetch = vi.fn(() => Promise.reject(new Error("offline")));
    await realClient
      .fetchQuery({ queryKey: boardKey, queryFn: boardFetch })
      .catch(() => {});
    expect(realClient.getQueryState(boardKey)?.status).toBe("error");
    realClient.setQueryData(["work-items", "p1", "list"], { kept: true });

    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );

    // The inactive errored board query is gone before the invalidations run, so no
    // background refetch was ever started on it; an unrelated inactive query stays.
    await waitFor(() =>
      expect(realClient.getQueryState(boardKey)).toBeUndefined(),
    );
    expect(boardFetch).toHaveBeenCalledTimes(1);
    expect(realClient.getQueryData(["work-items", "p1", "list"])).toEqual({
      kept: true,
    });

    // A fresh observer finds no stale or errored cache to serve, so it fetches even
    // though refetchOnMount is off.
    const fetchFn = vi.fn(async () => ({ items: ["fresh"] }));
    const observer = new QueryObserver(realClient, {
      queryKey: boardKey,
      queryFn: fetchFn,
      refetchOnMount: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    await waitFor(() =>
      expect(observer.getCurrentResult().data).toEqual({ items: ["fresh"] }),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // The same trap for a query still active when the refresh starts (Sol's
  // scenario): the invalidation starts its refetch, the screen unmounts while it
  // is in flight (offline pause or slow network), and the fetch then fails with
  // nobody watching. refetchOnMount is off app-wide, so without eviction a
  // remounted screen sits on the cached error or stale data and fires no
  // request. Runs against a real QueryClient.
  it("evicts an active query whose refresh fetch fails after its observer unmounts", async () => {
    const { QueryClient, QueryObserver } = await vi.importActual<
      typeof import("@tanstack/react-query")
    >("@tanstack/react-query");
    const realClient = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false, retry: false } },
    });
    mocks.queryClient = realClient;
    const boardKey = ["work-items", "p1", "combined", "descendants"];
    realClient.setQueryData(boardKey, { items: ["old"] });
    let failFetch: (error: Error) => void = () => {};
    const boardFetch = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          failFetch = reject;
        }),
    );
    const observer = new QueryObserver(realClient, {
      queryKey: boardKey,
      queryFn: boardFetch,
      refetchOnMount: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    });
    const unsubscribeObserver = observer.subscribe(() => {});

    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:projectStates.removeNamed:Doing",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );

    // The active board query was invalidated and its refetch is in flight.
    await waitFor(() => expect(boardFetch).toHaveBeenCalledTimes(1));
    expect(realClient.getQueryState(boardKey)?.fetchStatus).toBe("fetching");

    // The user navigates away mid-fetch, then the fetch fails with no observer.
    unsubscribeObserver();
    failFetch(new Error("late failure"));
    await waitFor(() =>
      expect(realClient.getQueryState(boardKey)).toBeUndefined(),
    );

    // A fresh observer finds no cached error to serve, so it fetches even
    // though refetchOnMount is off.
    const fetchFn = vi.fn(async () => ({ items: ["fresh"] }));
    const remount = new QueryObserver(realClient, {
      queryKey: boardKey,
      queryFn: fetchFn,
      refetchOnMount: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    });
    const unsubscribeRemount = remount.subscribe(() => {});
    await waitFor(() =>
      expect(remount.getCurrentResult().data).toEqual({ items: ["fresh"] }),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    unsubscribeRemount();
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

  it("maps the #1462 archive refusals to workflow and scheduled-transition copy", async () => {
    const { HttpError } = await import("@/lib/http-error");
    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);

    mocks.archiveState.mockRejectedValueOnce(
      new HttpError(409, "project_state_workflow_required"),
    );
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
        "settings:projectStates.failure.workflowRequired",
      ),
    );

    mocks.archiveState.mockRejectedValueOnce(
      new HttpError(409, "project_state_scheduled_transition"),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings:projectStates.remove" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "settings:projectStates.failure.scheduledTransition",
      ),
    );
  });
});

describe("refresh active-query tracking", () => {
  // Every refresh used to stack a new QueryCache listener, and a tracked query
  // that never settled healthy kept all of them alive: 10 refreshes meant 10
  // listeners. The watcher is now one shared subscription per QueryClient that
  // repeated refreshes add their matching queries to.
  it("keeps a single query-cache listener across repeated refreshes on a stuck active query", async () => {
    const { QueryClient, QueryObserver } = await vi.importActual<
      typeof import("@tanstack/react-query")
    >("@tanstack/react-query");
    const realClient = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false, retry: false } },
    });
    mocks.queryClient = realClient;
    const boardKey = ["work-items", "p1", "combined", "descendants"];
    realClient.setQueryData(boardKey, { items: ["old"] });
    const cache = realClient.getQueryCache();
    const originalSubscribe = cache.subscribe.bind(cache);
    let liveListeners = 0;
    const subscribeSpy = vi
      .spyOn(cache, "subscribe")
      .mockImplementation((listener) => {
        liveListeners += 1;
        const unsubscribe = originalSubscribe(listener);
        return () => {
          liveListeners -= 1;
          unsubscribe();
        };
      });

    // An active board query whose refetch never settles stays tracked, so
    // without dedup every refresh below would stack one more live listener.
    const boardFetch = vi.fn(() => new Promise<unknown>(() => {}));
    const observer = new QueryObserver(realClient, {
      queryKey: boardKey,
      queryFn: boardFetch,
      refetchOnMount: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    });
    const unsubscribeObserver = observer.subscribe(() => {});

    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    const makeDefault = () =>
      screen.getAllByRole("button", {
        name: "settings:projectStates.makeDefault",
      })[0];
    for (let refreshIndex = 1; refreshIndex <= 5; refreshIndex++) {
      fireEvent.click(makeDefault());
      // Each refresh invalidates the board query, so the observer refetches.
      await waitFor(() =>
        expect(boardFetch).toHaveBeenCalledTimes(refreshIndex),
      );
    }

    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(liveListeners).toBe(1);
    unsubscribeObserver();
  });

  // The offline variant of the unwatched-failure race: the refetch pauses while
  // offline, the observer unmounts before it resumes, and the late failure must
  // still evict the query so a remount fetches instead of serving the cached
  // error (refetchOnMount is off app-wide). Runs against a real QueryClient.
  it("evicts an active query that pauses offline and fails after reconnect with no observer", async () => {
    const { QueryClient, QueryObserver, onlineManager } = await vi.importActual<
      typeof import("@tanstack/react-query")
    >("@tanstack/react-query");
    const realClient = new QueryClient({
      defaultOptions: {
        queries: { refetchOnMount: false, retry: false },
      },
    });
    // QueryClientProvider mounts the client in the app; the mount subscribes it
    // to onlineManager so reconnects resume paused fetches.
    realClient.mount();
    mocks.queryClient = realClient;
    const boardKey = ["work-items", "p1", "combined", "descendants"];
    realClient.setQueryData(boardKey, { items: ["old"] });
    const boardFetch = vi.fn(() => Promise.reject(new Error("late failure")));
    const observer = new QueryObserver(realClient, {
      queryKey: boardKey,
      queryFn: boardFetch,
      refetchOnMount: false,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    });
    const unsubscribeObserver = observer.subscribe(() => {});

    render(<ProjectStatesEditor projectId="p1" workspaceId="w1" />);
    try {
      onlineManager.setOnline(false);
      fireEvent.click(
        screen.getByRole("button", {
          name: "settings:projectStates.removeNamed:Doing",
        }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "settings:projectStates.remove" }),
      );

      // The invalidation starts a refetch that stays paused while offline.
      await waitFor(() =>
        expect(realClient.getQueryState(boardKey)?.fetchStatus).toBe("paused"),
      );

      // The board unmounts mid-pause, then the connection returns and the fetch
      // fails with nobody watching: the tracked query is evicted.
      unsubscribeObserver();
      onlineManager.setOnline(true);
      await waitFor(() =>
        expect(realClient.getQueryState(boardKey)).toBeUndefined(),
      );
      expect(boardFetch).toHaveBeenCalled();

      // A fresh observer finds no cached error to serve, so it fetches even
      // though refetchOnMount is off.
      const fetchFn = vi.fn(async () => ({ items: ["fresh"] }));
      const remount = new QueryObserver(realClient, {
        queryKey: boardKey,
        queryFn: fetchFn,
        refetchOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
        retry: false,
      });
      const unsubscribeRemount = remount.subscribe(() => {});
      await waitFor(() =>
        expect(remount.getCurrentResult().data).toEqual({ items: ["fresh"] }),
      );
      expect(fetchFn).toHaveBeenCalledTimes(1);
      unsubscribeRemount();
    } finally {
      onlineManager.setOnline(true);
      realClient.unmount();
    }
  });
});
