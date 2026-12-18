import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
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
      hasMore,
      isLoadingMore,
      isLoadMoreDisabled,
      onLoadMore,
    }: {
      workItems?: Array<{ key: string }>;
      isLoading?: boolean;
      hasMore?: boolean;
      isLoadingMore?: boolean;
      isLoadMoreDisabled?: boolean;
      onLoadMore?: () => void;
    }) => {
      latestOnLoadMore.current = onLoadMore;
      return (
        <>
          {isLoading ? (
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

beforeEach(() => {
  postWorkItemSearch.mockReset();
  postWorkItemSearch.mockResolvedValue(searchPage([]));
  transitionWorkItem.mockReset();
  transitionWorkItem.mockResolvedValue({ version: 5 });
  latestOnLoadMore.current = undefined;
});

afterEach(() => {
  cleanup();
  for (const queryClient of queryClients.splice(0)) queryClient.clear();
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
