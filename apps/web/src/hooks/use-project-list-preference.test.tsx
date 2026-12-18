import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectListPreferenceValue } from "@/components/project-list/project-list-order";
import {
  getProjectListEntry,
  resetProjectListPreferenceEntries,
} from "@/components/project-list/project-list-preference-store";
import { AuthContext } from "@/components/providers/auth-provider";
import { HttpError } from "@/lib/http-error";
import { useProjectListPreference } from "./use-project-list-preference";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  getSession: vi.fn(),
  sessionUserId: "user-1",
  sessionId: "session-user-1",
  namespacesLoaded: true,
  whenNamespacesLoaded: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/fetchers/user-settings/project-list-preference", () => ({
  getWorkspaceProjectListPreference: mocks.get,
  patchWorkspaceProjectListPreference: mocks.patch,
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    error: mocks.toastError,
    warning: mocks.toastWarning,
    success: vi.fn(),
    info: mocks.toastInfo,
  },
}));

vi.mock("@/lib/i18n", () => ({
  areAllNamespacesLoaded: () => mocks.namespacesLoaded,
  whenAllNamespacesLoaded: () => mocks.whenNamespacesLoaded(),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: {
        user: { id: mocks.sessionUserId },
        session: { id: mocks.sessionId },
      },
    }),
    getSession: () => mocks.getSession(),
  },
}));

const REVISION_EMPTY = "e".repeat(43);
const REVISION_ONE = "f".repeat(43);

function customValue(
  order: string[],
  pinnedIds: string[] = [],
): ProjectListPreferenceValue {
  return { sort: "custom", kind: "all", pinnedIds, order };
}

function serverHas(
  value: ProjectListPreferenceValue | null,
  revision = REVISION_EMPTY,
) {
  mocks.get.mockResolvedValue({ value, revision });
}

function cacheKey(userId: string, workspaceId: string) {
  return `taskdesk:project-list-cache:${userId}${workspaceId}`;
}

function dirtyKey(userId: string, workspaceId: string) {
  return `taskdesk:preference-dirty:${userId}:project-list:${workspaceId}`;
}

function switchableWrapper(initial: string | null, workspaceId = "ws-1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const current = { userId: initial, workspaceId };
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider
          value={{
            user: current.userId ? ({ id: current.userId } as never) : null,
            isLoading: false,
            refetchUser: async () => {},
          }}
        >
          {children}
        </AuthContext.Provider>
      </QueryClientProvider>
    );
  }
  return { Wrapper, current, queryClient };
}

