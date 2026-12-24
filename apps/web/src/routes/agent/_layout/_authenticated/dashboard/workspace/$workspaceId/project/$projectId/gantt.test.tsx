import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultAgentTerm } from "@/lib/i18n/agent-translation";
import { translate } from "@/test/en-translation";
import { headingLevels } from "@/test/headings";
import type Task from "@/types/task";
import { Route } from "./gantt";

// jsdom does not implement either of these; the component relies on both to
// center the timeline on "today".
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

const routeState = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  listeners: new Set<() => void>(),
}));

// A plain mutable object rather than a per-test vi.fn() mock: the Gantt
// project selector swaps `projectId` on the same route (no remount), so
// tests that exercise that need to change what `useParams` returns between
// renders of the *same* render() call, which a fresh mockReturnValue can't
// do retroactively.
const routeParams = { workspaceId: "workspace-1", projectId: "project-1" };

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    ...(options as Record<string, unknown>),
    useParams: () => routeParams,
    useSearch: () =>
      useSyncExternalStore(
        (listener: () => void) => {
          routeState.listeners.add(listener);
          return () => routeState.listeners.delete(listener);
        },
        () => routeState.search,
      ),
  }),
  useNavigate:
    () =>
    (options: {
      search?:
        | Record<string, unknown>
        | ((previous: Record<string, unknown>) => Record<string, unknown>);
      replace?: boolean;
    }) => {
      const nextSearch =
        typeof options.search === "function"
          ? options.search(routeState.search)
          : (options.search ?? {});
      routeState.search = nextSearch;
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(nextSearch)) {
        if (typeof value === "string") params.set(key, value);
        else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === "string") params.append(key, item);
          }
        }
      }
      const suffix = params.toString();
      const method = options.replace ? "replaceState" : "pushState";
      window.history[method](
        {},
        "",
        `${window.location.pathname}${suffix ? `?${suffix}` : ""}`,
      );
      for (const listener of routeState.listeners) listener();
    },
}));

// P5: the timeline reads the resolved feature flags (module grouping) and, only when asked,
// the module list and the dependency edges. `agile` holds what those queries return.
const agile = vi.hoisted(() => ({
  modules: false,
  moduleList: [] as Array<{ id: string; name: string }>,
  edges: [] as Array<{
    id: string;
    type: "blocks" | "precedes";
    sourceKey: string;
    targetKey: string;
  }>,
  queryKeys: [] as unknown[][],
  milestones: { data: [] } as Record<string, unknown>,
}));
vi.mock("@/hooks/queries/agile/use-agile-features", () => ({
  default: () => ({
    features: { cycles: false, modules: agile.modules, estimates: false },
    isLoading: false,
  }),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQuery: (options: { queryKey: unknown[]; enabled?: boolean }) => {
      if (options.enabled !== false) agile.queryKeys.push(options.queryKey);
      if (options.enabled === false) return { data: undefined };
      if (options.queryKey[1] === "modules")
        return { data: { data: agile.moduleList } };
      if (options.queryKey[1] === "dependencies") return { data: agile.edges };
      if (options.queryKey.includes("milestones")) return agile.milestones;
      return { data: undefined };
    },
  };
});

const useGetTasks = vi.fn();
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => "UTC",
}));
vi.mock("@/hooks/queries/work-item/use-schedule-project", () => ({
  useScheduleProject: (projectId: string) => useGetTasks(projectId),
}));

vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return { ...actual, useIsMobile: () => false };
});

vi.mock("@/store/user-preferences", () => ({
  useUserPreferencesStore: (
    selector: (state: { weekStartsOn: number }) => unknown,
  ) => selector({ weekStartsOn: 0 }),
}));

const viewFeature = vi.hoisted(() => ({
  enabled: true as boolean | undefined,
}));
// The real off state renders; only its permission read is stubbed (feature-off.test.tsx covers it).
vi.mock("@/components/agile/use-can-manage-project-features", () => ({
  useCanManageProjectFeaturesById: () => false,
}));
vi.mock("@/hooks/queries/feature-flag/use-project-pages-feature", () => ({
  useProjectFeatureState: () => viewFeature.enabled,
}));
vi.mock("@/components/common/project-layout", () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/work-item/work-item-side-pane", () => ({
  default: () => null,
}));

