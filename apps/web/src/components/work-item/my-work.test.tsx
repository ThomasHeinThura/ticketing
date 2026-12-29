import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkItemDetailRow } from "@/types/work-item";
import { startDetailStateChange } from "./detail-instant-change";
import MyWork from "./my-work";

const postWorkItemSearch = vi.hoisted(() => vi.fn());
const transitionWorkItem = vi.hoisted(() => vi.fn());
const getProjects = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({
  useSession: vi.fn(() => ({ data: { user: { id: "person-1" } } })),
  getSession: vi.fn(async () => ({
    data: { user: { id: "person-1" } },
    error: null,
  })),
}));
const latestOnLoadMore = vi.hoisted(() => ({
  current: undefined as (() => void) | undefined,
}));

vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en-US", resolvedLanguage: "en-US" },
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
  }: {
    children: React.ReactNode;
    to: string;
    params: { key: string };
  }) => <a href={to.replace("$key", params.key)}>{children}</a>,
}));

vi.mock("@/fetchers/work-item/search-work-items", () => ({
  postWorkItemSearch,
}));
vi.mock("@/fetchers/work-item/transition-work-item", () => ({
  default: transitionWorkItem,
}));
const activeWorkspace = vi.hoisted(() => ({
  current: { data: { id: "workspace-1" } } as Record<string, unknown>,
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => activeWorkspace.current,
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: (...args: unknown[]) => getProjects(...args),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: auth }));
vi.mock("@/hooks/queries/approval/use-get-my-approvals", () => ({
  default: () => ({
    data: { approvals: [] },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/components/work-item/work-item-list", async () => {
  const { Button } = await import("@taskdesk/ui");
  return {
    default: ({
      workItems,
      isLoading,
      isError,
      onRetry,
      hasMore,
      isLoadingMore,
      isLoadMoreDisabled,
      onLoadMore,
    }: {
      workItems?: Array<{ key: string }>;
      isLoading?: boolean;
      isError?: boolean;
      onRetry?: () => void;
      hasMore?: boolean;
      isLoadingMore?: boolean;
      isLoadMoreDisabled?: boolean;
      onLoadMore?: () => void;
    }) => {
      latestOnLoadMore.current = onLoadMore;
      return (
        <>
          {isError ? (
            <Button data-testid="my-work-retry" onClick={onRetry} />
          ) : isLoading ? (
            <div data-testid="my-work-loading" />
          ) : !workItems || workItems.length === 0 ? (
            <div data-testid="my-work-empty" />
          ) : (
            <ul>
              {workItems.map((item) => (
                <li key={item.key}>{item.key}</li>
              ))}
            </ul>
          )}
          {hasMore && onLoadMore ? (
            <Button
              type="button"
              data-testid="work-item-list-load-more"
              disabled={Boolean(isLoadingMore || isLoadMoreDisabled)}
              onClick={onLoadMore}
            >
              {isLoadingMore
                ? "workItems:list.loadingMore"
                : "workItems:list.loadMore"}
            </Button>
          ) : null}
        </>
      );
    },
  };
});

const queryClients: QueryClient[] = [];

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  closed = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", MockWebSocket);
  MockWebSocket.instances = [];
  auth.useSession.mockReturnValue({ data: { user: { id: "person-1" } } });
  auth.getSession.mockResolvedValue({
    data: { user: { id: "person-1" } },
    error: null,
  });
  getProjects.mockReset();
  getProjects.mockReturnValue({
    data: [{ id: "project-1" }],
    isError: false,
    isSuccess: true,
  });
  postWorkItemSearch.mockReset();
  postWorkItemSearch.mockResolvedValue(searchPage([]));
  transitionWorkItem.mockReset();
  transitionWorkItem.mockResolvedValue({ version: 5 });
  latestOnLoadMore.current = undefined;
});

afterEach(() => {
  cleanup();
  for (const queryClient of queryClients.splice(0)) queryClient.clear();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createTestQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        refetchOnMount: false,
        retry: false,
      },
      mutations: { retry: false },
    },
  });
  queryClients.push(queryClient);
  return queryClient;
}

type SearchPageResult = {
  items: unknown[];
  hasPartialFailure: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  total: number;
};

type SearchInput = {
  cursor?: string;
  signal?: AbortSignal;
  filter?: { clauses?: Array<{ field?: string }> };
};

