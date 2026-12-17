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
  sessionUserId: "user-1",
  sessionId: "session-user-1",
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

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: {
        user: { id: mocks.sessionUserId },
        session: { id: mocks.sessionId },
      },
    }),
    getSession: vi.fn(async () => ({
      data: {
        user: { id: mocks.sessionUserId },
        session: { id: mocks.sessionId },
      },
      error: null,
    })),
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
    mocks.sessionUserId = "user-1";
    mocks.sessionId = "session-user-1";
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
    ) as { unsent?: string; value?: { pinnedIds?: string[] } };
    expect(cached.unsent).toBe("value");
    expect(cached.value?.pinnedIds).toEqual(["p1"]);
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

  it("refetches the confirmed server state when a reloaded dirty write is refused", async () => {
    const serverValue = customValue([], ["p7"]);
    serverHas(serverValue, REVISION_ONE);
    localStorage.setItem(
      cacheKey("user-1", "ws-1"),
      JSON.stringify({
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
    expect(mocks.get).toHaveBeenCalledTimes(2);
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

  it("retries a pre-first-read edit against the empty server revision instead of conflict-wiping it", async () => {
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

    // The edit and its first transport failure both happen before the deferred GET lands.
    mocks.patch.mockRejectedValueOnce(new Error("offline"));
    act(() => {
      expect(result.current.save(customValue([], ["p1"]))).toBe(true);
    });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(result.current.unsent).toBe(true);
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    mocks.patch.mockResolvedValue({
      value: customValue([], ["p1"]),
      revision: "g".repeat(43),
    });
    resolveRead?.({ value: null, revision: REVISION_EMPTY });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2), {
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

  it("advances the confirmed base when an earlier write acknowledges behind a queued write", async () => {
    serverHas(null, REVISION_EMPTY);
    const { Wrapper } = switchableWrapper("user-1");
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
    settleFirst?.({ value: firstValue, revision: firstAckRevision });
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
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
});
