import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/test/en-translation";
import {
  boardColumnStorageKey,
  DEFAULT_BOARD_COLUMN_WIDTH,
  MAX_BOARD_COLUMN_WIDTH,
  MIN_BOARD_COLUMN_WIDTH,
} from "./board-column-resize";
import WorkItemBoard from "./work-item-board";
import WorkItemGroupedBoard from "./work-item-grouped-board";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      translate(key, options),
    i18n: { language: "en-US" },
  }),
}));

vi.mock("@/store/user-preferences", () => ({
  useUserPreferencesStore: (
    selector: (s: Record<string, boolean>) => unknown,
  ) =>
    selector({
      showAssignees: true,
      showPriority: true,
      showDueDates: true,
      showLabels: true,
      showTaskNumbers: true,
      showTaskItemCounts: false,
    }),
}));

vi.mock("@/fetchers/work-item/get-assignable-people", () => ({
  default: () => Promise.resolve([]),
}));

vi.mock("@/fetchers/label/project-labels", () => ({
  getProjectLabels: () => Promise.resolve([]),
}));

const states = [
  { id: "s-backlog", name: "Backlog", group: "backlog" },
  { id: "s-progress", name: "In Progress", group: "started" },
];

const backlogStorageKey = boardColumnStorageKey(
  "proj-resize-1",
  "state",
  "s-backlog",
);
const progressStorageKey = boardColumnStorageKey(
  "proj-resize-1",
  "state",
  "s-progress",
);

