import { type RefObject, useEffect, useState } from "react";
import { afterPrimaryContent } from "@/lib/after-primary-content";

/**
 * Gates a lazy enhancement (the sortable upgrade) behind primary paint AND a quiet list.
 * Rows are plain links/menus before the upgrade and dnd-kit items after it, so swapping
 * them mid-focus, mid-pointer or mid-popup would drop keyboard focus, close the popup or
 * hijack a click. The upgrade waits until no focus is inside the container, no pointer is
 * down on it and no trigger in it owns an open popup — in practice a few hundred
 * milliseconds after paint, before anyone reaches the list.
 */
export function useDeferredEnhancement(
  containerRef: RefObject<HTMLElement | null>,
  enabled = true,
  /** Loads the enhancement first, so the quiet check happens at the real DOM swap point. */
  prepare?: () => Promise<unknown>,
): boolean {
  const [allow, setAllow] = useState(false);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let retrying = false;
    let pointerBusy = false;
    let frame: number | undefined;
    let fallbackFrame: ReturnType<typeof setTimeout> | undefined;
    let popupObserver: MutationObserver | undefined;
    const abort = new AbortController();
    const stopPopupObserver = () => {
      popupObserver?.disconnect();
      popupObserver = undefined;
    };

    const attempt = () => {
      if (cancelled) return;
      const element = containerRef.current;
      const focused = document.activeElement;
      const popupOpen = Boolean(element?.querySelector("[data-popup-open]"));
      const busy =
        pointerBusy ||
        popupOpen ||
        Boolean(element && focused && element.contains(focused));
      if (busy) {
        if (!retrying) {
          retrying = true;
          const retry = () => {
            if (!retrying) return;
            retrying = false;
            stopPopupObserver();
            // Let the focus or pointer target actually move before re-checking.
            window.setTimeout(attempt, 0);
          };
          if (popupOpen && element) {
            popupObserver = new MutationObserver(() => {
              if (!element.querySelector("[data-popup-open]")) retry();
            });
            popupObserver.observe(element, {
              attributes: true,
              attributeFilter: ["data-popup-open"],
              childList: true,
              subtree: true,
            });
          }
          element?.addEventListener(
            "focusout",
            () => window.setTimeout(retry, 0),
            { once: true },
          );
          window.addEventListener("pointerup", retry, { once: true });
          window.addEventListener("pointercancel", retry, { once: true });
        }
        return;
      }
      stopPopupObserver();
      setAllow(true);
    };

    const onPointerDown = (event: PointerEvent) => {
      // The container can mount after this effect (the projects table starts as a
      // skeleton), so listen at the document and decide against the current ref.
      if (containerRef.current?.contains(event.target as Node))
        pointerBusy = true;
    };
    const onPointerUp = () => {
      pointerBusy = false;
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    void afterPrimaryContent({ signal: abort.signal }).then(
      () => {
        if (cancelled) return;
        const nextFrame = new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === "function") {
            frame = requestAnimationFrame(() => resolve());
          } else {
            fallbackFrame = setTimeout(resolve, 0);
          }
        });
        void nextFrame.then(() => {
          if (cancelled) return;
          if (!prepare) {
            attempt();
            return;
          }
          // A lazy chunk can resolve long after primary paint. Do not test focus/pointer at
          // paint time and swap later; test only once the replacement is ready to commit.
          void prepare().then(attempt, () => {});
        });
      },
      () => {},
    );

    return () => {
      cancelled = true;
      abort.abort();
      stopPopupObserver();
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (fallbackFrame !== undefined) clearTimeout(fallbackFrame);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
    };
  }, [enabled, containerRef, prepare]);

  return allow;
}
