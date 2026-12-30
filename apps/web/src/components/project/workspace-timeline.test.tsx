import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceTimelineResponse } from "@/fetchers/work-item/get-workspace-timeline";
import { HttpError } from "@/lib/http-error";
import WorkspaceTimeline, {
  computeProjectLaneSummary,
  computeTargetScrollLeft,
  getWorkspaceTimelineBarPosition,
} from "./workspace-timeline";

const state = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  enabled: true,
  queryKey: [] as string[],
  featureOn: true,
  featuresHasData: true,
  featuresLoading: false,
  featuresError: false,
  workspace: { id: "workspace-1" } as { id: string } | undefined,
  workspaceLoading: false,
  workspaceFailed: false,
  refetchWorkspace: vi.fn(),
  timeZone: "UTC",
}));
vi.mock("@tanstack/react-query", () => ({
  useInfiniteQuery: (options: { enabled: boolean; queryKey: string[] }) => {
    state.enabled = options.enabled;
    state.queryKey = options.queryKey;
    return state.query;
  },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    ...props
  }: PropsWithChildren<Record<string, unknown>>) => (
    <a
      {...props}
      href={
        params && typeof params === "object" && "key" in params
          ? `/agent/work-items/${String(params.key)}`
          : String(to)
      }
    >
      {children}
    </a>
  ),
}));
vi.mock("@/hooks/queries/feature-flag/use-workspace-features", () => ({
  default: () => ({
    hasData: state.featuresHasData,
    isLoading: state.featuresLoading,
    isError: state.featuresError,
    refetch: vi.fn(),
    isOn: () => state.featureOn,
  }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({
    data: state.workspace,
    isLoading: state.workspaceLoading,
    isError: state.workspaceFailed,
    refetch: state.refetchWorkspace,
  }),
}));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => state.timeZone,
}));
vi.mock("@/fetchers/work-item/get-workspace-timeline", () => ({
  getWorkspaceTimeline: vi.fn(),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      key === "tasksExtra:gantt.outsideRange"
        ? `${options?.count ?? 0} items outside range`
        : key,
  }),
}));

