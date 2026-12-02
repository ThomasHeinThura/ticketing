import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkItemsResult } from "@/fetchers/work-item/get-work-items";
import { HttpError } from "@/lib/http-error";
import useGetWorkItems from "./use-get-work-items";

/**
 * A fresh, independent review of #310's client absorption caught a real bug here: the
 * first version of this hook used a bare `placeholderData: keepPreviousData`, which
 * reuses the previous QUERY's result across ANY key change -- including a `projectId`
 * switch. Reproduced live: navigating from project A to project B left `isLoading:
 * false` and `data` still holding A's rows (`isPlaceholderData: true`) until B's fetch
 * resolved, and `work.tsx` rendered A's rows under B's page with no guard. This file
 * proves both halves of the fix with a REAL `QueryClient` (not a mocked query state):
 * same-project sort changes still reuse data (no skeleton flash), but a project switch
 * never does (real loading, no stale rows).
 */

const mocks = vi.hoisted(() => ({
  getWorkItems: vi.fn(),
  searchWorkItems: vi.fn(),
}));

vi.mock("@/fetchers/work-item/get-work-items", () => ({
  default: mocks.getWorkItems,
}));
vi.mock("@/fetchers/work-item/search-work-items", () => ({
  default: mocks.searchWorkItems,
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

function createWrapperWithClient(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

/** A promise this test resolves on its own schedule, so it can inspect the hook's
 * state WHILE a fetch is still in flight -- the exact window the bug lived in. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeResult(ids: string[]): WorkItemsResult {
  return {
    // biome-ignore lint/suspicious/noExplicitAny: minimal fixture, full WorkItemRow shape not needed
    items: ids.map((id) => ({ id }) as any),
    hasPartialFailure: false,
    hasMore: false,
  };
}

describe("useGetWorkItems: placeholderData scoping (#310 delta review finding)", () => {
  beforeEach(() => {
    mocks.getWorkItems.mockReset();
  });

  it("keeps the previous data while a SORT change is loading, for the SAME project -- no skeleton flash", async () => {
    const first = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(first.promise);

    const { result, rerender } = renderHook(
      ({ sort }: { sort: "key" | "title" }) =>
        useGetWorkItems({ projectId: "proj-a", sort, dir: "asc" }),
      {
        wrapper: createWrapper(),
        initialProps: { sort: "key" as "key" | "title" },
      },
    );

    first.resolve(makeResult(["a1"]));
    await waitFor(() =>
      expect(result.current.data).toEqual(makeResult(["a1"])),
    );
    expect(result.current.isLoading).toBe(false);

    const second = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(second.promise);
    rerender({ sort: "title" });

    // Immediately after the sort change, before the new fetch resolves: no loading
    // state, and the PREVIOUS project's data is still visible (this is the desired
    // "no flash" behaviour -- `isPlaceholderData` proves it's the placeholder, not a
    // coincidentally-identical real result).
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toEqual(makeResult(["a1"]));
    expect(result.current.isPlaceholderData).toBe(true);

    second.resolve(makeResult(["a1-resorted"]));
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
    expect(result.current.data).toEqual(makeResult(["a1-resorted"]));
  });

  it("does NOT reuse data across a PROJECT switch -- real loading shows, and the other project's rows never appear", async () => {
    const first = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(first.promise);

    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) =>
        useGetWorkItems({ projectId, sort: "key", dir: "asc" }),
      { wrapper: createWrapper(), initialProps: { projectId: "proj-a" } },
    );

    first.resolve(makeResult(["a1"]));
    await waitFor(() =>
      expect(result.current.data).toEqual(makeResult(["a1"])),
    );

    const second = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(second.promise);
    rerender({ projectId: "proj-b" });

    // Immediately after the project switch, before B's fetch resolves: this is
    // exactly the bug's window -- must be a REAL loading state with NO stale data,
    // not project A's rows surviving into project B's page.
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);

    second.resolve(makeResult(["b1"]));
    await waitFor(() =>
      expect(result.current.data).toEqual(makeResult(["b1"])),
    );
    expect(result.current.isLoading).toBe(false);
  });
});

describe("useGetWorkItems: structured filter (SV-11)", () => {
  beforeEach(() => {
    mocks.getWorkItems.mockReset();
    mocks.searchWorkItems.mockReset();
  });

  it("reads the list route when no structured filter is set", async () => {
    mocks.getWorkItems.mockResolvedValue(makeResult(["a1"]));
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "  ",
          sort: "title",
          dir: "desc",
        }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.getWorkItems).toHaveBeenCalledWith("proj-a", "title", "desc", {
      cursor: undefined,
      signal: expect.any(AbortSignal),
    });
    expect(mocks.searchWorkItems).not.toHaveBeenCalled();
  });

  it("reads through structured search, scoped to the workspace and project, for a filter", async () => {
    mocks.searchWorkItems.mockResolvedValue(makeResult(["s1"]));
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "assignee:@me",
          columns: ["key", "state"],
          sort: "priority",
          dir: "desc",
        }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.searchWorkItems).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      projectSlug: "OPS",
      filter: "assignee:@me",
      sort: "priority",
      dir: "desc",
      sorts: [{ field: "priority", order: "desc" }],
      columns: ["key", "state"],
      cursor: undefined,
      signal: expect.any(AbortSignal),
    });
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
  });

  it("uses scoped search for custom columns even without a filter and preserves their metadata across pages", async () => {
    mocks.searchWorkItems
      .mockResolvedValueOnce({
        ...makeResult(["s1"]),
        hasMore: true,
        nextCursor: "next",
        customFieldColumns: [
          {
            key: "constructor",
            name: "Asset tag",
            format: "text",
            options: [],
          },
        ],
        customFieldPeople: [
          { projectId: "proj-a", personId: "person-a", name: "A" },
        ],
      })
      .mockResolvedValueOnce({
        ...makeResult(["s2"]),
        customFieldColumns: [
          {
            key: "constructor",
            name: "Asset tag",
            format: "text",
            options: [],
          },
        ],
        customFieldPeople: [
          { projectId: "proj-a", personId: "person-a", name: "A" },
          { projectId: "proj-a", personId: "person-b", name: "B" },
        ],
      });
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          columns: ["key", "cf.constructor"],
          sort: "key",
          dir: "asc",
        }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.data?.items).toHaveLength(1));
    expect(mocks.searchWorkItems).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      projectSlug: "OPS",
      filter: "",
      sort: "key",
      dir: "asc",
      sorts: [{ field: "key", order: "asc" }],
      columns: ["key", "cf.constructor"],
      cursor: undefined,
      signal: expect.any(AbortSignal),
    });
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    expect(result.current.data?.customFieldColumns?.[0]?.key).toBe(
      "constructor",
    );
    expect(result.current.data?.customFieldPeople).toEqual([
      { projectId: "proj-a", personId: "person-a", name: "A" },
      { projectId: "proj-a", personId: "person-b", name: "B" },
    ]);
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
  });

  it("waits for the workspace instead of searching without a scope", () => {
    renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          filter: "assignee:@me",
          sort: "key",
          dir: "asc",
        }),
      { wrapper: createWrapper() },
    );
    expect(mocks.searchWorkItems).not.toHaveBeenCalled();
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
  });

  it("keeps every read under [work-items, projectId] so realtime and mutation invalidations reach it", async () => {
    mocks.searchWorkItems.mockResolvedValue(makeResult(["s1"]));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "assignee:@me",
          sort: "key",
          dir: "asc",
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // The unused list read is only registered, never fetched; the search read is fetched.
    const fetched = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["work-items", "proj-a"] })
      .filter((query) => query.state.dataUpdateCount > 0);
    expect(fetched).toHaveLength(1);
    mocks.searchWorkItems.mockClear();
    await queryClient.invalidateQueries({ queryKey: ["work-items", "proj-a"] });
    expect(mocks.searchWorkItems).toHaveBeenCalledTimes(1);
  });

  it("surfaces a changed sort cursor and restarts paging from the first page", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mocks.searchWorkItems
      .mockResolvedValueOnce({
        ...makeResult(["first"]),
        hasMore: true,
        nextCursor: "oversized-anchor",
      })
      .mockRejectedValueOnce(new HttpError(409, "cursor_changed"))
      .mockResolvedValueOnce({
        ...makeResult(["fresh-first"]),
        hasMore: true,
        nextCursor: "new-anchor",
      });
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "priority:high",
          sort: "key",
          dir: "asc",
        }),
      { wrapper: createWrapperWithClient(queryClient) },
    );
    await waitFor(() =>
      expect(result.current.data?.items[0]?.id).toBe("first"),
    );

    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.isCursorChanged).toBe(true));
    expect(result.current.isLoadMoreError).toBe(true);

    await result.current.restartFromFirstPage();
    await waitFor(() =>
      expect(result.current.data?.items[0]?.id).toBe("fresh-first"),
    );
    expect(mocks.searchWorkItems).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ cursor: undefined }),
    );
    expect(result.current.isCursorChanged).toBe(false);
  });

  it("does not show another project's filtered rows while a project switch loads", async () => {
    mocks.searchWorkItems.mockResolvedValueOnce(makeResult(["a1"]));
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) =>
        useGetWorkItems({
          projectId,
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "priority:high",
          sort: "key",
          dir: "asc",
        }),
      { wrapper: createWrapper(), initialProps: { projectId: "proj-a" } },
    );
    await waitFor(() =>
      expect(result.current.data).toEqual(makeResult(["a1"])),
    );
    const second = deferred<WorkItemsResult>();
    mocks.searchWorkItems.mockReturnValueOnce(second.promise);
    rerender({ projectId: "proj-b" });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeUndefined();
  });
});

describe("useGetWorkItems: a filter matching more than one page", () => {
  beforeEach(() => {
    mocks.searchWorkItems.mockReset();
  });

  const pageOf = (
    ids: string[],
    hasMore: boolean,
    nextCursor: string | null,
  ) => ({
    items: ids.map((id) => ({ id })),
    hasPartialFailure: false,
    hasMore,
    nextCursor,
  });

  it("offers the next page, follows the server's cursor, and shows every page loaded", async () => {
    mocks.searchWorkItems
      .mockResolvedValueOnce(pageOf(["a1", "a2"], true, "cursor-1"))
      .mockResolvedValueOnce(pageOf(["a3"], false, null));
    const { result } = renderHook(
      () =>
        useGetWorkItems({
          projectId: "proj-a",
          projectSlug: "OPS",
          workspaceId: "ws-1",
          filter: "priority:high",
          sort: "key",
          dir: "asc",
        }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    expect(result.current.hasNextPage).toBe(true);
    expect(result.current.data?.hasMore).toBe(true);
    expect(mocks.searchWorkItems.mock.calls[0]?.[0].cursor).toBeUndefined();

    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.items).toHaveLength(3));
    expect(mocks.searchWorkItems.mock.calls[1]?.[0].cursor).toBe("cursor-1");
    expect(result.current.data?.items.map((item) => item.id)).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
    expect(result.current.hasNextPage).toBe(false);
    expect(result.current.data?.hasMore).toBe(false);
  });

  it("never offers a next page for the unfiltered list read", async () => {
    mocks.getWorkItems.mockResolvedValue(makeResult(["a1"]));
    const { result } = renderHook(
      () => useGetWorkItems({ projectId: "proj-a", sort: "key", dir: "asc" }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(false);
  });
});

describe("canonical unfiltered cursor traversal", () => {
  beforeEach(() => mocks.getWorkItems.mockReset());
  const page = (ids: string[], cursor: string | null, partial = false) => ({
    ...makeResult(ids),
    hasMore: Boolean(cursor),
    nextCursor: cursor,
    hasPartialFailure: partial,
  });
  it("accumulates server order, deduplicates live overlaps and retains partial validation", async () => {
    mocks.getWorkItems
      .mockResolvedValueOnce(page(["b", "a"], "next"))
      .mockResolvedValueOnce(page(["a", "c"], null, true));
    const { result } = renderHook(
      () => useGetWorkItems({ projectId: "p", sort: "title", dir: "desc" }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await result.current.fetchNextPage();
    await waitFor(() =>
      expect(result.current.data?.items.map((x) => x.id)).toEqual([
        "b",
        "a",
        "c",
      ]),
    );
    expect(mocks.getWorkItems).toHaveBeenLastCalledWith("p", "title", "desc", {
      cursor: "next",
      signal: expect.any(AbortSignal),
    });
    expect(result.current.data?.hasPartialFailure).toBe(true);
    expect(result.current.hasNextPage).toBe(false);
  });
  it("sort changes restart at the first cursor without treating previous pages as the new ordering", async () => {
    mocks.getWorkItems
      .mockResolvedValueOnce(page(["a"], "next"))
      .mockResolvedValueOnce(page(["b"], null));
    const { result, rerender } = renderHook(
      ({ sort }: { sort: "key" | "title" }) =>
        useGetWorkItems({ projectId: "p", sort, dir: "asc" }),
      {
        wrapper: createWrapper(),
        initialProps: { sort: "key" as "key" | "title" },
      },
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    const pending = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(pending.promise);
    rerender({ sort: "title" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.hasNextPage).toBe(false);
    expect(result.current.data?.items).toHaveLength(2);
    pending.resolve(page(["b", "a"], null));
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
    expect(mocks.getWorkItems).toHaveBeenLastCalledWith("p", "title", "asc", {
      cursor: undefined,
      signal: expect.any(AbortSignal),
    });
    expect(result.current.data?.items.map((item) => item.id)).toEqual([
      "b",
      "a",
    ]);
  });
  it("retains loaded rows after recoverable next-page failure and retries the same cursor", async () => {
    mocks.getWorkItems
      .mockResolvedValueOnce(page(["a"], "next"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(page(["b"], null));
    const { result } = renderHook(
      () => useGetWorkItems({ projectId: "p", sort: "key", dir: "asc" }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.isLoadMoreError).toBe(true));
    expect(result.current.isError).toBe(false);
    expect(result.current.data?.items.map((x) => x.id)).toEqual(["a"]);
    await result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    expect(
      mocks.getWorkItems.mock.calls.slice(1).map((call) => call[3]),
    ).toEqual([
      { cursor: "next", signal: expect.any(AbortSignal) },
      { cursor: "next", signal: expect.any(AbortSignal) },
    ]);
  });
  it.each([403, 404])(
    "hides cached rows after a fresh %s next-page denial",
    async (status) => {
      const { HttpError } = await import("@/lib/http-error");
      mocks.getWorkItems
        .mockResolvedValueOnce(page(["secret"], "next"))
        .mockRejectedValueOnce(new HttpError(status, "denied"));
      const { result } = renderHook(
        () => useGetWorkItems({ projectId: "p", sort: "key", dir: "asc" }),
        { wrapper: createWrapper() },
      );
      await waitFor(() => expect(result.current.hasNextPage).toBe(true));
      await result.current.fetchNextPage();
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.data).toBeUndefined();
      expect(result.current.hasNextPage).toBe(false);
    },
  );
  it.each([null, "next"])(
    "terminates missing or repeated cursor %s without discarding accumulated rows",
    async (cursor) => {
      mocks.getWorkItems
        .mockResolvedValueOnce(page(["a"], "next"))
        .mockResolvedValueOnce({ ...page(["b"], cursor), hasMore: true });
      const { result } = renderHook(
        () => useGetWorkItems({ projectId: "p", sort: "key", dir: "asc" }),
        { wrapper: createWrapper() },
      );
      await waitFor(() => expect(result.current.hasNextPage).toBe(true));
      await result.current.fetchNextPage();
      await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
      expect(result.current.hasNextPage).toBe(false);
      expect(result.current.data?.hasMore).toBe(true);
      expect(result.current.isLoadMoreError).toBe(true);
    },
  );
});

describe("useGetWorkItems: stable select (G11 side pane)", () => {
  beforeEach(() => {
    mocks.getWorkItems.mockReset();
  });

  it("does not re-derive the rows when the hook re-renders without a data change", async () => {
    let reads = 0;
    const page = makeResult(["a", "b"]);
    const rows = page.items;
    // Counts every pass the select makes over the page's rows.
    Object.defineProperty(page, "items", {
      get: () => {
        reads += 1;
        return rows;
      },
    });
    mocks.getWorkItems.mockResolvedValue(page);
    const { result, rerender } = renderHook(
      ({ tick }: { tick: number }) => {
        void tick;
        return useGetWorkItems({
          projectId: "project-1",
          sort: "key",
          dir: "asc",
        });
      },
      { wrapper: createWrapper(), initialProps: { tick: 0 } },
    );
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    const settled = result.current.data;
    const readsWhenSettled = reads;

    // Opening the side pane re-renders the route; the rows must not be derived again.
    rerender({ tick: 1 });
    rerender({ tick: 2 });

    expect(result.current.data).toBe(settled);
    expect(reads).toBe(readsWhenSettled);
  });

  it("keeps restartFromFirstPage and refreshChangedList referentially stable across re-renders", async () => {
    mocks.getWorkItems.mockResolvedValue(makeResult(["a", "b"]));
    const { result, rerender } = renderHook(
      ({ tick }: { tick: number }) => {
        void tick;
        return useGetWorkItems({
          projectId: "project-1",
          sort: "key",
          dir: "asc",
        });
      },
      { wrapper: createWrapper(), initialProps: { tick: 0 } },
    );
    await waitFor(() => expect(result.current.data?.items).toHaveLength(2));
    const initialRestart = result.current.restartFromFirstPage;
    const initialRefresh = result.current.refreshChangedList;

    rerender({ tick: 1 });
    rerender({ tick: 2 });

    expect(result.current.restartFromFirstPage).toBe(initialRestart);
    expect(result.current.refreshChangedList).toBe(initialRefresh);
  });
});