// The lazy selection switch needs a query client and the capability queries; these tests are
// about the timeline, and an async test would otherwise let that chunk load and fail.
vi.mock("@/components/work-item/work-item-selection-toggle", () => ({
  default: () => null,
}));

vi.mock("@/components/page-title", () => ({
  default: () => null,
}));

vi.mock("@/components/gantt/canonical-gantt-task-bar", () => ({
  CanonicalGanttTaskBar: ({ task }: { task: { title: string } }) => (
    <div>{task.title}</div>
  ),
}));

// Resolves against the real en-US bundle, so the assertions fail if the
// jumpToToday key (or its interpolated siblings) stops matching what the
// component actually requests.
vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  // `useTranslation("agile")` keys (the off state's) resolve in their own namespace.
  useTranslation: (defaultNamespace?: string) => ({
    t: (key: string, options?: Record<string, unknown>) => {
      return translate(
        defaultNamespace && !key.includes(":")
          ? `${defaultNamespace}:${key}`
          : key,
        options,
      );
    },
  }),
}));

const agentWorkItems = getDefaultAgentTerm(undefined, "work_item", 2);
const agentEpic = getDefaultAgentTerm(undefined, "epic", 1);
const agentModule = getDefaultAgentTerm(undefined, "module", 1);

const GanttRoute = (Route as unknown as { component: ComponentType }).component;

type TestScheduleTask = Task & {
  epic: { id: string; key: string; title: string } | null;
  epicAvailable: boolean;
};

function makeTask(overrides: Partial<TestScheduleTask>): TestScheduleTask {
  return {
    id: "task-1",
    title: "Task",
    number: 1,
    description: null,
    status: "in-progress",
    priority: null,
    startDate: null,
    dueDate: null,
    position: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    version: 1,
    userId: null,
    assigneeId: null,
    assigneeName: null,
    projectId: "project-1",
    epic: null,
    epicAvailable: true,
    ...overrides,
  };
}

function mockProjectWithTask(
  task: Task,
  overrides: { id?: string; name?: string } = {},
) {
  useGetTasks.mockReturnValue({
    data: {
      id: overrides.id ?? "project-1",
      name: overrides.name ?? "Roadmap",
      slug: "RM",
      columns: [{ id: "col-1", name: "In Progress", tasks: [task] }],
      plannedTasks: [],
      archivedTasks: [],
    },
  });
}

beforeEach(() => {
  // Fixed "today" so the timeline range and isToday() checks are
  // deterministic regardless of when the suite runs.
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 31));
  window.history.replaceState({}, "", "/gantt");
  routeState.search = {};
  agile.modules = false;
  agile.moduleList = [];
  agile.edges = [];
  agile.queryKeys = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  scrollIntoView.mockClear();
  useGetTasks.mockReset();
  routeParams.projectId = "project-1";
  window.removeEventListener("popstate", syncRouteSearchFromUrl);
  window.history.replaceState({}, "", "/");
  routeState.search = {};
});

function syncRouteSearchFromUrl() {
  const params = new URLSearchParams(window.location.search);
  routeState.search = {
    ...(params.get("q") ? { q: params.get("q") } : {}),
    ...(params.get("status") ? { status: params.getAll("status") } : {}),
    ...(params.get("sort") ? { sort: params.get("sort") } : {}),
  };
  for (const listener of routeState.listeners) listener();
}

describe("timeline feature flag (P4R1-M2)", () => {
  it("shows the feature-off state instead of the view while the flag is off", () => {
    viewFeature.enabled = false;
    try {
      render(<GanttRoute />);
      expect(screen.getByTestId("feature-off-timeline")).toBeInTheDocument();
      // The project shell has no h1, so the off state is the page's one h1.
      expect(headingLevels()).toEqual([1]);
    } finally {
      viewFeature.enabled = true;
    }
  });
});