const item = {
  id: "item-1",
  key: "ENG-1",
  title: "Plan",
  projectId: "project-1",
  projectKey: "ENG",
  projectName: "Engineering",
  stateId: "state-1",
  stateGroup: "started",
  stateColor: null,
  startDate: "2026-01-01",
  dueDate: "2026-01-02",
  assigneeId: null,
  assigneeName: null,
};
const milestone = {
  id: "milestone-1",
  projectId: "project-1",
  projectKey: "ENG",
  projectName: "Engineering",
  name: "Launch",
  date: "2026-01-15T00:00:00.000Z",
};
const page = (
  items: WorkspaceTimelineResponse["items"],
  nextCursor: string | null = null,
): WorkspaceTimelineResponse => ({
  items,
  milestones: [milestone],
  milestonesTruncated: false,
  nextCursor,
  outsideRangeCount: 2,
  undatedCount: 0,
});
const query = (
  pages: WorkspaceTimelineResponse[],
  extra: Record<string, unknown> = {},
) => ({
  data: { pages },
  isLoading: false,
  isError: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
  ...extra,
});
beforeEach(() => {
  state.featureOn = true;
  state.featuresHasData = true;
  state.featuresLoading = false;
  state.featuresError = false;
  state.workspace = { id: "workspace-1" };
  state.workspaceLoading = false;
  state.workspaceFailed = false;
  state.timeZone = "UTC";
  state.query = query([page([item])]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("workspace timeline", () => {
  it("normalizes ISO timestamps and guards malformed dates", () => {
    expect(
      getWorkspaceTimelineBarPosition(
        "2026-01-11T00:00:00.000Z",
        "2026-01-21T00:00:00.000Z",
        "2026-01-01",
        "2026-01-31",
      ).left,
    ).not.toContain("NaN");
    expect(
      getWorkspaceTimelineBarPosition(null, null, "bad", "bad").width,
    ).not.toContain("NaN");
  });
  it("renders collapsible project lanes, milestones, links and semantic state styling", () => {
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.getByText("Engineering")).toBeInTheDocument();
    expect(screen.getByText("◆ Launch · Jan 15")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^ENG-1 · Plan/ })).toHaveAttribute(
      "href",
      "/agent/work-items/ENG-1",
    );
    expect(
      screen.getByRole("link", { name: "tasksExtra:gantt.outsideRangeList" }),
    ).toHaveAttribute("href", "/agent/all-tasks");
    expect(document.querySelector(".bg-info\\/15")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Engineering/ }));
    expect(
      screen.queryByRole("link", { name: /^ENG-1 · Plan/ }),
    ).not.toBeInTheDocument();
  });
  it("shows a dated axis with a today marker and widens the track for weeks", () => {
    const { rerender } = render(
      <WorkspaceTimeline scale="months" onScaleChange={vi.fn()} />,
    );
    const axis = () => screen.getByTestId("workspace-timeline-axis");
    expect(axis().children.length).toBeGreaterThanOrEqual(36);
    expect(axis().firstElementChild?.textContent).toMatch(/^\w{3} \D?\d{2}$/);
    expect(screen.getByTestId("workspace-timeline-today")).toBeInTheDocument();
    const monthsWidth = Number.parseFloat(axis().style.width);
    rerender(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(axis().children.length).toBeGreaterThan(150);
    expect(Number.parseFloat(axis().style.width)).toBeGreaterThan(monthsWidth);
  });
  it("names the dates and state of a row for assistive technology", () => {
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.getByRole("link", {
        name: "ENG-1 · Plan, Jan 1 – Jan 2, tasksExtra:calendar.stateOpen",
      }),
    ).toBeInTheDocument();
  });
  it("never requests more than 36 months at the end of a month", () => {
    vi.useFakeTimers({ now: new Date(2026, 7, 31, 12) });
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(state.queryKey.slice(2)).toEqual([
      "2025-02-28",
      "2028-02-28",
      "UTC",
    ]);
  });
  it("says when the milestone list was capped", () => {
    state.query = query([{ ...page([item]), milestonesTruncated: true }]);
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.getByText("tasksExtra:gantt.milestonesTruncated"),
    ).toBeInTheDocument();
  });
  it("keeps a lane for a project that only has milestones in range", () => {
    state.query = query([page([])]);
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.getByText("Engineering")).toBeInTheDocument();
    expect(
      screen.queryByTestId("workspace-timeline-empty"),
    ).not.toBeInTheDocument();
  });
  it("exposes weeks and months scale changes", () => {
    const onScaleChange = vi.fn();
    render(<WorkspaceTimeline scale="weeks" onScaleChange={onScaleChange} />);
    fireEvent.click(
      screen.getByRole("button", { name: "tasksExtra:gantt.scale.months" }),
    );
    expect(onScaleChange).toHaveBeenCalledWith("months");
    cleanup();
    render(<WorkspaceTimeline scale="months" onScaleChange={onScaleChange} />);
    fireEvent.click(
      screen.getByRole("button", { name: "tasksExtra:gantt.scale.weeks" }),
    );
    expect(onScaleChange).toHaveBeenCalledWith("weeks");
  });
  it("keeps loaded rows when loading another page fails and retries only that page", () => {
    const fetchNextPage = vi.fn();
    const refetch = vi.fn();
    state.query = query([page([item], "next")], {
      hasNextPage: true,
      isError: true,
      isFetchNextPageError: true,
      fetchNextPage,
      refetch,
    });
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.getByRole("link", { name: /^ENG-1 · Plan/ }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.retry" }),
    );
    expect(fetchNextPage).toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "workItems:list.loadMore" }),
    ).toBeInTheDocument();
  });
  it("reloads from the first page when the next-page cursor is refused", () => {
    const fetchNextPage = vi.fn();
    const refetch = vi.fn();
    state.query = query([page([item], "next")], {
      hasNextPage: true,
      isError: true,
      isFetchNextPageError: true,
      error: new HttpError(400, "cursor"),
      fetchNextPage,
      refetch,
    });
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.retry" }),
    );
    expect(refetch).toHaveBeenCalled();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });
  it("draws both days when the projected due day precedes the start day", () => {
    // Start 2 January, due 1 January in Los Angeles; each window edge and the middle.
    for (const [from, to] of [
      ["2025-12-31", "2026-01-01"],
      ["2026-01-02", "2026-01-03"],
      ["2025-12-31", "2026-01-03"],
    ]) {
      expect(
        getWorkspaceTimelineBarPosition(
          "2026-01-02T00:00:00.000Z",
          "2026-01-02T01:00:00.000Z",
          from as string,
          to as string,
          "America/Los_Angeles",
        ),
      ).toEqual(
        getWorkspaceTimelineBarPosition(
          "2026-01-01",
          "2026-01-02",
          from as string,
          to as string,
        ),
      );
    }
  });
  it("deduplicates items and milestones across pages and loads more", () => {
    const fetchNextPage = vi.fn();
    state.query = query([page([item], "next"), page([item], null)], {
      hasNextPage: true,
      fetchNextPage,
    });
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.getAllByRole("link", { name: /^ENG-1 · Plan/ })).toHaveLength(
      1,
    );
    expect(screen.getAllByText("◆ Launch · Jan 15")).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", { name: "workItems:list.loadMore" }),
    );
    expect(fetchNextPage).toHaveBeenCalled();
  });
  it("renders loading UI while workspace is pending instead of an error alert", () => {
    state.workspace = undefined;
    state.workspaceLoading = true;
    state.featuresHasData = false;
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("common:pageLoading")).toBeInTheDocument();
  });
  it("offers a workspace retry when the workspace itself cannot load", () => {
    state.workspace = undefined;
    state.workspaceFailed = true;
    state.featuresHasData = false;
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.queryByTestId("workspace-timeline-empty"),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.retry" }),
    );
    expect(state.refetchWorkspace).toHaveBeenCalled();
  });
  it("shows the due day of the instance time zone", () => {
    state.timeZone = "Asia/Yangon";
    state.query = query([
      page([{ ...item, startDate: null, dueDate: "2026-12-01T22:00:00.000Z" }]),
    ]);
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.getByRole("link", {
        name: "ENG-1 · Plan, Dec 2, tasksExtra:calendar.stateOpen",
      }),
    ).toBeInTheDocument();
    expect(
      getWorkspaceTimelineBarPosition(
        null,
        "2026-12-01T22:00:00.000Z",
        "2026-12-02",
        "2026-12-31",
        "Asia/Yangon",
      ),
    ).toMatchObject({ left: "0%" });
  });
  it("gives milestones on the same day separate lines", () => {
    state.query = query([
      {
        ...page([item]),
        milestones: [milestone, { ...milestone, id: "m2", name: "Freeze" }],
      },
    ]);
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.getByText("◆ Launch · Jan 15").style.top).not.toBe(
      screen.getByText("◆ Freeze · Jan 15").style.top,
    );
  });
  it("disables the query and shows feature-off when timeline is off", () => {
    state.featureOn = false;
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(state.enabled).toBe(false);
    expect(
      screen.getByTestId("feature-off-workspaceTimeline"),
    ).toBeInTheDocument();
  });
  it("shows initial error retry and empty state", () => {
    const refetch = vi.fn();
    state.query = query([], { isError: true, refetch });
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.retry" }),
    );
    expect(refetch).toHaveBeenCalled();
    state.query = query([{ ...page([]), milestones: [] }]);
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(screen.getByTestId("workspace-timeline-empty")).toBeInTheDocument();
  });
  it("renders sticky date and project headers inside a single 2D scroll owner", () => {
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    const scroller = screen.getByTestId("workspace-timeline-scroll");
    expect(scroller).toHaveAttribute("data-scroll-owner", "virtualized");
    expect(scroller.className).toContain("overflow-auto");
    const axis = screen.getByTestId("workspace-timeline-axis");
    expect(axis.parentElement?.className).toContain("sticky top-0");
    const header = screen.getByTestId("workspace-timeline-project-header-ENG");
    expect(header.className).toContain("sticky top-8");
  });
  it("shows a project summary bar and milestone marker when a project is collapsed", () => {
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    expect(
      screen.getByTestId("workspace-timeline-project-span-ENG"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("workspace-timeline-project-bar-ENG"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Engineering/ }));
    expect(
      screen.queryByRole("link", { name: /^ENG-1 · Plan/ }),
    ).not.toBeInTheDocument();
    const summaryBar = screen.getByTestId("workspace-timeline-project-bar-ENG");
    expect(summaryBar).toHaveAttribute("title", "Engineering · Jan 1 – Jan 15");
    expect(
      screen.getByTestId("workspace-timeline-project-milestone-milestone-1"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("workspace-timeline-project-span-ENG"),
    ).not.toBeInTheDocument();
  });
  it("computes project lane summaries across states, timezones, and milestone-only lanes", () => {
    expect(computeProjectLaneSummary([], [])).toBeNull();
    expect(
      computeProjectLaneSummary(
        [
          {
            ...item,
            id: "a",
            stateGroup: "completed",
            startDate: "2026-01-01",
            dueDate: "2026-01-05",
          },
          {
            ...item,
            id: "b",
            stateGroup: "started",
            startDate: "2026-01-03",
            dueDate: "2026-01-09T22:00:00.000Z",
          },
          {
            ...item,
            id: "c",
            stateGroup: "cancelled",
            startDate: "2026-01-02",
            dueDate: "2026-01-04",
          },
        ],
        [milestone],
        "Asia/Yangon",
      ),
    ).toEqual({
      startDay: "2026-01-01",
      endDay: "2026-01-15",
      totalCount: 3,
      completedCount: 1,
      cancelledCount: 1,
      stateKind: "open",
      progressPct: 50,
    });
    expect(computeProjectLaneSummary([], [milestone])).toEqual({
      startDay: "2026-01-15",
      endDay: "2026-01-15",
      totalCount: 0,
      completedCount: 0,
      cancelledCount: 0,
      stateKind: "open",
      progressPct: 0,
    });
  });
  it("clamps horizontal target scroll positions for center and start alignment", () => {
    expect(
      computeTargetScrollLeft({
        scrollerWidth: 1000,
        railWidth: 200,
        trackWidth: 4000,
        targetPct: 50,
        align: "center",
      }),
    ).toBe(1600);
    expect(
      computeTargetScrollLeft({
        scrollerWidth: 1000,
        railWidth: 200,
        trackWidth: 4000,
        targetPct: 0,
        align: "start",
      }),
    ).toBe(0);
    expect(
      computeTargetScrollLeft({
        scrollerWidth: 1000,
        railWidth: 200,
        trackWidth: 4000,
        targetPct: 100,
        align: "center",
      }),
    ).toBe(3200);
  });
  it("renders a jump to today action that recenters the horizontal scroller", () => {
    render(<WorkspaceTimeline scale="weeks" onScaleChange={vi.fn()} />);
    const scroller = screen.getByTestId("workspace-timeline-scroll");
    const axis = screen.getByTestId("workspace-timeline-axis");
    Object.defineProperty(scroller, "clientWidth", { value: 1200 });
    Object.defineProperty(scroller, "scrollWidth", { value: 5256 });
    Object.defineProperty(axis, "offsetWidth", { value: 5000 });
    scroller.scrollLeft = 0;
    fireEvent.click(
      screen.getByRole("button", { name: "tasksExtra:gantt.jumpToToday" }),
    );
    expect(scroller.scrollLeft).toBeGreaterThan(0);
  });
});