function renderBoard(boardStates = states, projectId = "proj-resize-1") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <WorkItemBoard
        projectId={projectId}
        states={boardStates}
        statesError={false}
        workItems={[]}
        isLoading={false}
        isError={false}
        onRetry={vi.fn()}
        hasMore={false}
        isLoadingMore={false}
        onLoadMore={vi.fn()}
        canSelect={false}
        canTransition={false}
        canRank={false}
        selectedKeys={[]}
        onSelectionChange={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("WorkItemBoard adjustable columns", () => {
  it("resizes a board column via the shared ResizeHandle, clamps bounds, persists per column, and resets on Enter", () => {
    renderBoard();
    const columns = screen.getAllByTestId("work-item-board-column");
    const backlogColumn = columns[0];
    const handles = screen.getAllByTestId(
      "work-item-board-column-resize-handle",
    );
    const backlogHandle = handles[0];

    expect(backlogHandle).toHaveAttribute("role", "separator");
    expect(backlogHandle).toHaveAttribute(
      "aria-label",
      "Resize Backlog column",
    );
    expect(backlogHandle).toHaveAttribute(
      "aria-valuemin",
      String(MIN_BOARD_COLUMN_WIDTH),
    );
    expect(backlogHandle).toHaveAttribute(
      "aria-valuemax",
      String(MAX_BOARD_COLUMN_WIDTH),
    );
    expect(backlogHandle).toHaveAttribute(
      "aria-valuenow",
      String(DEFAULT_BOARD_COLUMN_WIDTH),
    );

    // Narrow below min -> clamped at MIN_BOARD_COLUMN_WIDTH
    fireEvent.keyDown(backlogHandle, { key: "Home" });
    expect(backlogColumn.style.getPropertyValue("--board-col-w")).toBe(
      `${MIN_BOARD_COLUMN_WIDTH}px`,
    );

    // Widen by large keyboard step (32px)
    fireEvent.keyDown(backlogHandle, { key: "ArrowRight", shiftKey: true });
    expect(backlogColumn.style.getPropertyValue("--board-col-w")).toBe(
      `${MIN_BOARD_COLUMN_WIDTH + 32}px`,
    );
    expect(window.localStorage.getItem(backlogStorageKey)).toBe(
      String(MIN_BOARD_COLUMN_WIDTH + 32),
    );
    expect(window.localStorage.getItem(progressStorageKey)).toBeNull();

    // Widen to max -> clamped at MAX_BOARD_COLUMN_WIDTH
    fireEvent.keyDown(backlogHandle, { key: "End" });
    expect(backlogColumn.style.getPropertyValue("--board-col-w")).toBe(
      `${MAX_BOARD_COLUMN_WIDTH}px`,
    );

    // Enter resets back to flexible default column sizing
    fireEvent.keyDown(backlogHandle, { key: "Enter" });
    expect(backlogColumn.style.getPropertyValue("--board-col-w")).toBe("");
    expect(window.localStorage.getItem(backlogStorageKey)).toBeNull();
  });

  it("starts keyboard resize from the flexible column's measured DOM width rather than 240px", () => {
    const originalGetRect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.getAttribute("data-testid") === "work-item-board-column") {
          return new DOMRect(0, 0, 320, 400);
        }
        return originalGetRect.call(this);
      },
    );

    renderBoard();
    const columns = screen.getAllByTestId("work-item-board-column");
    const backlogColumn = columns[0];
    const handles = screen.getAllByTestId(
      "work-item-board-column-resize-handle",
    );
    const backlogHandle = handles[0];

    expect(backlogHandle).toHaveAttribute("aria-valuenow", "320");
    fireEvent.keyDown(backlogHandle, { key: "ArrowRight", shiftKey: true });
    expect(backlogColumn.style.getPropertyValue("--board-col-w")).toBe("352px");
  });

  it("uses separate localStorage keys per column so simultaneous writes never clobber another column", () => {
    window.localStorage.setItem(backlogStorageKey, "260");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    renderBoard();

    const columns = screen.getAllByTestId("work-item-board-column");
    const handles = screen.getAllByTestId(
      "work-item-board-column-resize-handle",
    );

    // Another tab writes s-progress directly while this tab resizes s-backlog.
    window.localStorage.setItem(progressStorageKey, "380");
    setItemSpy.mockClear();

    fireEvent.keyDown(handles[0], { key: "ArrowRight", shiftKey: true });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(setItemSpy).toHaveBeenCalledWith(backlogStorageKey, "292");
    expect(window.localStorage.getItem(backlogStorageKey)).toBe("292");
    expect(window.localStorage.getItem(progressStorageKey)).toBe("380");

    // Storage event updates s-progress in this tab without touching s-backlog.
    window.localStorage.setItem(progressStorageKey, "410");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: progressStorageKey,
          newValue: "410",
        }),
      );
    });
    expect(columns[1].style.getPropertyValue("--board-col-w")).toBe("410px");
    expect(columns[0].style.getPropertyValue("--board-col-w")).toBe("292px");

    // Resetting s-backlog removes only s-backlog's key.
    fireEvent.keyDown(handles[0], { key: "Enter" });
    expect(window.localStorage.getItem(backlogStorageKey)).toBeNull();
    expect(window.localStorage.getItem(progressStorageKey)).toBe("410");
  });

  it("caps flexible columns at 480px on both single-column board and single-group grouped board", () => {
    renderBoard([states[0]]);
    const boardColumns = screen.getAllByTestId("work-item-board-column");
    expect(boardColumns).toHaveLength(1);
    expect(boardColumns[0].parentElement).toHaveClass("w-full");
    expect(boardColumns[0]).toHaveClass(
      "md:min-w-[200px]",
      "md:max-w-[480px]",
      "md:flex-1",
    );

    cleanup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <WorkItemGroupedBoard
          projectId="proj-resize-1"
          field="assignee"
          workItems={[
            {
              id: "id-1",
              projectId: "proj-resize-1",
              workspaceId: "ws-1",
              key: "PRJ-1",
              number: 1,
              title: "Single group item",
              stateId: "s-backlog",
              stateName: "Backlog",
              priority: null,
              assigneeId: null,
              assigneeName: null,
              position: "1",
              version: 1,
              unavailableFields: [],
            } as never,
          ]}
          peopleEnabled={false}
          isLoading={false}
          isError={false}
          onRetry={vi.fn()}
          hasMore={false}
          isLoadingMore={false}
          onLoadMore={vi.fn()}
          canSelect={false}
          canAssign={false}
          canUnassignAny={false}
          canUpdate={false}
          canSetPriority={false}
          selectedKeys={[]}
          onSelectionChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const groupColumns = screen.getAllByTestId("work-item-board-column");
    expect(groupColumns).toHaveLength(1);
    expect(groupColumns[0].parentElement).toHaveClass("w-full");
    expect(groupColumns[0]).toHaveClass(
      "md:min-w-[200px]",
      "md:max-w-[480px]",
      "md:flex-1",
    );
  });

  it("includes project and scope in scopeKey so switching projects cancels active drags without leaking resets", () => {
    const { rerender } = renderBoard(states, "proj-resize-1");
    const handles = screen.getAllByTestId(
      "work-item-board-column-resize-handle",
    );
    const backlogHandle = handles[0];

    fireEvent.pointerDown(backlogHandle, {
      button: 0,
      pointerId: 1,
      clientX: 240,
    });
    fireEvent.pointerMove(backlogHandle, { pointerId: 1, clientX: 300 });
    expect(
      screen
        .getAllByTestId("work-item-board-column")[0]
        .style.getPropertyValue("--board-col-w"),
    ).toBe("300px");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={client}>
        <WorkItemBoard
          projectId="proj-resize-2"
          states={states}
          statesError={false}
          workItems={[]}
          isLoading={false}
          isError={false}
          onRetry={vi.fn()}
          hasMore={false}
          isLoadingMore={false}
          onLoadMore={vi.fn()}
          canSelect={false}
          canTransition={false}
          canRank={false}
          selectedKeys={[]}
          onSelectionChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(
      screen
        .getAllByTestId("work-item-board-column")[0]
        .style.getPropertyValue("--board-col-w"),
    ).toBe("");
    expect(window.localStorage.getItem(backlogStorageKey)).toBeNull();
    expect(
      window.localStorage.getItem(
        boardColumnStorageKey("proj-resize-2", "state", "s-backlog"),
      ),
    ).toBeNull();
  });
});