describe("useProjectListPreference", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.get.mockReset();
    mocks.patch.mockReset();
    mocks.toastError.mockReset();
    mocks.toastWarning.mockReset();
    mocks.toastInfo.mockReset();
    mocks.getSession.mockReset();
    mocks.getSession.mockImplementation(async () => ({
      data: {
        user: { id: mocks.sessionUserId },
        session: { id: mocks.sessionId },
      },
      error: null,
    }));
    mocks.sessionUserId = "user-1";
    mocks.sessionId = "session-user-1";
    mocks.namespacesLoaded = true;
    mocks.whenNamespacesLoaded.mockReset();
    mocks.whenNamespacesLoaded.mockResolvedValue(undefined);
    resetProjectListPreferenceEntries();
    mocks.patch.mockResolvedValue({
      value: null,
      revision: REVISION_ONE,
    });
    serverHas(null);
    // jsdom never fires a paint event: the deferred read would otherwise wait for the
    // 5 s fallback. Pretend first paint happened and run idle callbacks at once.
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([
      { name: "first-contentful-paint" } as PerformanceEntry,
    ]);
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
      callback();
      return 1;
    });
    vi.stubGlobal("cancelIdleCallback", () => {});
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shares one scoped query across two mounted surfaces", async () => {
    const { Wrapper } = switchableWrapper("user-1");
    const first = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    const second = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(first.result.current.settled).toBe(true);
    expect(second.result.current.settled).toBe(true);
    first.unmount();
    second.unmount();
  });

  it("adopts the server value after a successful read", async () => {
    serverHas(customValue(["p2", "p1"], ["p3"]), REVISION_ONE);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(
      () => expect(result.current.value.order).toEqual(["p2", "p1"]),
      { timeout: 3_000 },
    );
    expect(result.current.value.pinnedIds).toEqual(["p3"]);
    expect(result.current.revision).toBe(REVISION_ONE);
    expect(result.current.unsent).toBe(false);
  });

  it("applies a pin intent optimistically and writes it with the base revision", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    mocks.patch.mockResolvedValue({
      value: customValue([], ["p1"]),
      revision: "g".repeat(43),
    });
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(result.current.unsent).toBe(true);

    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith("ws-1", {
        value: customValue([], ["p1"]),
        ifRevision: REVISION_EMPTY,
      }),
    );
    await waitFor(() => expect(result.current.unsent).toBe(false));
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();
  });

  it("refuses an intent above the 512-reference bound without writing anything", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    const oversized = customValue(
      Array.from({ length: 513 }, (_, index) => `p${index}`),
    );
    act(() => {
      expect(result.current.save(oversized)).toBe(false);
    });
    expect(result.current.value.order).toEqual([]);
    expect(result.current.unsent).toBe(false);
    expect(mocks.patch).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        expect.stringMatching(/.+/u),
      ),
    );
  });

  it("keeps an offline write unsent and retries it after the next successful read", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    mocks.patch.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    // The failed write stays unsent and dirty instead of reverting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(result.current.unsent).toBe(true);
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBe("1");

    // The unsent intent survives in the user-attributed browser copy for the next load.
    const cached = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as {
      v?: number;
      unsent?: string;
      ownerTabId?: string;
      value?: { pinnedIds?: string[] };
    };
    expect(cached.v).toBe(2);
    expect(cached.unsent).toBe("value");
    expect(cached.ownerTabId).toEqual(expect.any(String));
    expect(cached.value?.pinnedIds).toEqual(["p1"]);
  });

  it("restores a reloaded dirty intent as unsent before the next sync", async () => {
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        v: 2,
        value: customValue([], ["p1"]),
        revision: REVISION_ONE,
        unsent: "value",
      }),
    );
    localStorage.setItem(dirtyKey("user-1", "ws-1"), "1");
    mocks.get.mockImplementation(() => new Promise(() => {}));

    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(result.current.unsent).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(result.current.unsent).toBe(true);
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("pushes an unsent intent again when a refetch confirms the base revision", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper, queryClient } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    mocks.patch.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(result.current.unsent).toBe(true);

    mocks.patch.mockResolvedValue({
      value: customValue([], ["p1"]),
      revision: "g".repeat(43),
    });
    serverHas(null, REVISION_EMPTY);
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.unsent).toBe(false));
    // No conflict adoption: the retried write is the acknowledged state.
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it("adopts the server state on a 409 conflict and surfaces it", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    // Another session already moved the list; the conflict refetch finds their pins.
    serverHas(customValue([], ["p9"]), "h".repeat(43));
    mocks.patch.mockRejectedValueOnce(new HttpError(409, "conflict"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p9"]),
      { timeout: 3_000 },
    );
    expect(mocks.toastWarning).toHaveBeenCalled();
  });

  it("drops a 404-rejected value without replaying it and invalidates projects", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    mocks.patch.mockRejectedValueOnce(new HttpError(404, "not found"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
    // No automatic replay of the rejected IDs.
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("reverts to the confirmed server state on a terminal 422", async () => {
    serverHas(customValue([], ["p7"]), REVISION_ONE);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p7"]),
      {
        timeout: 3_000,
      },
    );

    mocks.patch.mockRejectedValueOnce(new HttpError(422, "invalid"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.value.pinnedIds).toEqual(["p7"]));
    expect(result.current.unsent).toBe(false);
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("reverts a reloaded dirty write to the confirmed server state when it is refused", async () => {
    const serverValue = customValue([], ["p7"]);
    serverHas(serverValue, REVISION_ONE);
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        v: 2,
        value: customValue([], ["p1"]),
        revision: REVISION_ONE,
        unsent: "value",
      }),
    );
    localStorage.setItem(dirtyKey("user-1", "ws-1"), "1");
    mocks.patch.mockRejectedValueOnce(new HttpError(422, "invalid"));

    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    expect(result.current.value.pinnedIds).toEqual(["p1"]);

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p7"]),
      { timeout: 3_000 },
    );
    expect(result.current.unsent).toBe(false);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("seeds the first paint from the user-attributed browser copy", () => {
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        value: customValue(["p2"], ["p1"]),
        revision: REVISION_ONE,
      }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    // Before any server read, the cached arrangement already renders.
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(result.current.value.order).toEqual(["p2"]);
  });

  it("trims disappeared project references from the browser copy without writing", async () => {
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        value: {
          sort: "custom",
          kind: "all",
          pinnedIds: ["p1", "revoked-pin"],
          order: ["p2", "revoked-order"],
        },
        revision: REVISION_ONE,
      }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    expect(result.current.value.pinnedIds).toEqual(["p1", "revoked-pin"]);

    act(() => {
      result.current.trimToProjects(["p1", "p2"]);
    });
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(result.current.value.order).toEqual(["p2"]);
    const cached = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as { value?: { pinnedIds?: string[]; order?: string[] } };
    expect(cached.value?.pinnedIds).toEqual(["p1"]);
    expect(cached.value?.order).toEqual(["p2"]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("never reads another user's browser copy", () => {
    localStorage.setItem(
      cacheKey("user-2", "ws-1"),
      JSON.stringify({
        value: customValue(["p2"], ["p1"]),
        revision: REVISION_ONE,
      }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(result.current.value.order).toEqual([]);
  });

  it("quarantines a queued write across an account switch", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper, current } = switchableWrapper("user-1");
    const { result, rerender } = renderHook(
      () => useProjectListPreference("ws-1"),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    // A slow write starts for user-1 and the account switches before it settles.
    let settlePatch: ((value: unknown) => void) | undefined;
    mocks.patch.mockImplementation(
      () =>
        new Promise((resolve) => {
          settlePatch = resolve;
        }),
    );
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));

    current.userId = "user-2";
    mocks.sessionUserId = "user-2";
    mocks.sessionId = "session-user-2";
    rerender();
    settlePatch?.({
      value: customValue([], ["p1"]),
      revision: "g".repeat(43),
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // No second write may fire under user-2's session, and user-2 sees the default.
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(result.current.value.pinnedIds).toEqual([]);
  });

  it("does not send after the last surface for the workspace unmounts", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const first = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(first.result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    // Queue behind a slow first write, then unmount before the chain advances.
    let settleFirst: ((value: unknown) => void) | undefined;
    mocks.patch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleFirst = resolve;
        }),
    );
    act(() => {
      first.result.current.save(customValue([], ["p1"]));
    });
    // The first write must actually be in flight; only unstarted chain links collapse.
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    act(() => {
      first.result.current.save(customValue([], ["p1", "p2"]));
    });

    first.unmount();
    settleFirst?.({ value: null, revision: "x".repeat(43) });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // The second intent stayed quarantined in the browser copy instead of firing.
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBe("1");
  });

  it("reset clears optimistically and writes a null value", async () => {
    serverHas(customValue([], ["p1"]), REVISION_ONE);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p1"]),
      {
        timeout: 3_000,
      },
    );

    mocks.patch.mockResolvedValue({ value: null, revision: REVISION_EMPTY });
    act(() => {
      expect(result.current.reset()).toBe(true);
    });
    expect(result.current.value.pinnedIds).toEqual([]);
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith("ws-1", { value: null }),
    );
    await waitFor(() => expect(result.current.unsent).toBe(false));
  });

  it("holds a cold-start edit until an empty first read confirms its revision base", async () => {
    let resolveRead:
      | ((value: { value: null; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    // No unversioned replacement may leave the browser before the scoped GET lands.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(result.current.unsent).toBe(true);

    mocks.patch.mockResolvedValue({
      value: customValue([], ["p1"]),
      revision: "g".repeat(43),
    });
    resolveRead?.({ value: null, revision: REVISION_EMPTY });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: customValue([], ["p1"]),
      ifRevision: REVISION_EMPTY,
    });
    await waitFor(() => expect(result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it("never overwrites a non-empty server arrangement from a cold browser", async () => {
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    // The person picks Name A–Z before the first scoped GET resolves.
    act(() => {
      expect(
        result.current.save({
          sort: "name_asc",
          kind: "all",
          pinnedIds: [],
          order: [],
        }),
      ).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();

    resolveRead?.({
      value: customValue(["p2"], ["p9"]),
      revision: REVISION_ONE,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p9"]),
      {
        timeout: 3_000,
      },
    );
    expect(result.current.value.order).toEqual(["p2"]);
    expect(result.current.unsent).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalled();
  });

  it("defers a cold-reload conflict toast until the deferred namespaces load", async () => {
    let releaseNamespaces!: () => void;
    const namespaces = new Promise<void>((resolve) => {
      releaseNamespaces = resolve;
    });
    mocks.namespacesLoaded = false;
    mocks.whenNamespacesLoaded.mockReturnValue(namespaces);
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    act(() => {
      expect(
        result.current.save({
          sort: "name_asc",
          kind: "all",
          pinnedIds: [],
          order: [],
        }),
      ).toBe(true);
    });
    await waitFor(() => expect(resolveRead).toBeDefined());
    resolveRead?.({
      value: customValue(["p2"], ["p9"]),
      revision: REVISION_ONE,
    });
    await waitFor(() => expect(result.current.error?.kind).toBe("conflict"), {
      timeout: 3_000,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    mocks.namespacesLoaded = true;
    releaseNamespaces();
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledTimes(1));
  });

  it("defers a retrying sync notice until namespaces load", async () => {
    let releaseNamespaces!: () => void;
    const namespaces = new Promise<void>((resolve) => {
      releaseNamespaces = resolve;
    });
    mocks.namespacesLoaded = false;
    mocks.whenNamespacesLoaded.mockReturnValue(namespaces);
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    mocks.patch.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.toastInfo).not.toHaveBeenCalled();

    mocks.namespacesLoaded = true;
    releaseNamespaces();
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledTimes(1));
  });

  it("does not fire a deferred toast after its surface unmounts", async () => {
    let releaseNamespaces!: () => void;
    const namespaces = new Promise<void>((resolve) => {
      releaseNamespaces = resolve;
    });
    mocks.namespacesLoaded = false;
    mocks.whenNamespacesLoaded.mockReturnValue(namespaces);
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result, unmount } = renderHook(
      () => useProjectListPreference("ws-1"),
      { wrapper: Wrapper },
    );

    act(() => {
      expect(
        result.current.save({
          sort: "name_asc",
          kind: "all",
          pinnedIds: [],
          order: [],
        }),
      ).toBe(true);
    });
    await waitFor(() => expect(resolveRead).toBeDefined());
    resolveRead?.({
      value: customValue(["p2"], ["p9"]),
      revision: REVISION_ONE,
    });
    await waitFor(() => expect(result.current.error?.kind).toBe("conflict"), {
      timeout: 3_000,
    });
    unmount();
    releaseNamespaces();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it("holds a warm write after a scoped 404 until a fresh read confirms state", async () => {
    const saved = customValue([], ["p2"]);
    serverHas(saved, REVISION_ONE);
    const { Wrapper, queryClient } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p2"]),
      { timeout: 3_000 },
    );
    expect(result.current.revision).toBe(REVISION_ONE);

    mocks.get.mockRejectedValueOnce(new HttpError(404, "not found"));
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(result.current.revision).toBeUndefined());
    expect(result.current.value.pinnedIds).toEqual([]);

    let resolveRestored:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    const restoredRead = new Promise<{
      value: unknown;
      revision: string;
    }>((resolve) => {
      resolveRestored = resolve;
    });
    mocks.get.mockImplementation(() => restoredRead);
    act(() => {
      expect(
        result.current.save({
          sort: "name_asc",
          kind: "all",
          pinnedIds: [],
          order: [],
        }),
      ).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(3),
      { timeout: 3_000 },
    );

    resolveRestored?.({ value: saved, revision: REVISION_ONE });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p2"]),
      { timeout: 3_000 },
    );
    expect(result.current.unsent).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalled();
  });

  it("does not repopulate state from a PATCH acknowledgement that settles after scope denial", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper, queryClient } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    let settlePatch: ((value: unknown) => void) | undefined;
    mocks.patch.mockImplementation(
      () =>
        new Promise((resolve) => {
          settlePatch = resolve;
        }),
    );
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));

    mocks.get.mockRejectedValueOnce(new HttpError(404, "not found"));
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(result.current.revision).toBeUndefined());
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(localStorage.getItem(cacheKey("user-1", "ws-1"))).toBeNull();
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();

    // A delayed commit acknowledgement from before the denial must stay fenced off.
    mocks.get.mockImplementation(() => new Promise(() => {}));
    settlePatch?.({
      value: customValue([], ["p1"]),
      revision: REVISION_ONE,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const entry = getProjectListEntry("user-1", "ws-1");
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(result.current.revision).toBeUndefined();
    expect(entry.serverLoaded).toBe(false);
    expect(entry.serverValue.pinnedIds).toEqual([]);
    expect(localStorage.getItem(cacheKey("user-1", "ws-1"))).toBeNull();
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();
  });

  it("does not repopulate state from a superseded acknowledgement after scope denial", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper, queryClient } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    let settleFirst: ((value: unknown) => void) | undefined;
    mocks.patch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleFirst = resolve;
        }),
    );
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    act(() => {
      expect(result.current.save(customValue([], ["p1", "p2"]))).toBe(true);
    });

    mocks.get.mockRejectedValueOnce(new HttpError(404, "not found"));
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(result.current.revision).toBeUndefined());
    expect(localStorage.getItem(cacheKey("user-1", "ws-1"))).toBeNull();

    // The first write was already superseded when access was denied. Its delayed
    // acknowledgement must not become a queue base or recreate the browser copy.
    mocks.get.mockImplementation(() => new Promise(() => {}));
    settleFirst?.({
      value: customValue([], ["p1"]),
      revision: REVISION_ONE,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const entry = getProjectListEntry("user-1", "ws-1");
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(result.current.revision).toBeUndefined();
    expect(entry.serverLoaded).toBe(false);
    expect(entry.serverValue.pinnedIds).toEqual([]);
    expect(entry.unsentBaseRevision).toBeUndefined();
    expect(localStorage.getItem(cacheKey("user-1", "ws-1"))).toBeNull();
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();
  });

  it("intersects a delayed adopted read with registered live projects before caching it", async () => {
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    // The live list shrinks while the scoped read is in flight.
    act(() => {
      result.current.trimToProjects(["p1"]);
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    resolveRead?.({
      value: {
        sort: "custom",
        kind: "all",
        pinnedIds: ["removed-pin"],
        order: ["p1", "removed-order"],
      },
      revision: REVISION_ONE,
    });

    await waitFor(() => expect(result.current.revision).toBe(REVISION_ONE), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual([]);
    expect(result.current.value.order).toEqual(["p1"]);
    const cached = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as {
      revision?: string;
      value?: { pinnedIds?: string[]; order?: string[] };
    };
    expect(cached.revision).toBeUndefined();
    expect(cached.value?.pinnedIds).toEqual([]);
    expect(cached.value?.order).toEqual(["p1"]);
  });

  it("reprojects the confirmed server value when the live project list catches up", async () => {
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    act(() => {
      result.current.trimToProjects(["p1"]);
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    resolveRead?.({
      value: customValue([], ["p2"]),
      revision: REVISION_ONE,
    });
    await waitFor(() => expect(result.current.revision).toBe(REVISION_ONE), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual([]);
    const clippedCache = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as { value?: { pinnedIds?: string[] } };
    expect(clippedCache.value?.pinnedIds).toEqual([]);

    act(() => {
      result.current.trimToProjects(["p1", "p2"]);
    });
    expect(result.current.value.pinnedIds).toEqual(["p2"]);
    expect(mocks.get).toHaveBeenCalledTimes(1);

    const next = {
      ...result.current.value,
      sort: "name_asc" as const,
    };
    mocks.patch.mockResolvedValue({
      value: next,
      revision: "g".repeat(43),
    });
    act(() => {
      expect(result.current.save(next)).toBe(true);
    });
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith("ws-1", {
        value: {
          sort: "name_asc",
          kind: "all",
          pinnedIds: ["p2"],
          order: [],
        },
        ifRevision: REVISION_ONE,
      }),
    );
  });

  it("holds an edit made while the live list misses a confirmed pin until it catches up", async () => {
    serverHas(customValue([], ["p2"]), REVISION_ONE);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    act(() => {
      result.current.trimToProjects(["p1"]);
    });
    await waitFor(() => expect(result.current.revision).toBe(REVISION_ONE), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual([]);

    const completeValue = {
      sort: "name_asc" as const,
      kind: "all" as const,
      pinnedIds: ["p2"],
      order: [],
    };
    mocks.patch.mockResolvedValue({
      value: completeValue,
      revision: "g".repeat(43),
    });
    act(() => {
      expect(
        result.current.save({
          ...result.current.value,
          sort: "name_asc",
        }),
      ).toBe(true);
    });
    expect(result.current.value.sort).toBe("name_asc");
    expect(result.current.value.pinnedIds).toEqual([]);

    // While the live list still lacks p2, no clipped replacement may reach the API.
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();
    const clippedCache = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as { unsent?: string; value?: { pinnedIds?: string[] } };
    expect(clippedCache.unsent).toBe("value");
    expect(clippedCache.value?.pinnedIds).toEqual([]);

    act(() => {
      result.current.trimToProjects(["p1", "p2"]);
    });
    expect(result.current.value.sort).toBe("name_asc");
    expect(result.current.value.pinnedIds).toEqual(["p2"]);

    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenCalledWith("ws-1", {
      value: completeValue,
      ifRevision: REVISION_ONE,
    });
    await waitFor(() => expect(result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
  });

  it("does not replay a clipped dirty draft after a reload before live catch-up", async () => {
    const serverValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: ["p2"],
      order: [],
    };
    serverHas(serverValue, "rev1");
    const firstEnvironment = switchableWrapper("user-1");
    const first = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: firstEnvironment.Wrapper,
    });
    act(() => {
      first.result.current.trimToProjects(["p1"]);
    });
    await waitFor(() => expect(first.result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    expect(first.result.current.value.pinnedIds).toEqual([]);

    act(() => {
      expect(
        first.result.current.save({
          ...first.result.current.value,
          sort: "name_asc",
        }),
      ).toBe(true);
    });
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();
    const clippedCache = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as {
      revision?: string;
      unsent?: string;
      value?: { pinnedIds?: string[]; order?: string[] };
    };
    expect(clippedCache.unsent).toBe("value");
    expect(clippedCache.revision).toBeUndefined();
    expect(clippedCache.value?.pinnedIds).toEqual([]);
    expect(clippedCache.value?.order).toEqual([]);

    first.unmount();
    resetProjectListPreferenceEntries();
    mocks.get.mockClear();
    mocks.patch.mockClear();
    serverHas(serverValue, "rev1");

    const reloadedEnvironment = switchableWrapper("user-1");
    const reloaded = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: reloadedEnvironment.Wrapper,
    });
    act(() => {
      reloaded.result.current.trimToProjects(["p1", "p2"]);
    });
    await waitFor(
      () => expect(reloaded.result.current.error?.kind).toBe("conflict"),
      { timeout: 3_000 },
    );
    expect(reloaded.result.current.value.pinnedIds).toEqual(["p2"]);
    expect(reloaded.result.current.revision).toBe("rev1");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    reloaded.unmount();
  });

  it("replays an intentional visible unpin with its confirmed base after a reload", async () => {
    const serverValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: ["p1", "p2"],
      order: [],
    };
    serverHas(serverValue, "rev1");
    const firstEnvironment = switchableWrapper("user-1");
    const first = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: firstEnvironment.Wrapper,
    });
    act(() => {
      first.result.current.trimToProjects(["p1", "p2"]);
    });
    await waitFor(
      () => expect(first.result.current.value.pinnedIds).toEqual(["p1", "p2"]),
      { timeout: 3_000 },
    );

    mocks.patch.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      expect(
        first.result.current.save({
          ...first.result.current.value,
          pinnedIds: ["p2"],
        }),
      ).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: { ...serverValue, pinnedIds: ["p2"] },
      ifRevision: "rev1",
    });
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalled(), {
      timeout: 3_000,
    });
    const offlineCache = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as {
      revision?: string;
      unsent?: string;
      value?: { pinnedIds?: string[] };
    };
    expect(offlineCache.unsent).toBe("value");
    expect(offlineCache.revision).toBe("rev1");
    expect(offlineCache.value?.pinnedIds).toEqual(["p2"]);

    first.unmount();
    resetProjectListPreferenceEntries();
    mocks.get.mockClear();
    mocks.patch.mockClear();
    serverHas(serverValue, "rev1");

    const reloadedEnvironment = switchableWrapper("user-1");
    const reloaded = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: reloadedEnvironment.Wrapper,
    });
    act(() => {
      reloaded.result.current.trimToProjects(["p1", "p2"]);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: { ...serverValue, pinnedIds: ["p2"] },
      ifRevision: "rev1",
    });
    reloaded.unmount();
  });

  it("preserves the relative order of two retained pins across a held sort edit", async () => {
    const serverValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: ["board", "fixture"],
      order: [],
    };
    serverHas(serverValue, "rev1");
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    act(() => {
      result.current.trimToProjects(["fixture"]);
    });
    await waitFor(() => expect(result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual(["fixture"]);

    const completeValue = {
      sort: "name_asc" as const,
      kind: "all" as const,
      pinnedIds: ["board", "fixture"],
      order: [],
    };
    mocks.patch.mockResolvedValue({ value: completeValue, revision: "rev2" });
    act(() => {
      expect(
        result.current.save({
          ...result.current.value,
          sort: "name_asc",
        }),
      ).toBe(true);
    });
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();

    act(() => {
      result.current.trimToProjects(["board", "fixture"]);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: completeValue,
      ifRevision: "rev1",
    });
  });

  it("preserves hidden order slots across held sort and reorder edits", async () => {
    const sortServerValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: [],
      order: ["board", "fixture"],
    };
    serverHas(sortServerValue, "rev1");
    const sortEnvironment = switchableWrapper("user-1");
    const sortEdit = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: sortEnvironment.Wrapper,
    });
    act(() => {
      sortEdit.result.current.trimToProjects(["fixture"]);
    });
    await waitFor(() => expect(sortEdit.result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    expect(sortEdit.result.current.value.order).toEqual(["fixture"]);

    const sortedCompleteValue = {
      sort: "name_asc" as const,
      kind: "all" as const,
      pinnedIds: [],
      order: ["board", "fixture"],
    };
    mocks.patch.mockResolvedValue({
      value: sortedCompleteValue,
      revision: "rev2",
    });
    act(() => {
      expect(
        sortEdit.result.current.save({
          ...sortEdit.result.current.value,
          sort: "name_asc",
        }),
      ).toBe(true);
    });
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();

    act(() => {
      sortEdit.result.current.trimToProjects(["board", "fixture"]);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: sortedCompleteValue,
      ifRevision: "rev1",
    });
    sortEdit.unmount();

    resetProjectListPreferenceEntries();
    localStorage.clear();
    mocks.get.mockClear();
    mocks.patch.mockClear();

    const reorderServerValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: [],
      order: ["a", "board", "b"],
    };
    serverHas(reorderServerValue, "rev1");
    const reorderEnvironment = switchableWrapper("user-1");
    const reorderEdit = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: reorderEnvironment.Wrapper,
    });
    act(() => {
      reorderEdit.result.current.trimToProjects(["a", "b"]);
    });
    await waitFor(
      () => expect(reorderEdit.result.current.revision).toBe("rev1"),
      { timeout: 3_000 },
    );
    expect(reorderEdit.result.current.value.order).toEqual(["a", "b"]);

    const reorderedCompleteValue = {
      sort: "custom" as const,
      kind: "all" as const,
      pinnedIds: [],
      order: ["b", "board", "a"],
    };
    mocks.patch.mockResolvedValue({
      value: reorderedCompleteValue,
      revision: "rev2",
    });
    act(() => {
      expect(
        reorderEdit.result.current.save({
          ...reorderEdit.result.current.value,
          order: ["b", "a"],
        }),
      ).toBe(true);
    });
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();

    act(() => {
      reorderEdit.result.current.trimToProjects(["a", "board", "b"]);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: reorderedCompleteValue,
      ifRevision: "rev1",
    });
    reorderEdit.unmount();
  });

  it("keeps an unseen pin ahead of a retained pin when a preceding live pin is removed", async () => {
    const serverValue = customValue([], ["a", "board", "fixture"]);
    serverHas(serverValue, "rev1");
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    act(() => {
      result.current.trimToProjects(["a", "fixture"]);
    });
    await waitFor(() => expect(result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    expect(result.current.value.pinnedIds).toEqual(["a", "fixture"]);

    const completeValue = customValue([], ["board", "fixture"]);
    mocks.patch.mockResolvedValue({ value: completeValue, revision: "rev2" });
    act(() => {
      expect(
        result.current.save({
          ...result.current.value,
          pinnedIds: ["fixture"],
        }),
      ).toBe(true);
    });
    await waitFor(
      () => expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2),
      { timeout: 3_000 },
    );
    expect(mocks.patch).not.toHaveBeenCalled();

    act(() => {
      result.current.trimToProjects(["a", "board", "fixture"]);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: completeValue,
      ifRevision: "rev1",
    });
  });

  it("keeps a dirty intent complete while projecting it through changing live projects", async () => {
    serverHas(customValue([], ["p2"]), REVISION_ONE);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    act(() => {
      result.current.trimToProjects(["p1", "p2"]);
    });
    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p2"]),
      { timeout: 3_000 },
    );

    mocks.patch.mockRejectedValueOnce(new HttpError(500, "offline"));
    act(() => {
      expect(
        result.current.save({ ...result.current.value, sort: "name_asc" }),
      ).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.unsent).toBe(true));

    act(() => {
      result.current.trimToProjects(["p1"]);
    });
    expect(result.current.value.pinnedIds).toEqual([]);
    const projectedCache = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as { value?: { pinnedIds?: string[] } };
    expect(projectedCache.value?.pinnedIds).toEqual([]);
    expect(
      getProjectListEntry("user-1", "ws-1").unsentValue?.pinnedIds,
    ).toEqual(["p2"]);

    act(() => {
      result.current.trimToProjects(["p1", "p2"]);
    });
    expect(result.current.value.pinnedIds).toEqual(["p2"]);
  });

  it("advances the confirmed base when an earlier write acknowledges behind a queued write", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper, queryClient } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    let settleFirst: ((value: unknown) => void) | undefined;
    let settleSecond: ((value: unknown) => void) | undefined;
    mocks.patch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleSecond = resolve;
          }),
      );
    const firstValue = customValue([], ["p1"]);
    const secondValue = customValue([], ["p1", "p2"]);
    act(() => {
      expect(result.current.save(firstValue)).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    act(() => {
      expect(result.current.save(secondValue)).toBe(true);
    });

    const firstAckRevision = "g".repeat(43);
    // The first write is committed even though the second is queued: its History target
    // is withdrawn immediately instead of waiting for the newest write to settle.
    const removeQueries = vi.spyOn(queryClient, "removeQueries");
    settleFirst?.({ value: firstValue, revision: firstAckRevision });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(removeQueries).toHaveBeenCalled());
    expect(removeQueries).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ["settings-history"],
      }),
    );
    const entry = getProjectListEntry("user-1", "ws-1");
    expect(entry.serverValue.pinnedIds).toEqual(["p1"]);
    expect(entry.serverLoaded).toBe(true);
    expect(entry.unsentBaseRevision).toBe(firstAckRevision);
    expect(mocks.patch).toHaveBeenLastCalledWith("ws-1", {
      value: secondValue,
      ifRevision: firstAckRevision,
    });
    settleSecond?.({ value: secondValue, revision: "h".repeat(43) });
    await waitFor(() => expect(result.current.unsent).toBe(false));
  });

  it("re-checks the active workspace after the asynchronous session guard", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result, rerender } = renderHook(
      ({ workspaceId }) => useProjectListPreference(workspaceId),
      { wrapper: Wrapper, initialProps: { workspaceId: "ws-1" } },
    );
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    let releaseSession: ((value: unknown) => void) | undefined;
    mocks.getSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSession = resolve;
        }),
    );
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(1));

    // The same person switches workspace while the session check is still pending.
    act(() => {
      rerender({ workspaceId: "ws-2" });
    });
    releaseSession?.({
      data: {
        user: { id: "user-1" },
        session: { id: "session-user-1" },
      },
      error: null,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(mocks.patch).not.toHaveBeenCalled();
    const oldEntry = getProjectListEntry("user-1", "ws-1");
    expect(oldEntry.unsentValue).not.toBeUndefined();
  });

  it("quarantines a write when the captured browser session no longer matches", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.settled).toBe(true), {
      timeout: 3_000,
    });

    // Another tab switches the live session after this surface captured user-1's session.
    mocks.sessionUserId = "user-2";
    mocks.sessionId = "session-user-2";
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(result.current.unsent).toBe(true);
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBe("1");
    expect(mocks.toastInfo).toHaveBeenCalled();
  });

  it("does not replay a clipped clean cache edit against a non-empty first read", async () => {
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        v: 2,
        value: customValue(["p1"]),
        revision: undefined,
      }),
    );
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    expect(result.current.value.order).toEqual(["p1"]);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));

    act(() => {
      expect(
        result.current.save({ ...result.current.value, sort: "name_asc" }),
      ).toBe(true);
    });
    resolveRead?.({
      value: customValue([], ["p2"]),
      revision: "rev1",
    });

    await waitFor(
      () => expect(result.current.value.pinnedIds).toEqual(["p2"]),
      { timeout: 3_000 },
    );
    expect(result.current.error?.kind).toBe("conflict");
    expect(result.current.unsent).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalled();
  });

  it("ignores the revision of an unversioned legacy cache record", () => {
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
        value: customValue([], ["p1"]),
        revision: REVISION_ONE,
        unsent: "value",
      }),
    );
    mocks.get.mockImplementation(() => new Promise(() => {}));
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });

    expect(result.current.value.pinnedIds).toEqual(["p1"]);
    expect(result.current.unsent).toBe(true);
    expect(result.current.revision).toBeUndefined();
    expect(
      getProjectListEntry("user-1", "ws-1").unsentBaseRevision,
    ).toBeUndefined();
  });

  it("inserts consecutive new pins ahead of an unseen stored pin", async () => {
    serverHas(customValue([], ["board"]), "rev1");
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    act(() => {
      result.current.trimToProjects(["fixture"]);
    });
    await waitFor(() => expect(result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    mocks.patch.mockImplementation(() => new Promise(() => {}));

    act(() => {
      expect(
        result.current.save(customValue([], ["fixture"]), ["fixture"]),
      ).toBe(true);
    });
    expect(
      getProjectListEntry("user-1", "ws-1").unsentValue?.pinnedIds,
    ).toEqual(["fixture", "board"]);

    act(() => {
      expect(
        result.current.save(customValue([], ["alpha", "fixture"]), [
          "alpha",
          "fixture",
        ]),
      ).toBe(true);
    });
    expect(
      getProjectListEntry("user-1", "ws-1").unsentValue?.pinnedIds,
    ).toEqual(["alpha", "fixture", "board"]);
  });

  it("keeps trailing unseen slots when moving visible pinned and ordered projects", async () => {
    serverHas(customValue([], ["a", "b", "board"]), "rev1");
    const pinnedEnvironment = switchableWrapper("user-1");
    const pinned = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: pinnedEnvironment.Wrapper,
    });
    act(() => {
      pinned.result.current.trimToProjects(["a", "b"]);
    });
    await waitFor(() => expect(pinned.result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    mocks.patch.mockImplementation(() => new Promise(() => {}));
    act(() => {
      expect(
        pinned.result.current.save(customValue([], ["b", "a"]), ["a", "b"]),
      ).toBe(true);
    });
    expect(
      getProjectListEntry("user-1", "ws-1").unsentValue?.pinnedIds,
    ).toEqual(["b", "a", "board"]);
    pinned.unmount();

    resetProjectListPreferenceEntries();
    localStorage.clear();
    mocks.get.mockClear();
    mocks.patch.mockClear();
    serverHas(customValue(["a", "b", "c", "board"], []), "rev1");
    const orderedEnvironment = switchableWrapper("user-1");
    const ordered = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: orderedEnvironment.Wrapper,
    });
    act(() => {
      ordered.result.current.trimToProjects(["a", "b", "c"]);
    });
    await waitFor(() => expect(ordered.result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    mocks.patch.mockImplementation(() => new Promise(() => {}));
    act(() => {
      expect(
        ordered.result.current.save(customValue(["c", "a", "b"], []), [
          "a",
          "b",
          "c",
        ]),
      ).toBe(true);
    });
    expect(getProjectListEntry("user-1", "ws-1").unsentValue?.order).toEqual([
      "c",
      "a",
      "b",
      "board",
    ]);
    ordered.unmount();
  });

  it("ignores a pre-reset first read that settles after the reset acknowledgement", async () => {
    let resolveRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1));
    mocks.patch.mockResolvedValue({ value: null, revision: REVISION_EMPTY });

    act(() => {
      expect(result.current.reset()).toBe(true);
    });
    await waitFor(() => expect(result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenCalledWith("ws-1", { value: null });

    resolveRead?.({
      value: customValue([], ["p1"]),
      revision: REVISION_ONE,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(result.current.value.pinnedIds).toEqual([]);
    expect(result.current.revision).toBe(REVISION_EMPTY);
    const cached = JSON.parse(
      localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}",
    ) as {
      revision?: string;
      value?: { pinnedIds?: string[] };
    };
    expect(cached.revision).toBe(REVISION_EMPTY);
    expect(cached.value?.pinnedIds).toEqual([]);
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();
  });

  it("preserves a foreign draft through clean reads and trims until reconciliation or authority", async () => {
    const readCache = () =>
      JSON.parse(localStorage.getItem(cacheKey("user-1", "ws-1")) ?? "{}") as {
        revision?: string;
        unsent?: string;
        ownerTabId?: string;
        value?: { pinnedIds?: string[] };
      };
    const seedForeignDraft = () => {
      localStorage.setItem(
        cacheKey("user-1", "ws-1"),
        JSON.stringify({
          v: 2,
          value: customValue([], ["foreign"]),
          revision: "revB",
          unsent: "value",
          ownerTabId: "foreign-tab",
        }),
      );
      localStorage.setItem(dirtyKey("user-1", "ws-1"), "1");
    };
    const expectForeignDraft = () => {
      expect(readCache()).toMatchObject({
        revision: "revB",
        unsent: "value",
        ownerTabId: "foreign-tab",
        value: { pinnedIds: ["foreign"] },
      });
      expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBe("1");
    };

    serverHas(null, "revA");
    const observerEnvironment = switchableWrapper("user-1");
    const observer = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: observerEnvironment.Wrapper,
    });
    await waitFor(() => expect(observer.result.current.revision).toBe("revA"), {
      timeout: 3_000,
    });

    let resolveStaleRead:
      | ((value: { value: unknown; revision: string }) => void)
      | undefined;
    mocks.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleRead = resolve;
        }),
    );
    let staleReadDone: Promise<void> | undefined;
    await act(async () => {
      staleReadDone = observerEnvironment.queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    seedForeignDraft();
    resolveStaleRead?.({ value: null, revision: "revA" });
    await act(async () => {
      await staleReadDone;
    });
    expectForeignDraft();

    serverHas(customValue([], ["p9"]), "revC");
    await act(async () => {
      await observerEnvironment.queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() => expect(observer.result.current.revision).toBe("revC"), {
      timeout: 3_000,
    });
    expectForeignDraft();

    observer.unmount();
    resetProjectListPreferenceEntries();
    const reloadedEnvironment = switchableWrapper("user-1");
    const reloaded = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: reloadedEnvironment.Wrapper,
    });
    await waitFor(
      () => expect(reloaded.result.current.value.pinnedIds).toEqual(["p9"]),
      { timeout: 3_000 },
    );
    expect(reloaded.result.current.revision).toBe("revC");
    expect(reloaded.result.current.unsent).toBe(false);
    expect(reloaded.result.current.error?.kind).toBe("conflict");
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled());
    expect(readCache()).toMatchObject({
      revision: "revC",
      value: { pinnedIds: ["p9"] },
    });
    expect(readCache().unsent).toBeUndefined();
    expect(readCache().ownerTabId).toBeUndefined();
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();

    seedForeignDraft();
    act(() => {
      reloaded.result.current.trimToProjects([]);
    });
    expectForeignDraft();
    act(() => {
      reloaded.result.current.trimToProjects(["p9"]);
    });
    expectForeignDraft();

    act(() => {
      expect(reloaded.result.current.reset()).toBe(true);
    });
    await waitFor(() => expect(reloaded.result.current.unsent).toBe(false), {
      timeout: 3_000,
    });
    expect(mocks.patch).toHaveBeenCalledWith("ws-1", { value: null });
    expect(readCache()).toMatchObject({
      revision: REVISION_ONE,
      value: { pinnedIds: [] },
    });
    expect(readCache().unsent).toBeUndefined();
    expect(readCache().ownerTabId).toBeUndefined();
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();

    seedForeignDraft();
    mocks.get.mockRejectedValueOnce(new HttpError(404, "not found"));
    await act(async () => {
      await reloadedEnvironment.queryClient.invalidateQueries({
        queryKey: ["me", "settings", "workspace-project-list"],
      });
    });
    await waitFor(() =>
      expect(localStorage.getItem(cacheKey("user-1", "ws-1"))).toBeNull(),
    );
    expect(localStorage.getItem(dirtyKey("user-1", "ws-1"))).toBeNull();
    reloaded.unmount();
  });

  it("uses a live project set passed to save before passive registration", async () => {
    serverHas(customValue([], ["board"]), "rev1");
    const { Wrapper } = switchableWrapper("user-1");
    const { result } = renderHook(() => useProjectListPreference("ws-1"), {
      wrapper: Wrapper,
    });
    await waitFor(() => expect(result.current.revision).toBe("rev1"), {
      timeout: 3_000,
    });
    mocks.patch.mockImplementation(() => new Promise(() => {}));

    act(() => {
      expect(
        result.current.save(customValue([], ["fixture"]), ["fixture"]),
      ).toBe(true);
    });
    expect(
      getProjectListEntry("user-1", "ws-1").unsentValue?.pinnedIds,
    ).toEqual(["fixture", "board"]);
  });
});