function searchPage(items: unknown[]): SearchPageResult {
  return {
    items,
    hasPartialFailure: false,
    hasMore: false,
    nextCursor: null,
    total: items.length,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const openItem = {
  id: "id-7",
  key: "HELP-7",
  title: "Open task",
  stateName: "In Progress",
  stateCategory: "started",
};

const doneChoice = {
  stateId: "done",
  toStateTemplateId: "tpl-done",
  toStateName: "Done",
  toStateCategory: "completed" as const,
};

function detailRow() {
  return {
    key: "HELP-7",
    projectId: "p1",
    workspaceId: "workspace-1",
    version: 4,
  } as unknown as WorkItemDetailRow;
}

function renderMyWork(queryClient: QueryClient, lens: "assigned" | "watching") {
  return render(
    <QueryClientProvider client={queryClient}>
      <MyWork
        lens={lens}
        item={undefined}
        onLensChange={() => undefined}
        onItemChange={() => undefined}
      />
    </QueryClientProvider>,
  );
}

function renderAllTasks(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MyWork
        scope="all"
        lens="assigned"
        item={undefined}
        onLensChange={() => undefined}
        onItemChange={() => undefined}
      />
    </QueryClientProvider>,
  );
}

function myWorkRefetchInterval(queryClient: QueryClient) {
  const query = queryClient
    .getQueryCache()
    .getAll()
    .find((candidate) => candidate.queryKey[0] === "my-work");
  return (query?.options as { refetchInterval?: number | false } | undefined)
    ?.refetchInterval;
}

function rerenderMyWork(
  view: ReturnType<typeof renderMyWork>,
  queryClient: QueryClient,
  lens: "assigned" | "watching",
) {
  view.rerender(
    <QueryClientProvider client={queryClient}>
      <MyWork
        lens={lens}
        item={undefined}
        onLensChange={() => undefined}
        onItemChange={() => undefined}
      />
    </QueryClientProvider>,
  );
}

async function closeItem(queryClient: QueryClient) {
  let completion: Promise<boolean> | undefined;
  await act(async () => {
    completion = startDetailStateChange(queryClient, detailRow(), doneChoice, {
      onSuccess: vi.fn(),
      onError: vi.fn(),
    });
    await Promise.resolve();
    await Promise.resolve();
  });
  if (!completion) throw new Error("The detail close mutation did not start");
  return completion;
}

describe("My work item lenses", () => {
  it.each([
    [
      "assigned",
      {
        op: "and",
        clauses: [
          { field: "assignee", op: "eq", value: "@me" },
          {
            field: "state.group",
            op: "in",
            value: ["backlog", "unstarted", "started"],
          },
        ],
      },
    ],
    [
      "watching",
      {
        op: "and",
        clauses: [
          { field: "watcher", op: "contains", value: "@me" },
          {
            field: "state.group",
            op: "in",
            value: ["backlog", "unstarted", "started"],
          },
        ],
      },
    ],
  ] as const)(
    "searches only open items in the %s lens",
    async (lens, filter) => {
      const queryClient = createTestQueryClient();
      renderMyWork(queryClient, lens);

      await waitFor(() =>
        expect(postWorkItemSearch).toHaveBeenCalledWith({
          workspaceId: "workspace-1",
          filter,
          sort: [{ field: "dueDate", order: "asc" }],
          cursor: undefined,
          signal: expect.any(AbortSignal),
        }),
      );
    },
  );

  it.each(["assigned", "watching"] as const)(
    "removes a %s row closed in detail after navigating away and back",
    async (lens) => {
      const queryClient = createTestQueryClient();
      let items = [openItem];
      postWorkItemSearch.mockImplementation(async () => searchPage(items));
      const first = renderMyWork(queryClient, lens);
      expect(await screen.findByText("HELP-7")).toBeInTheDocument();
      expect(postWorkItemSearch).toHaveBeenCalledTimes(1);

      first.unmount();
      items = [];
      await closeItem(queryClient);
      renderMyWork(queryClient, lens);

      await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText("HELP-7")).toBeNull());
    },
  );

  it.each(["assigned", "watching"] as const)(
    "refreshes a mounted %s lens when detail closes its row",
    async (lens) => {
      const queryClient = createTestQueryClient();
      let items = [openItem];
      postWorkItemSearch.mockImplementation(async () => searchPage(items));
      renderMyWork(queryClient, lens);
      expect(await screen.findByText("HELP-7")).toBeInTheDocument();

      items = [];
      await closeItem(queryClient);

      await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText("HELP-7")).toBeNull());
    },
  );

  it.each(["assigned", "watching"] as const)(
    "refetches a remounted %s lens when the row closed elsewhere",
    async (lens) => {
      const queryClient = createTestQueryClient();
      let items = [openItem];
      postWorkItemSearch.mockImplementation(async () => searchPage(items));
      const first = renderMyWork(queryClient, lens);
      expect(await screen.findByText("HELP-7")).toBeInTheDocument();
      expect(postWorkItemSearch).toHaveBeenCalledTimes(1);

      first.unmount();
      items = [];
      renderMyWork(queryClient, lens);

      await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText("HELP-7")).toBeNull());
    },
  );

  it("removes a closed assigned row after switching through the watching lens", async () => {
    const queryClient = createTestQueryClient();
    let assignedItems = [openItem];
    const watchingItems: unknown[] = [];
    postWorkItemSearch.mockImplementation(
      async ({
        filter,
      }: {
        filter?: { clauses?: Array<{ field?: string }> };
      }) => {
        const assigned = filter?.clauses?.some(
          (clause) => clause.field === "assignee",
        );
        return searchPage(assigned ? assignedItems : watchingItems);
      },
    );
    const view = renderMyWork(queryClient, "assigned");
    expect(await screen.findByText("HELP-7")).toBeInTheDocument();

    rerenderMyWork(view, queryClient, "watching");
    await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(2));
    assignedItems = [];
    await closeItem(queryClient);
    const callsBeforeReturning = postWorkItemSearch.mock.calls.length;
    rerenderMyWork(view, queryClient, "assigned");

    await waitFor(() =>
      expect(postWorkItemSearch.mock.calls.length).toBeGreaterThan(
        callsBeforeReturning,
      ),
    );
    await waitFor(() => expect(screen.queryByText("HELP-7")).toBeNull());
  });

  it("blocks pagination during background reconciliation and resumes from the refreshed cursor", async () => {
    const queryClient = createTestQueryClient();
    const anchorItem = {
      ...openItem,
      id: "id-8",
      key: "HELP-8",
      title: "Anchor task",
    };
    const nextPageItem = {
      ...openItem,
      id: "id-9",
      key: "HELP-9",
      title: "Next page task",
    };
    const firstPage: SearchPageResult = {
      ...searchPage([openItem, anchorItem]),
      hasMore: true,
      nextCursor: "cursor-1",
    };
    const secondPage = searchPage([nextPageItem]);
    postWorkItemSearch.mockImplementation(() => Promise.resolve(firstPage));
    renderMyWork(queryClient, "assigned");
    expect(await screen.findByText("HELP-7")).toBeInTheDocument();
    expect(screen.getByText("HELP-8")).toBeInTheDocument();
    const staleOnLoadMore = latestOnLoadMore.current;
    if (!staleOnLoadMore) throw new Error("Load more handler missing");

    const deferredRefresh = deferred<SearchPageResult>();
    let refreshSettled = false;
    void deferredRefresh.promise.then(
      () => {
        refreshSettled = true;
      },
      () => {
        refreshSettled = true;
      },
    );
    postWorkItemSearch.mockImplementation(({ cursor }: SearchInput) => {
      if (cursor === "cursor-2") return Promise.resolve(secondPage);
      if (cursor === undefined) return deferredRefresh.promise;
      return Promise.resolve(firstPage);
    });
    const callsBeforeClose = postWorkItemSearch.mock.calls.length;
    const closing = closeItem(queryClient);

    await waitFor(() =>
      expect(postWorkItemSearch.mock.calls.length).toBeGreaterThan(
        callsBeforeClose,
      ),
    );
    const loadMore = screen.getByTestId("work-item-list-load-more");
    await waitFor(() => expect(loadMore).toBeDisabled());
    expect(loadMore).toHaveTextContent("workItems:list.loadMore");
    expect(loadMore).not.toHaveTextContent("workItems:list.loadingMore");

    await act(async () => {
      staleOnLoadMore();
      await Promise.resolve();
    });
    expect(
      postWorkItemSearch.mock.calls.some(
        (call) => (call[0] as SearchInput).cursor === "cursor-1",
      ),
    ).toBe(false);
    expect(refreshSettled).toBe(false);

    await act(async () => {
      deferredRefresh.resolve({
        ...searchPage([anchorItem]),
        hasMore: true,
        nextCursor: "cursor-2",
      });
      await closing;
    });

    await waitFor(() => expect(screen.queryByText("HELP-7")).toBeNull());
    expect(screen.getByText("HELP-8")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("work-item-list-load-more")).toBeEnabled(),
    );
    fireEvent.click(screen.getByTestId("work-item-list-load-more"));

    await waitFor(() =>
      expect(postWorkItemSearch).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: "cursor-2" }),
      ),
    );
    expect(await screen.findByText("HELP-9")).toBeInTheDocument();
    expect(screen.getByText("HELP-8")).toBeInTheDocument();
  });

  it("cancels an uncached lens first fetch so a late stale response cannot render or flicker empty", async () => {
    const queryClient = createTestQueryClient();
    const deferredFirst = deferred<SearchPageResult>();
    const deferredFresh = deferred<SearchPageResult>();
    let watchingSignal: AbortSignal | undefined;
    let watchingCalls = 0;
    postWorkItemSearch.mockImplementation(({ filter, signal }: SearchInput) => {
      const assigned = filter?.clauses?.some(
        (clause) => clause.field === "assignee",
      );
      if (assigned) return Promise.resolve(searchPage([openItem]));
      watchingCalls += 1;
      if (watchingCalls === 1) {
        watchingSignal = signal;
        return deferredFirst.promise;
      }
      return deferredFresh.promise;
    });
    const view = renderMyWork(queryClient, "assigned");
    expect(await screen.findByText("HELP-7")).toBeInTheDocument();

    const deferredTransition = deferred<{ version: number }>();
    transitionWorkItem.mockReturnValueOnce(deferredTransition.promise);
    let pendingClose!: Promise<boolean>;
    await act(async () => {
      const started = startDetailStateChange(
        queryClient,
        detailRow(),
        doneChoice,
        { onSuccess: vi.fn(), onError: vi.fn() },
      );
      if (!started) throw new Error("The detail close mutation did not start");
      pendingClose = started;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(transitionWorkItem).toHaveBeenCalledTimes(1);

    rerenderMyWork(view, queryClient, "watching");
    await waitFor(() => expect(watchingCalls).toBe(1));
    expect(screen.getByTestId("my-work-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("my-work-empty")).toBeNull();
    expect(watchingSignal).toBeDefined();
    expect(watchingSignal?.aborted).toBe(false);

    const originalCancelQueries = queryClient.cancelQueries.bind(queryClient);
    const cancelSettled = deferred<void>();
    const cancelGate = deferred<void>();
    const cancelSpy = vi
      .spyOn(queryClient, "cancelQueries")
      .mockImplementation(async (filters, options) => {
        await originalCancelQueries(filters, options);
        const key = filters?.queryKey;
        if (
          Array.isArray(key) &&
          key[0] === "my-work" &&
          key[1] === "workspace-1"
        ) {
          cancelSettled.resolve();
          await cancelGate.promise;
        }
      });

    try {
      await act(async () => {
        deferredTransition.resolve({ version: 5 });
        await cancelSettled.promise;
      });

      const watchingKey = [
        "my-work",
        "workspace-1",
        "watching",
        "dueDate",
        "asc",
      ] as const;
      const cancelledState = queryClient.getQueryState(watchingKey);
      expect(cancelledState?.status).toBe("pending");
      expect(cancelledState?.fetchStatus).toBe("idle");
      expect(watchingSignal?.aborted).toBe(true);
      expect(watchingCalls).toBe(1);
      await waitFor(() => {
        expect(screen.getByTestId("my-work-loading")).toBeInTheDocument();
        expect(screen.queryByTestId("my-work-empty")).toBeNull();
      });

      await act(async () => {
        cancelGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(watchingCalls).toBe(2));
      expect(screen.getByTestId("my-work-loading")).toBeInTheDocument();
      expect(screen.queryByTestId("my-work-empty")).toBeNull();

      await act(async () => {
        deferredFirst.resolve(searchPage([openItem]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText("HELP-7")).toBeNull();
      expect(screen.getByTestId("my-work-loading")).toBeInTheDocument();
      expect(screen.queryByTestId("my-work-empty")).toBeNull();

      await act(async () => {
        deferredFresh.resolve(searchPage([]));
        await pendingClose;
      });

      expect(screen.queryByText("HELP-7")).toBeNull();
      expect(screen.getByTestId("my-work-empty")).toBeInTheDocument();
      expect(queryClient.getQueryState(watchingKey)?.isInvalidated).toBe(false);
    } finally {
      cancelSpy.mockRestore();
    }
  });
});

describe("workspace discovery failure", () => {
  it("offers a retry instead of loading for ever", () => {
    const refetch = vi.fn();
    activeWorkspace.current = { data: undefined, isError: true, refetch };
    try {
      renderAllTasks(createTestQueryClient());
      fireEvent.click(screen.getByTestId("my-work-retry"));
      expect(refetch).toHaveBeenCalledTimes(1);
      expect(postWorkItemSearch).not.toHaveBeenCalled();
    } finally {
      activeWorkspace.current = { data: { id: "workspace-1" } };
    }
  });
});

describe("All Tasks realtime refresh", () => {
  it("refreshes and reorders the mounted list after a project event", async () => {
    getProjects.mockReturnValue({
      data: [{ id: "project-b" }, { id: "project-a" }],
      isError: false,
    });
    const queryClient = createTestQueryClient();
    const firstRows = [
      { ...openItem, key: "HELP-1" },
      { ...openItem, key: "HELP-2" },
    ];
    const refreshedRows = [
      { ...openItem, key: "HELP-2" },
      { ...openItem, key: "HELP-1" },
      { ...openItem, key: "HELP-3" },
    ];
    let rows = firstRows;
    postWorkItemSearch.mockImplementation(async () => searchPage(rows));
    renderAllTasks(queryClient);

    expect(await screen.findByText("HELP-1")).toBeInTheDocument();
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected realtime socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-a" });
      socket.frame({ type: "subscribed", topic: "project:project-b" });
    });
    await waitFor(() =>
      expect(
        socket.sent
          .map((frame) => JSON.parse(frame) as { topic: string })
          .filter((frame) => frame.topic.startsWith("project:"))
          .map((frame) => frame.topic)
          .sort(),
      ).toEqual(["project:project-a", "project:project-b"]),
    );

    rows = refreshedRows;
    const callsBeforeEvent = postWorkItemSearch.mock.calls.length;
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-a",
        eventId: "other-session-update",
        payload: { key: "HELP-1" },
      }),
    );

    await waitFor(() =>
      expect(postWorkItemSearch.mock.calls.length).toBeGreaterThan(
        callsBeforeEvent,
      ),
    );
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("li")).map((row) =>
          row.textContent?.trim(),
        ),
      ).toEqual(["HELP-2", "HELP-1", "HELP-3"]),
    );
  });

  it.each([21, 49])(
    "keeps %i project subscriptions inside the server frame limit and polls",
    async (projectCount) => {
      getProjects.mockReturnValue({
        data: Array.from({ length: projectCount }, (_, index) => ({
          id: `project-${String(index + 1).padStart(2, "0")}`,
        })).reverse(),
        isError: false,
        isSuccess: true,
      });
      const queryClient = createTestQueryClient();
      renderAllTasks(queryClient);

      const socket = MockWebSocket.instances[0];
      if (!socket) throw new Error("Expected realtime socket");
      act(() => socket.open());
      await waitFor(() =>
        expect(
          socket.sent
            .map((frame) => JSON.parse(frame) as { topic: string })
            .filter((frame) => frame.topic.startsWith("project:")),
        ).toHaveLength(16),
      );
      const topics = socket.sent
        .map((frame) => JSON.parse(frame) as { topic: string })
        .filter((frame) => frame.topic.startsWith("project:"))
        .map((frame) => frame.topic);
      expect(topics).toEqual(
        Array.from(
          { length: 16 },
          (_, index) => `project-${String(index + 1).padStart(2, "0")}`,
        ).map((id) => `project:${id}`),
      );
      await waitFor(() =>
        expect(myWorkRefetchInterval(queryClient)).toBe(30_000),
      );
      const query = queryClient
        .getQueryCache()
        .getAll()
        .find((candidate) => candidate.queryKey[0] === "my-work");
      expect(
        (
          query?.options as
            | { refetchIntervalInBackground?: boolean }
            | undefined
        )?.refetchIntervalInBackground,
      ).toBe(false);
      const framesWithinWindow = socket.sent.filter((frame) => {
        const parsed = JSON.parse(frame) as { topic?: string };
        return parsed.topic?.startsWith("project:");
      });
      expect(framesWithinWindow.length).toBeLessThanOrEqual(20);
      expect(socket.closed).toBeFalsy();
    },
  );

  it("subscribes to a newly discovered project and refreshes All Tasks", async () => {
    const queryClient = createTestQueryClient();
    let rows: unknown[] = [];
    postWorkItemSearch.mockImplementation(async () => searchPage(rows));
    const view = renderAllTasks(queryClient);
    expect(getProjects).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
    });
    const firstSocket = MockWebSocket.instances[0];
    if (!firstSocket) throw new Error("Expected first session socket");
    act(() => {
      firstSocket.open();
      firstSocket.frame({ type: "subscribed", topic: "project:project-1" });
    });
    await waitFor(() =>
      expect(firstSocket.sent).toContain(
        JSON.stringify({ type: "subscribe", topic: "project:project-1" }),
      ),
    );
    const readsBeforeDiscovery = postWorkItemSearch.mock.calls.length;

    // A second session creates project-2 and its first task; the project refresh exposes it here.
    rows = [{ ...openItem, key: "HELP-NEW" }];
    getProjects.mockReturnValue({
      data: [{ id: "project-1" }, { id: "project-2" }],
      isError: false,
      isSuccess: true,
    });
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MyWork
          scope="all"
          lens="assigned"
          item={undefined}
          onLensChange={() => undefined}
          onItemChange={() => undefined}
        />
      </QueryClientProvider>,
    );

    // The open socket takes the new project on; it is not replaced.
    await waitFor(() =>
      expect(firstSocket.sent).toContain(
        JSON.stringify({ type: "subscribe", topic: "project:project-2" }),
      ),
    );
    expect(MockWebSocket.instances).toHaveLength(1);
    await waitFor(() =>
      expect(postWorkItemSearch.mock.calls.length).toBeGreaterThan(
        readsBeforeDiscovery,
      ),
    );
    expect(await screen.findByText("HELP-NEW")).toBeInTheDocument();
  });

  it.each(["timer", "live hint"] as const)(
    "reconciles discovery after acknowledgement via %s",
    async (trigger) => {
      vi.useFakeTimers();
      const client = createTestQueryClient();
      let rows: unknown[] = [];
      postWorkItemSearch.mockImplementation(async () => searchPage(rows));
      const view = renderAllTasks(client);
      const socket = MockWebSocket.instances[0];
      if (!socket) throw new Error("Expected realtime socket");
      act(() => {
        socket.open();
        socket.frame({ type: "subscribed", topic: "project:project-1" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(postWorkItemSearch).toHaveBeenCalledTimes(1);
      getProjects.mockReturnValue({
        data: [{ id: "project-1" }, { id: "project-2" }],
        isError: false,
        isSuccess: true,
      });
      view.rerender(
        <QueryClientProvider client={client}>
          <MyWork
            scope="all"
            lens="assigned"
            item={undefined}
            onLensChange={() => undefined}
            onItemChange={() => undefined}
          />
        </QueryClientProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(postWorkItemSearch).toHaveBeenCalledTimes(2);
      rows = [{ ...openItem, key: "HELP-MISSED" }];
      act(() =>
        socket.frame({ type: "subscribed", topic: "project:project-2" }),
      );
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(socket.sent).not.toContain(
        JSON.stringify({ type: "unsubscribe", topic: "project:project-1" }),
      );
      expect(myWorkRefetchInterval(client)).toBe(30_000);
      if (trigger === "live hint") {
        act(() =>
          socket.frame({
            type: "work_item.created",
            topic: "project:project-2",
            eventId: "new-task",
            payload: { key: "HELP-MISSED" },
          }),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(29_000);
        });
        expect(postWorkItemSearch).toHaveBeenCalledTimes(2);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
      }
      expect(postWorkItemSearch).toHaveBeenCalledTimes(3);
      expect(screen.getByText("HELP-MISSED")).toBeInTheDocument();
      expect(myWorkRefetchInterval(client)).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(postWorkItemSearch).toHaveBeenCalledTimes(3);
    },
  );

  const projectList = (...ids: string[]) => ({
    data: ids.map((id) => ({ id })),
    isError: false,
    isSuccess: true,
  });
  const allTasks = (client: QueryClient) => (
    <QueryClientProvider client={client}>
      <MyWork
        scope="all"
        lens="assigned"
        item={undefined}
        onLensChange={() => undefined}
        onItemChange={() => undefined}
      />
    </QueryClientProvider>
  );
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  function acknowledge(socket: MockWebSocket, ...ids: string[]) {
    act(() => {
      for (const id of ids)
        socket.frame({ type: "subscribed", topic: `project:${id}` });
    });
  }
  async function startAllTasks(...ids: string[]) {
    vi.useFakeTimers();
    getProjects.mockReturnValue(projectList(...ids));
    const client = createTestQueryClient();
    const view = renderAllTasks(client);
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected realtime socket");
    act(() => socket.open());
    acknowledge(socket, ...ids.slice(0, 16));
    await advance(10);
    return {
      client,
      socket,
      discover: async (...next: string[]) => {
        getProjects.mockReturnValue(projectList(...next));
        view.rerender(allTasks(client));
        await advance(10);
      },
    };
  }

  it("keeps polling until every page of a discovery refresh succeeds", async () => {
    let failSecondPage = false;
    postWorkItemSearch.mockImplementation(async ({ cursor }: SearchInput) => {
      if (!cursor)
        return {
          ...searchPage([openItem]),
          hasMore: true,
          nextCursor: "page-2",
        };
      if (failSecondPage) throw new Error("second page failed");
      return searchPage([{ ...openItem, id: "id-8", key: "HELP-8" }]);
    });
    const { client, socket, discover } = await startAllTasks("project-1");
    fireEvent.click(screen.getByTestId("work-item-list-load-more"));
    await advance(10);
    await discover("project-1", "project-2");
    failSecondPage = true;
    acknowledge(socket, "project-2");
    for (let poll = 0; poll < 2; poll += 1) {
      const reads = postWorkItemSearch.mock.calls.length;
      await advance(30_000);
      expect(postWorkItemSearch).toHaveBeenCalledTimes(reads + 2);
      expect(myWorkRefetchInterval(client)).toBe(30_000);
    }
    failSecondPage = false;
    await advance(30_000);
    expect(myWorkRefetchInterval(client)).toBe(false);
    const reads = postWorkItemSearch.mock.calls.length;
    await advance(90_000);
    expect(postWorkItemSearch).toHaveBeenCalledTimes(reads);
  });

  it("does not count a cancelled discovery refresh as read", async () => {
    const { client, socket, discover } = await startAllTasks("project-1");
    await discover("project-1", "project-2");
    acknowledge(socket, "project-2");
    postWorkItemSearch.mockImplementation(() => new Promise(() => undefined));
    await advance(30_000);
    await act(async () => {
      await client.cancelQueries({ queryKey: ["my-work"] });
    });
    await advance(10);
    expect(myWorkRefetchInterval(client)).toBe(30_000);
  });

  it("does not count a discovery refresh paused between retries as read", async () => {
    const { client, socket, discover } = await startAllTasks("project-1");
    client.setQueryDefaults(["my-work"], { retry: 1, retryDelay: 1_000 });
    await discover("project-1", "project-2");
    acknowledge(socket, "project-2");
    postWorkItemSearch.mockRejectedValue(new Error("offline"));
    await advance(30_000);
    act(() => focusManager.setFocused(false));
    await advance(1_010);
    expect(client.getQueryCache().getAll()[0]?.state.fetchStatus).toBe(
      "paused",
    );
    expect(myWorkRefetchInterval(client)).toBe(30_000);
  });

  it("keeps a project discovered while an earlier one is retired", async () => {
    const { client, socket, discover } = await startAllTasks("project-1");
    await discover("project-1", "project-2");
    acknowledge(socket, "project-2");
    const poll = deferred<SearchPageResult>();
    postWorkItemSearch.mockReturnValueOnce(poll.promise);
    await advance(30_000);
    // The third project arrives in the same render that commits the poll.
    getProjects
      .mockReturnValueOnce(projectList("project-1", "project-2"))
      .mockReturnValue(projectList("project-1", "project-2", "project-3"));
    await act(async () => {
      poll.resolve(searchPage([]));
      await vi.advanceTimersByTimeAsync(10);
    });
    acknowledge(socket, "project-3");
    expect(myWorkRefetchInterval(client)).toBe(30_000);
    await advance(30_000);
    expect(myWorkRefetchInterval(client)).toBe(false);
  });

  it("catches up once when a removed project brings the 17th under the cap", async () => {
    const ids = Array.from(
      { length: 17 },
      (_, index) => `project-${String(index + 1).padStart(2, "0")}`,
    );
    const { client, socket, discover } = await startAllTasks(...ids);
    await discover(...ids.slice(1));
    expect(socket.sent).toContain(
      JSON.stringify({ type: "subscribe", topic: "project:project-17" }),
    );
    expect(myWorkRefetchInterval(client)).toBe(30_000);
    acknowledge(socket, "project-17");
    const reads = postWorkItemSearch.mock.calls.length;
    await advance(30_000);
    expect(postWorkItemSearch).toHaveBeenCalledTimes(reads + 1);
    expect(myWorkRefetchInterval(client)).toBe(false);
    await advance(90_000);
    expect(postWorkItemSearch).toHaveBeenCalledTimes(reads + 1);
  });

  it("cancels a held uncached first search when a new project is discovered", async () => {
    const queryClient = createTestQueryClient();
    let resolveStaleSearch!: (result: SearchPageResult) => void;
    let searchCount = 0;
    postWorkItemSearch.mockImplementation(() => {
      searchCount += 1;
      if (searchCount === 1) {
        return new Promise<SearchPageResult>((resolve) => {
          resolveStaleSearch = resolve;
        });
      }
      return Promise.resolve(searchPage([{ ...openItem, key: "HELP-NEW" }]));
    });
    const view = renderAllTasks(queryClient);
    const firstSocket = MockWebSocket.instances[0];
    if (!firstSocket) throw new Error("Expected first session socket");
    act(() => {
      firstSocket.open();
      firstSocket.frame({ type: "subscribed", topic: "project:project-1" });
    });
    await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(1));

    getProjects.mockReturnValue({
      data: [{ id: "project-1" }, { id: "project-2" }],
      isError: false,
      isSuccess: true,
    });
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <MyWork
          scope="all"
          lens="assigned"
          item={undefined}
          onLensChange={() => undefined}
          onItemChange={() => undefined}
        />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(firstSocket.sent).toContain(
        JSON.stringify({ type: "subscribe", topic: "project:project-2" }),
      ),
    );
    act(() => {
      firstSocket.frame({ type: "subscribed", topic: "project:project-2" });
    });

    await act(async () => {
      resolveStaleSearch(searchPage([]));
    });

    await waitFor(() => expect(postWorkItemSearch).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("HELP-NEW")).toBeInTheDocument();
  });

  it.each(["unavailable realtime", "project query error"] as const)(
    "enables foreground polling for %s",
    async (reason) => {
      if (reason === "project query error") {
        getProjects.mockReturnValue({ data: undefined, isError: true });
      }
      const queryClient = createTestQueryClient();
      renderAllTasks(queryClient);

      if (reason === "unavailable realtime") {
        const socket = MockWebSocket.instances[0];
        if (!socket) throw new Error("Expected realtime socket");
        act(() => {
          socket.open();
          socket.close();
        });
      }

      await waitFor(() =>
        expect(myWorkRefetchInterval(queryClient)).toBe(30_000),
      );
      const query = queryClient
        .getQueryCache()
        .getAll()
        .find((candidate) => candidate.queryKey[0] === "my-work");
      expect(
        (
          query?.options as
            | { refetchIntervalInBackground?: boolean }
            | undefined
        )?.refetchIntervalInBackground,
      ).toBe(false);
    },
  );

  it("does not poll when all projects are covered by available realtime", async () => {
    getProjects.mockReturnValue({
      data: [{ id: "project-a" }, { id: "project-b" }],
      isError: false,
    });
    const queryClient = createTestQueryClient();
    renderAllTasks(queryClient);
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected realtime socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-a" });
      socket.frame({ type: "subscribed", topic: "project:project-b" });
    });

    await waitFor(() => expect(myWorkRefetchInterval(queryClient)).toBe(false));
  });
});
