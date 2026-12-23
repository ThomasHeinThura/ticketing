"use client";

import {
  type FocusEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";

import { cn } from "../lib/cn";
import { useIsMobile } from "../lib/use-mobile";
import { ScrollOwnerProvider } from "./scroll-owner-context";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./sheet";

type SplitViewWidth = "16rem" | "18rem" | "20rem" | "24rem" | "28rem";
type SplitViewBreakpoint = "lg" | "xl";
type SplitViewSide = "start" | "end";

const columnTemplates: Record<
  SplitViewBreakpoint,
  Record<SplitViewSide, Record<SplitViewWidth, string>>
> = {
  lg: {
    end: {
      "16rem": "lg:grid-cols-[minmax(0,1fr)_16rem]",
      "18rem": "lg:grid-cols-[minmax(0,1fr)_18rem]",
      "20rem": "lg:grid-cols-[minmax(0,1fr)_20rem]",
      "24rem": "lg:grid-cols-[minmax(0,1fr)_24rem]",
      "28rem": "lg:grid-cols-[minmax(0,1fr)_28rem]",
    },
    start: {
      "16rem": "lg:grid-cols-[16rem_minmax(0,1fr)]",
      "18rem": "lg:grid-cols-[18rem_minmax(0,1fr)]",
      "20rem": "lg:grid-cols-[20rem_minmax(0,1fr)]",
      "24rem": "lg:grid-cols-[24rem_minmax(0,1fr)]",
      "28rem": "lg:grid-cols-[28rem_minmax(0,1fr)]",
    },
  },
  xl: {
    end: {
      "16rem": "xl:grid-cols-[minmax(0,1fr)_16rem]",
      "18rem": "xl:grid-cols-[minmax(0,1fr)_18rem]",
      "20rem": "xl:grid-cols-[minmax(0,1fr)_20rem]",
      "24rem": "xl:grid-cols-[minmax(0,1fr)_24rem]",
      "28rem": "xl:grid-cols-[minmax(0,1fr)_28rem]",
    },
    start: {
      "16rem": "xl:grid-cols-[16rem_minmax(0,1fr)]",
      "18rem": "xl:grid-cols-[18rem_minmax(0,1fr)]",
      "20rem": "xl:grid-cols-[20rem_minmax(0,1fr)]",
      "24rem": "xl:grid-cols-[24rem_minmax(0,1fr)]",
      "28rem": "xl:grid-cols-[28rem_minmax(0,1fr)]",
    },
  },
};

const stickyClasses: Record<SplitViewBreakpoint, string> = {
  lg: "lg:sticky lg:top-0 lg:max-h-full lg:overflow-y-auto",
  xl: "xl:sticky xl:top-0 xl:max-h-full xl:overflow-y-auto",
};

export type SplitViewProps = {
  children: ReactNode;
  /** The detail pane. When absent, no second column is reserved. */
  detail?: ReactNode;
  /** Accessible name of the detail pane and its mobile sheet. */
  detailLabel?: string;
  detailWidth?: SplitViewWidth;
  breakpoint?: SplitViewBreakpoint;
  side?: SplitViewSide;
  /** Below the breakpoint, details either open in a sheet or stack inline. */
  mobileMode?: "sheet" | "stack";
  onCloseDetail?: () => void;
  closeLabel?: string;
  className?: string;
};

/**
 * A main column plus an optional detail column. The detail is sticky on wide screens and,
 * when a close handler is supplied, becomes a sheet below the breakpoint. Width classes are
 * deliberately static literals so Tailwind emits every variant.
 */
function SplitView({
  children,
  detail,
  detailLabel,
  detailWidth = "24rem",
  breakpoint = "lg",
  side = "end",
  mobileMode,
  onCloseDetail,
  closeLabel,
  className,
}: SplitViewProps) {
  const breakpointPx = breakpoint === "xl" ? 1280 : 1024;
  const isMobile = useIsMobile(breakpointPx);
  const effectiveMobileMode = mobileMode ?? (onCloseDetail ? "sheet" : "stack");
  const hasDetail = detail != null;
  const usesSheet =
    hasDetail &&
    effectiveMobileMode === "sheet" &&
    Boolean(onCloseDetail) &&
    isMobile;
  const usesInlineDetail = hasDetail && !usesSheet;
  const listRef = useRef<HTMLDivElement>(null);
  const lastListFocusRef = useRef<HTMLElement | null>(null);
  const hadDetailRef = useRef(hasDetail);

  const captureListFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement) {
      lastListFocusRef.current = event.target;
    }
  };

  // Removing an inline detail while its close control had focus otherwise drops keyboard
  // focus to <body>. The list itself never remounts, so return to the row/control the user
  // last operated there. Mobile sheets use their own finalFocus path below; when it has
  // already restored focus this effect leaves it untouched.
  useLayoutEffect(() => {
    const hadDetail = hadDetailRef.current;
    hadDetailRef.current = hasDetail;
    if (!hadDetail || hasDetail) return;
    const active = document.activeElement;
    const focusLost =
      !active || active === document.body || !active.isConnected;
    if (!focusLost) return;
    const target = lastListFocusRef.current;
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
      return;
    }
    const list = listRef.current;
    if (list && list.tabIndex >= 0) list.focus({ preventScroll: true });
  }, [hasDetail]);

  const detailAside = usesInlineDetail ? (
    <aside
      aria-label={detailLabel}
      className={cn("min-w-0", stickyClasses[breakpoint])}
      data-scroll-owner="aside"
    >
      <ScrollOwnerProvider>{detail}</ScrollOwnerProvider>
    </aside>
  ) : null;

  // Four fixed slots keep the list at React child index 1 in every detail state.
  return (
    <div
      className={cn(
        "min-w-0",
        usesInlineDetail &&
          cn(
            "grid items-start gap-4",
            columnTemplates[breakpoint][side][detailWidth],
          ),
        className,
      )}
    >
      {side === "start" ? detailAside : null}
      <div ref={listRef} onFocusCapture={captureListFocus} className="min-w-0">
        {children}
      </div>
      {side === "end" ? detailAside : null}
      {usesSheet ? (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) onCloseDetail?.();
          }}
        >
          <SheetPopup
            side={side === "start" ? "left" : "right"}
            closeLabel={closeLabel ?? "Close"}
            className="w-full max-w-md overflow-y-auto"
            data-scroll-owner="sheet"
            finalFocus={() =>
              lastListFocusRef.current?.isConnected
                ? lastListFocusRef.current
                : true
            }
          >
            <SheetHeader className="sr-only">
              <SheetTitle>{detailLabel ?? "Details"}</SheetTitle>
            </SheetHeader>
            <ScrollOwnerProvider>{detail}</ScrollOwnerProvider>
          </SheetPopup>
        </Sheet>
      ) : null}
    </div>
  );
}

export { SplitView };