describe("Gantt jump-to-today", () => {
  it("centers a new project after a search stops hiding its timeline", () => {
    mockProjectWithTask(
      makeTask({
        title: "First task",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );
    const { rerender } = render(<GanttRoute />);
    const search = screen.getByPlaceholderText("Search scheduled tickets...");
    fireEvent.change(search, { target: { value: "no match" } });
    routeParams.projectId = "project-2";
    mockProjectWithTask(
      makeTask({
        title: "Second task",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
      { id: "project-2" },
    );
    rerender(<GanttRoute />);

    fireEvent.change(search, { target: { value: "" } });

    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith(
      expect.objectContaining({ behavior: "auto", inline: "center" }),
    );
  });
  it("disables the button and never auto-scrolls when no task falls near today", () => {
    mockProjectWithTask(
      makeTask({
        id: "past-task",
        title: "Old milestone",
        startDate: "2026-05-01",
        dueDate: "2026-05-03",
      }),
    );

    render(<GanttRoute />);

    const button = screen.getByRole("button", { name: "Jump to today" });
    expect(button).toBeDisabled();
    expect(scrollIntoView).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("auto-centers on today and re-centers on demand when today is in range", () => {
    mockProjectWithTask(
      makeTask({
        id: "current-task",
        title: "Ongoing work",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);

    // The mount-time effect scrolls today's column into view without
    // animating, so it doesn't fight the user for scroll position on load.
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenLastCalledWith(
      expect.objectContaining({ behavior: "auto", inline: "center" }),
    );

    const button = screen.getByRole("button", { name: "Jump to today" });
    expect(button).not.toBeDisabled();

    fireEvent.click(button);

    // A manual click animates instead, so its intent reads as a deliberate
    // jump rather than the page settling into place.
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith(
      expect.objectContaining({ behavior: "smooth", inline: "center" }),
    );
  });

  it("re-arms auto-centering after switching to a different project on the same route", () => {
    mockProjectWithTask(
      makeTask({
        id: "current-task",
        title: "Ongoing work",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    const { rerender } = render(<GanttRoute />);

    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // The in-page Gantt project selector changes `projectId` without
    // unmounting this route component, so a fresh task near today on the
    // newly selected project must still trigger the mount-time auto-center —
    // the one-time guard from the previous project shouldn't carry over.
    routeParams.projectId = "project-2";
    mockProjectWithTask(
      makeTask({
        id: "other-project-task",
        title: "Other project's work",
        startDate: "2026-08-30",
        dueDate: "2026-09-03",
      }),
      { id: "project-2", name: "Other roadmap" },
    );

    rerender(<GanttRoute />);

    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith(
      expect.objectContaining({ behavior: "auto", inline: "center" }),
    );
  });

  it("disables the button once a search filters out every task, even with today in range", () => {
    mockProjectWithTask(
      makeTask({
        id: "current-task",
        title: "Ongoing work",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);

    const button = screen.getByRole("button", { name: "Jump to today" });
    expect(button).not.toBeDisabled();

    // The search narrows the *visible* timeline down to nothing, even though
    // today is still within the unfiltered project's date range — the button
    // has nothing left to scroll to and must reflect that.
    fireEvent.change(
      screen.getByPlaceholderText("Search scheduled tickets..."),
      {
        target: { value: "no such task" },
      },
    );

    expect(window.location.search).toBe("?q=no+such+task");
    expect(
      screen.getByPlaceholderText("Search scheduled tickets..."),
    ).toHaveValue("no such task");
    expect(
      screen.getByText(`No scheduled ${agentWorkItems} match "no such task"`),
    ).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it("shows and clears a deep-linked search while retaining other URL filters", () => {
    window.history.replaceState({}, "", "/gantt?status=todo&q=no+such+task");
    routeState.search = { status: ["todo"], q: "no such task" };
    mockProjectWithTask(
      makeTask({
        title: "Ongoing work",
        status: "todo",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);

    const search = screen.getByPlaceholderText("Search scheduled tickets...");
    expect(search).toHaveValue("no such task");
    expect(
      screen.getByText(`No scheduled ${agentWorkItems} match "no such task"`),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));

    expect(window.location.search).toBe("?status=todo");
    expect(search).toHaveValue("");
    expect(screen.getAllByText("Ongoing work").length).toBeGreaterThan(0);
  });

  it("replaces search keystrokes and restores the meaningful URL state with Back and Forward", async () => {
    vi.useRealTimers();
    window.history.replaceState({}, "", "/gantt?status=todo");
    window.history.pushState({}, "", "/gantt?status=todo&sort=priority");
    routeState.search = { status: ["todo"], sort: "priority" };
    window.addEventListener("popstate", syncRouteSearchFromUrl);
    mockProjectWithTask(
      makeTask({
        title: "Ongoing work",
        status: "todo",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);
    const search = screen.getByPlaceholderText("Search scheduled tickets...");
    fireEvent.change(search, { target: { value: "no such task" } });

    const typedSearch = new URLSearchParams(window.location.search);
    expect(typedSearch.get("status")).toBe("todo");
    expect(typedSearch.get("sort")).toBe("priority");
    expect(typedSearch.get("q")).toBe("no such task");
    expect(search).toHaveValue("no such task");

    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(window.location.search).toBe("?status=todo"));
    expect(search).toHaveValue("");
    expect(screen.getAllByText("Ongoing work").length).toBeGreaterThan(0);

    await act(async () => {
      window.history.forward();
    });
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("q")).toBe(
        "no such task",
      ),
    );
    expect(search).toHaveValue("no such task");
  });

  it("keeps Gantt's prior status-text search behavior", () => {
    window.history.replaceState({}, "", "/gantt?q=todo");
    routeState.search = { q: "todo" };
    mockProjectWithTask(
      makeTask({
        title: "Unrelated title",
        status: "todo",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);

    expect(
      screen.getByPlaceholderText("Search scheduled tickets..."),
    ).toHaveValue("todo");
    expect(screen.getAllByText("Unrelated title").length).toBeGreaterThan(0);
  });

  it("insets scroll-alignment by the task rail's width so a scrollIntoView center lands in the visible timeline", () => {
    mockProjectWithTask(
      makeTask({
        id: "current-task",
        title: "Ongoing work",
        startDate: "2026-08-28",
        dueDate: "2026-09-02",
      }),
    );

    render(<GanttRoute />);

    // The task rail renders at a fixed 20rem on desktop (see the `left`
    // offset used by the timeline track below it); scroll-padding has to
    // match that exactly, or "centering" on today still lands it partway
    // under the rail.
    //
    // Asserted against the raw inline style rather than via `toHaveStyle`:
    // jsdom resolves `getComputedStyle()` rem units to pixels (assuming the
    // default 16px root), which would make a "20rem" expectation compare
    // against a computed "320px" and fail regardless of whether the
    // component is correct.
    const container = screen.getByTestId("gantt-scroll-container");
    expect(container.style.scrollPaddingLeft).toBe("20rem");
  });
});

describe("Gantt loading, error, empty and filter states (VW-7, VW-34)", () => {
  it("shows a row skeleton while the schedule loads, not the empty state", () => {
    useGetTasks.mockReturnValue({ data: undefined, isLoading: true });
    render(<GanttRoute />);

    expect(screen.getByTestId("gantt-loading")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.queryByTestId("gantt-empty")).not.toBeInTheDocument();
  });

  it("shows an error alert with a working retry when the load fails", () => {
    const refetch = vi.fn();
    useGetTasks.mockReturnValue({ data: undefined, isError: true, refetch });
    render(<GanttRoute />);

    expect(screen.getByTestId("gantt-error")).toBeInTheDocument();
    expect(screen.queryByTestId("gantt-empty")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("reports a failed milestone request instead of an empty schedule", () => {
    const refetch = vi.fn();
    agile.milestones = { data: undefined, isError: true, refetch };
    try {
      useGetTasks.mockReturnValue({
        data: {
          id: "project-1",
          name: "Roadmap",
          slug: "RM",
          columns: [],
          plannedTasks: [],
          archivedTasks: [],
        },
      });
      render(<GanttRoute />);
      expect(screen.queryByTestId("gantt-empty")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(refetch).toHaveBeenCalledTimes(1);
    } finally {
      agile.milestones = { data: [] };
    }
  });

  it("shows the plain empty state for a project with nothing scheduled", () => {
    useGetTasks.mockReturnValue({
      data: {
        id: "project-1",
        name: "Roadmap",
        slug: "RM",
        columns: [],
        plannedTasks: [],
        archivedTasks: [],
      },
    });
    render(<GanttRoute />);

    expect(screen.getByTestId("gantt-empty")).toHaveTextContent(
      `No scheduled ${agentWorkItems}`,
    );
    expect(
      screen.queryByTestId("schedule-filter-chips"),
    ).not.toBeInTheDocument();
  });

  it("says the view is filtered, with a removable chip, when the URL filter matches nothing", () => {
    routeState.search = { filter: "priority:high" };
    useGetTasks.mockReturnValue({
      data: {
        id: "project-1",
        name: "Roadmap",
        slug: "RM",
        columns: [],
        plannedTasks: [],
        archivedTasks: [],
      },
    });
    render(<GanttRoute />);

    expect(screen.getByTestId("gantt-empty")).toHaveTextContent(
      `No ${agentWorkItems} match this filter`,
    );
    expect(screen.getByTestId("schedule-filter-chips")).toHaveTextContent(
      "Priority",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Remove Priority filter" }),
    );
    expect(routeState.search).not.toHaveProperty("filter");
  });
});

describe("Gantt grouping (VW-27, VW-1)", () => {
  function mockAssignedTasks() {
    useGetTasks.mockReturnValue({
      data: {
        id: "project-1",
        name: "Roadmap",
        slug: "RM",
        columns: [
          {
            id: "col-1",
            name: "In Progress",
            tasks: [
              makeTask({
                id: "t-1",
                title: "Bo task",
                number: 1,
                assigneeId: "p-bo",
                assigneeName: "Bo",
                startDate: "2026-08-28",
                dueDate: "2026-09-02",
              }),
              makeTask({
                id: "t-2",
                title: "Loose task",
                number: 2,
                startDate: "2026-08-29",
                dueDate: "2026-09-03",
              }),
              makeTask({
                id: "t-3",
                title: "Ann task",
                number: 3,
                assigneeId: "p-ann",
                assigneeName: "Ann",
                startDate: "2026-08-30",
                dueDate: "2026-09-04",
              }),
            ],
          },
        ],
        plannedTasks: [],
        archivedTasks: [],
      },
    });
  }

  it("shows no group headings by default", () => {
    mockAssignedTasks();
    render(<GanttRoute />);
    expect(screen.queryAllByTestId("gantt-group-row")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Group" })).toBeInTheDocument();
  });

  it("groups the bars by assignee from the URL, unassigned last", () => {
    routeState.search = { group: "assignee" };
    mockAssignedTasks();
    render(<GanttRoute />);
    const headings = screen
      .getAllByTestId("gantt-group-row")
      .map((row) => row.querySelector("h2")?.textContent);
    expect(headings).toEqual(["Ann", "Bo", "Unassigned"]);
    expect(
      screen.getByRole("button", { name: "Assignee" }),
    ).toBeInTheDocument();
  });

  it("groups by the server-resolved epic, keeps None last, and exposes unavailable ancestry", () => {
    routeState.search = { group: "epic" };
    useGetTasks.mockReturnValue({
      data: {
        id: "project-1",
        name: "Roadmap",
        slug: "RM",
        columns: [
          {
            id: "col-1",
            name: "In Progress",
            tasks: [
              makeTask({
                id: "RM-1",
                title: "Epic root",
                number: 1,
                epic: { id: "epic-1", key: "RM-1", title: "Launch" },
                epicAvailable: true,
                startDate: "2026-08-28",
                dueDate: "2026-09-02",
              }),
              makeTask({
                id: "RM-2",
                title: "Child",
                number: 2,
                epic: { id: "epic-1", key: "RM-1", title: "Launch" },
                epicAvailable: true,
                startDate: "2026-08-29",
                dueDate: "2026-09-03",
              }),
              makeTask({
                id: "RM-3",
                title: "Hidden ancestor",
                number: 3,
                epic: null,
                epicAvailable: false,
                startDate: "2026-08-30",
                dueDate: "2026-09-04",
              }),
              makeTask({
                id: "RM-4",
                title: "No epic",
                number: 4,
                epic: null,
                epicAvailable: true,
                startDate: "2026-08-31",
                dueDate: "2026-09-05",
              }),
            ],
          },
        ],
        plannedTasks: [],
        archivedTasks: [],
      },
    });
    render(<GanttRoute />);
    const headings = screen
      .getAllByTestId("gantt-group-row")
      .map((row) => row.querySelector("h2")?.textContent);
    expect(headings).toEqual([
      "Launch",
      `Unavailable ${agentEpic}`,
      `No ${agentEpic}`,
    ]);
    expect(screen.getAllByText("Epic root")).toHaveLength(2);
    expect(screen.getAllByText("Child")).toHaveLength(2);
    expect(screen.getAllByText("Hidden ancestor")).toHaveLength(2);
  });

  it("writes the grouping to the URL and removes it again when set back to none", async () => {
    // The menu opens asynchronously, which the faked clock would never advance.
    vi.useRealTimers();
    mockAssignedTasks();
    render(<GanttRoute />);
    fireEvent.click(screen.getByRole("button", { name: "Group" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Assignee" }));
    expect(routeState.search).toMatchObject({ group: "assignee" });
    fireEvent.click(screen.getByRole("button", { name: "Assignee" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "None" }));
    expect(routeState.search).not.toHaveProperty("group");
  });
});

describe("Gantt module grouping and dependency arrows (VW-27, VW-28)", () => {
  function mockModuleTasks() {
    useGetTasks.mockReturnValue({
      data: {
        id: "project-1",
        name: "Roadmap",
        slug: "RM",
        columns: [
          {
            id: "col-1",
            name: "In Progress",
            tasks: [
              makeTask({
                id: "RM-1",
                title: "First",
                number: 1,
                moduleId: "m-checkout",
                startDate: "2026-08-28",
                dueDate: "2026-09-02",
              }),
              makeTask({
                id: "RM-2",
                title: "Loose",
                number: 2,
                startDate: "2026-08-29",
                dueDate: "2026-09-03",
              }),
            ],
          },
        ],
        plannedTasks: [],
        archivedTasks: [],
      },
    });
  }

  it("groups by module when feature.modules is on, with the no-module bucket last", () => {
    agile.modules = true;
    agile.moduleList = [{ id: "m-checkout", name: "Checkout" }];
    routeState.search = { group: "module" };
    mockModuleTasks();
    render(<GanttRoute />);
    const headings = screen
      .getAllByTestId("gantt-group-row")
      .map((row) => row.querySelector("h2")?.textContent);
    expect(headings).toEqual(["Checkout", `No ${agentModule}`]);
  });

  it("ignores group=module when the modules feature is off", () => {
    agile.modules = false;
    routeState.search = { group: "module" };
    mockModuleTasks();
    render(<GanttRoute />);
    expect(screen.queryAllByTestId("gantt-group-row")).toHaveLength(0);
  });

  it("does not load or draw dependencies by default", () => {
    mockModuleTasks();
    render(<GanttRoute />);
    expect(agile.queryKeys.some((key) => key[1] === "dependencies")).toBe(
      false,
    );
    expect(screen.queryByTestId("gantt-dependency-arrows")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Dependencies" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("loads the edges when deps=1 and the toggle is pressed", () => {
    routeState.search = { deps: "1" };
    agile.edges = [
      { id: "e1", type: "blocks", sourceKey: "RM-1", targetKey: "RM-2" },
    ];
    mockModuleTasks();
    render(<GanttRoute />);
    expect(agile.queryKeys.some((key) => key[1] === "dependencies")).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Dependencies" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("writes deps=1 to the URL and removes it again", () => {
    mockModuleTasks();
    render(<GanttRoute />);
    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    expect(routeState.search).toMatchObject({ deps: "1" });
    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    expect(routeState.search).not.toHaveProperty("deps");
  });
});
