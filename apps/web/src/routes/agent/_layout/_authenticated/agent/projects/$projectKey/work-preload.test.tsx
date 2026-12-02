import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  workItemsPanelLoaded: vi.fn(),
  reads: Promise.resolve(),
  prefetchWorkListData: vi.fn(),
  waitForWorkListFirstPaint: vi.fn(),
}));

vi.mock("@/lib/work-list-prefetch", () => ({
  prefetchWorkListData: (...args: unknown[]) =>
    mocks.prefetchWorkListData(...args),
}));
vi.mock("@/lib/work-list-first-paint", () => ({
  WORK_LIST_FIRST_PAINT_WAIT_MS: 300,
  waitForWorkListFirstPaint: (...args: unknown[]) =>
    mocks.waitForWorkListFirstPaint(...args),
}));

vi.mock("@/components/work-item/work-items-panel", () => {
  mocks.workItemsPanelLoaded();
  return { default: () => null };
});

import { Route } from "./work";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe("work list route preload", () => {
  afterEach(() => {
    vi.doUnmock("@/components/work-item/work-items-panel");
  });

  it("starts loading the list panel during route beforeLoad", async () => {
    mocks.workItemsPanelLoaded.mockClear();

    await Route.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "list", sort: "key", dir: "asc" },
      cause: "preload",
    } as never);
    await vi.waitFor(() =>
      expect(mocks.workItemsPanelLoaded).toHaveBeenCalledOnce(),
    );
  });

  it("hands the list's reads to the loader, which holds the first paint for them", async () => {
    mocks.prefetchWorkListData.mockReturnValue(mocks.reads);
    const wait = Promise.resolve();
    mocks.waitForWorkListFirstPaint.mockReturnValue(wait);

    const context = await Route.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "list", sort: "key", dir: "asc" },
      cause: "enter",
    } as never);
    expect(context).toEqual({ workListFirstPaint: mocks.reads });

    const loader = Route.options.loader as (context: never) => unknown;
    const loaded = loader({
      context: { workListFirstPaint: mocks.reads },
      cause: "enter",
    } as never);
    expect(mocks.waitForWorkListFirstPaint).toHaveBeenCalledWith({
      cause: "enter",
      reads: mocks.reads,
    });
    expect(loaded).toBe(wait);
  });

  it("does not hold other layouts or a search change for the reads", async () => {
    mocks.prefetchWorkListData.mockReturnValue(mocks.reads);
    for (const [layout, cause] of [
      ["table", "enter"],
      ["board", "enter"],
      ["list", "stay"],
    ] as const) {
      const context = await Route.options.beforeLoad?.({
        context: { queryClient: new QueryClient(), session: null },
        params: { projectKey: "WLP" },
        search: { layout, sort: "key", dir: "asc" },
        cause,
      } as never);
      expect(context).toEqual({ workListFirstPaint: undefined });
    }
  });

  it("waits for the list panel module on grouped-list entry without blocking stay or table", async () => {
    vi.resetModules();
    const panelImport = deferred<{ default: () => null }>();
    const reads = deferred();
    mocks.prefetchWorkListData.mockReturnValue(reads.promise);
    vi.doMock(
      "@/components/work-item/work-items-panel",
      () => panelImport.promise,
    );

    const { Route: FreshRoute } = await import("./work");

    const stayContext = FreshRoute.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "list", sort: "key", dir: "asc" },
      cause: "stay",
    } as never) as unknown as { workListFirstPaint: Promise<void> | undefined };
    expect(stayContext.workListFirstPaint).toBeUndefined();

    const tableContext = FreshRoute.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "table", sort: "key", dir: "asc" },
      cause: "enter",
    } as never) as unknown as { workListFirstPaint: Promise<void> | undefined };
    expect(tableContext.workListFirstPaint).toBeUndefined();

    const listContext = FreshRoute.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "list", sort: "key", dir: "asc" },
      cause: "enter",
    } as never) as unknown as { workListFirstPaint: Promise<void> | undefined };

    expect(listContext.workListFirstPaint).toBeInstanceOf(Promise);
    let settled = false;
    void listContext.workListFirstPaint?.then(() => {
      settled = true;
    });
    reads.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    panelImport.resolve({ default: () => null });
    await expect(listContext.workListFirstPaint).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it("settles workListFirstPaint to undefined even if the panel module import rejects", async () => {
    vi.resetModules();
    const panelImport = deferred<{ default: () => null }>();
    const reads = Promise.resolve();
    mocks.prefetchWorkListData.mockReturnValue(reads);
    vi.doMock(
      "@/components/work-item/work-items-panel",
      () => panelImport.promise,
    );

    const { Route: FreshRoute } = await import("./work");
    const listContext = FreshRoute.options.beforeLoad?.({
      context: { queryClient: new QueryClient(), session: null },
      params: { projectKey: "WLP" },
      search: { layout: "list", sort: "key", dir: "asc" },
      cause: "enter",
    } as never) as unknown as { workListFirstPaint: Promise<void> | undefined };

    expect(listContext.workListFirstPaint).toBeInstanceOf(Promise);
    panelImport.reject(new Error("chunk failed"));
    await expect(listContext.workListFirstPaint).resolves.toBeUndefined();
  });
});
