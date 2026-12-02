import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthContext } from "@/components/providers/auth-provider";
import { useUserPreferencesStore } from "@/store/user-preferences";
import {
  DeferredUserPreferencesSync,
  loadUserPreferencesSync,
} from "./deferred-user-preferences-sync";

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));

vi.mock("@/fetchers/user-settings/user-settings", () => ({
  getUserSettings: mocks.get,
  patchUserSettings: mocks.put,
}));

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mocks.get.mockReset();
  useUserPreferencesStore.setState({ compactMode: false });
});

function stubFirstPaintAndIdle() {
  const idleCallbacks: Array<() => void> = [];
  vi.spyOn(performance, "getEntriesByName").mockReturnValue([
    { name: "first-contentful-paint" } as PerformanceEntry,
  ]);
  vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
    idleCallbacks.push(cb);
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", () => {});
  return idleCallbacks;
}

function renderDeferred() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthContext.Provider
        value={{
          user: { id: "user-1" } as never,
          isLoading: false,
          refetchUser: async () => {},
        }}
      >
        <DeferredUserPreferencesSync />
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

describe("DeferredUserPreferencesSync", () => {
  it("does not fetch settings on mount, only once the browser is idle", async () => {
    mocks.get.mockResolvedValue({ settings: { density: "compact" } });
    const idleCallbacks = stubFirstPaintAndIdle();

    renderDeferred();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mocks.get).not.toHaveBeenCalled();
    expect(idleCallbacks).toHaveLength(1);

    await act(async () => {
      idleCallbacks[0]?.();
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
    // First paint came from the cache; the server value then replaces it.
    await waitFor(() =>
      expect(useUserPreferencesStore.getState().compactMode).toBe(true),
    );
  });

  it("never starts the sync if unmounted before the idle callback", async () => {
    const idleCallbacks = stubFirstPaintAndIdle();

    const view = renderDeferred();
    await waitFor(() => expect(idleCallbacks).toHaveLength(1));
    view.unmount();
    await act(async () => {
      idleCallbacks[0]?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("waits on the work route until primary content is ready before scheduling idle sync", async () => {
    window.history.replaceState(null, "", "/agent/projects/WLP/work");
    mocks.get.mockResolvedValue({ settings: { density: "compact" } });
    const idleCallbacks = stubFirstPaintAndIdle();

    renderDeferred();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(idleCallbacks).toHaveLength(0);
    expect(mocks.get).not.toHaveBeenCalled();

    const primary = document.createElement("div");
    primary.setAttribute("data-primary-content-ready", "true");
    document.body.append(primary);

    await waitFor(() => expect(idleCallbacks).toHaveLength(1));
    expect(mocks.get).not.toHaveBeenCalled();

    await act(async () => {
      idleCallbacks[0]?.();
    });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(1), {
      timeout: 5_000,
    });
  });

  it("renders nothing instead of crashing when the sync chunk fails to load", async () => {
    const loaded = await loadUserPreferencesSync(() =>
      Promise.reject(new Error("Failed to fetch dynamically imported module")),
    );
    const { container } = render(<loaded.default />);
    expect(container.innerHTML).toBe("");
  });
});
