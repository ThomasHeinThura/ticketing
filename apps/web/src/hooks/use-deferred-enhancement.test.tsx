import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDeferredEnhancement } from "./use-deferred-enhancement";

vi.mock("@/lib/after-primary-content", () => ({
  afterPrimaryContent: () => Promise.resolve(),
}));

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useDeferredEnhancement", () => {
  it("waits for the lazy enhancement before checking focus inside the surface", async () => {
    const surface = document.createElement("div");
    const button = document.createElement("button");
    surface.append(button);
    document.body.append(surface);
    let finishPrepare: (() => void) | undefined;
    const prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPrepare = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useDeferredEnhancement({ current: surface }, true, prepare),
    );

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    // Focus enters the plain fallback row while the lazy sortable chunk is still loading.
    button.focus();
    expect(document.activeElement).toBe(button);
    finishPrepare?.();
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(false);

    act(() => {
      button.blur();
      button.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("does not enhance while a pointer is down inside the surface", async () => {
    const surface = document.createElement("div");
    document.body.append(surface);
    const { result } = renderHook(() =>
      useDeferredEnhancement({ current: surface }, true, () =>
        Promise.resolve(),
      ),
    );

    act(() => {
      surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(false);

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup"));
    });
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("does not enhance while a surface trigger owns an open portal popup", async () => {
    const surface = document.createElement("div");
    const trigger = document.createElement("button");
    const popupItem = document.createElement("div");
    popupItem.tabIndex = -1;
    surface.append(trigger);
    document.body.append(surface, popupItem);
    let finishPrepare: (() => void) | undefined;
    const prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPrepare = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useDeferredEnhancement({ current: surface }, true, prepare),
    );

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    trigger.setAttribute("data-popup-open", "");
    popupItem.focus();
    finishPrepare?.();
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(false);

    const retryListeners = vi.spyOn(window, "addEventListener");
    try {
      act(() => {
        window.dispatchEvent(new PointerEvent("pointerup"));
      });
      await waitFor(() =>
        expect(retryListeners).toHaveBeenCalledWith(
          "pointercancel",
          expect.any(Function),
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ),
      );
      const options = retryListeners.mock.calls.find(
        ([name]) => name === "pointercancel",
      )?.[2] as AddEventListenerOptions | undefined;
      expect(options?.signal?.aborted).toBe(false);

      act(() => {
        trigger.removeAttribute("data-popup-open");
      });
      await waitFor(() => expect(result.current).toBe(true));
      expect(options?.signal?.aborted).toBe(true);
    } finally {
      retryListeners.mockRestore();
    }
  });
});
