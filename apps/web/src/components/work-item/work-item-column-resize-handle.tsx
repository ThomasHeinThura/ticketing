import { Separator } from "@taskdesk/ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const MIN_WIDTH = 64;
const MAX_WIDTH = 800;
const KEYBOARD_STEP = 8;
const KEYBOARD_LARGE_STEP = 32;

type Props = {
  label: string;
  testId?: string;
  onReset?: () => void;
  edge?: boolean;
  currentWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  direction?: "normal" | "reverse";
  stretch?: boolean;
  scopeKey?: string;
  disabled?: boolean;
  onPreview: (width: number) => void;
  onCommit: (width: number, originalWidth: number) => void | Promise<void>;
  onCancel: (originalWidth: number) => void;
};

type ActiveResize = {
  pointerId: number;
  startX: number;
  originalWidth: number;
  width: number;
  table: HTMLTableElement | null;
};

const activeTableResizes = new WeakMap<HTMLTableElement, ActiveResize>();

function hasActiveTableResize(element: HTMLElement | null) {
  const table = element?.closest("table");
  return Boolean(table && activeTableResizes.has(table));
}

function clampWidth(width: number, minWidth = MIN_WIDTH, maxWidth = MAX_WIDTH) {
  return Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
}

function measuredColumnWidth(
  element: HTMLElement,
  minWidth = MIN_WIDTH,
  maxWidth = MAX_WIDTH,
) {
  const header = element.closest<HTMLElement>("th");
  return clampWidth(
    header?.getBoundingClientRect().width ?? minWidth,
    minWidth,
    maxWidth,
  );
}

/** Keyboard and pointer resize semantics for Kaneo table columns. */
export default function WorkItemColumnResizeHandle({
  label,
  testId = "work-item-column-resize-handle",
  onReset,
  edge,
  currentWidth,
  minWidth = MIN_WIDTH,
  maxWidth = MAX_WIDTH,
  direction = "normal",
  stretch = false,
  scopeKey,
  disabled = false,
  onPreview,
  onCommit,
  onCancel,
}: Props) {
  const handleRef = useRef<HTMLDivElement>(null);
  const active = useRef<ActiveResize | undefined>(undefined);
  const escapeListener = useRef<((event: KeyboardEvent) => void) | undefined>(
    undefined,
  );
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const previousScopeKey = useRef(scopeKey);
  const [width, setWidth] = useState(currentWidth ?? MIN_WIDTH);
  const directionFactor = direction === "reverse" ? -1 : 1;

  const removeEscapeListener = useCallback(() => {
    if (!escapeListener.current) return;
    document.removeEventListener("keydown", escapeListener.current, true);
    escapeListener.current = undefined;
  }, []);

  const releaseActive = useCallback(
    (resize: ActiveResize | undefined) => {
      removeEscapeListener();
      if (resize?.table && activeTableResizes.get(resize.table) === resize) {
        activeTableResizes.delete(resize.table);
      }
      if (active.current === resize) active.current = undefined;
      if (resize) {
        try {
          handleRef.current?.releasePointerCapture?.(resize.pointerId);
        } catch {
          // The capture may already have been released by the browser.
        }
      }
    },
    [removeEscapeListener],
  );

  useEffect(
    () => () => {
      const resize = active.current;
      releaseActive(resize);
      if (!resize) return;
      onCancelRef.current(clampWidth(resize.originalWidth, minWidth, maxWidth));
    },
    [maxWidth, minWidth, releaseActive],
  );

  useLayoutEffect(() => {
    if (currentWidth !== undefined) {
      setWidth(clampWidth(currentWidth, minWidth, maxWidth));
      return;
    }
    const element = handleRef.current;
    if (!element) return;
    const measure = () =>
      setWidth(measuredColumnWidth(element, minWidth, maxWidth));
    measure();
    const header = element.closest("th");
    if (!edge || !header || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [currentWidth, maxWidth, minWidth, edge]);

  useLayoutEffect(() => {
    if (previousScopeKey.current === scopeKey) return;
    previousScopeKey.current = scopeKey;
    const resize = active.current;
    if (resize) {
      releaseActive(resize);
      onCancelRef.current(clampWidth(resize.originalWidth, minWidth, maxWidth));
    }
    if (currentWidth !== undefined)
      setWidth(clampWidth(currentWidth, minWidth, maxWidth));
    else if (handleRef.current)
      setWidth(measuredColumnWidth(handleRef.current, minWidth, maxWidth));
  }, [currentWidth, maxWidth, minWidth, releaseActive, scopeKey]);

  const update = (nextWidth: number) => {
    const next = clampWidth(nextWidth, minWidth, maxWidth);
    setWidth(next);
    onPreview(next);
    return next;
  };

  const cancel = (originalWidth: number) => {
    releaseActive(active.current);
    const original = clampWidth(originalWidth, minWidth, maxWidth);
    setWidth(original);
    onCancel(original);
  };

  const commit = (nextWidth: number, originalWidth: number) => {
    releaseActive(active.current);
    const next = clampWidth(nextWidth, minWidth, maxWidth);
    const original = clampWidth(originalWidth, minWidth, maxWidth);
    setWidth(next);
    if (next === original) {
      onCancel(original);
      return;
    }
    try {
      const result = onCommit(next, original);
      if (result && typeof result.then === "function")
        void result.catch(() => cancel(original));
    } catch {
      cancel(original);
    }
  };

  return (
    <Separator
      ref={handleRef}
      orientation="vertical"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={clampWidth(width, minWidth, maxWidth)}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      data-testid={testId}
      onDoubleClick={
        disabled || !onReset
          ? undefined
          : () => {
              if (active.current || hasActiveTableResize(handleRef.current))
                return;
              onReset();
            }
      }
      onLostPointerCapture={(event) => {
        const resize = active.current;
        if (resize?.pointerId === event.pointerId) cancel(resize.originalWidth);
      }}
      className={`${edge ? "absolute top-0 -right-1.5 z-20 data-[orientation=vertical]:w-3 before:opacity-0 hover:before:opacity-100 focus-visible:before:opacity-100 in-[th]:before:opacity-100 in-[th]:right-0 in-[th]:before:h-5 in-[th]:before:top-2.5" : "relative z-10 data-[orientation=vertical]:w-3"} cursor-col-resize touch-none bg-transparent before:absolute before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-border hover:before:bg-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${stretch ? "h-full before:top-0 before:h-full" : "h-7 before:top-1 before:h-5"}`}
      onPointerDown={(event) => {
        if (disabled || active.current || event.button !== 0) return;
        const table = event.currentTarget.closest("table");
        if (table && activeTableResizes.has(table)) return;
        event.preventDefault();
        event.stopPropagation();
        const startWidth =
          currentWidth === undefined
            ? measuredColumnWidth(event.currentTarget, minWidth, maxWidth)
            : clampWidth(currentWidth, minWidth, maxWidth);
        setWidth(startWidth);
        const resize: ActiveResize = {
          pointerId: event.pointerId,
          startX: event.clientX,
          originalWidth: startWidth,
          width: startWidth,
          table,
        };
        active.current = resize;
        if (table) activeTableResizes.set(table, resize);
        removeEscapeListener();
        const onDocumentKeyDown = (keyEvent: KeyboardEvent) => {
          if (keyEvent.key !== "Escape" || active.current !== resize) return;
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          cancel(resize.originalWidth);
        };
        escapeListener.current = onDocumentKeyDown;
        document.addEventListener("keydown", onDocumentKeyDown, true);
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // If capture fails, move/up/cancel events will not reliably reach this
          // handle; aborting avoids leaving the table locked in an active resize.
          cancel(resize.originalWidth);
        }
      }}
      onPointerMove={(event) => {
        const resize = active.current;
        if (!resize || resize.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        resize.width = update(
          resize.originalWidth +
            (event.clientX - resize.startX) * directionFactor,
        );
      }}
      onPointerUp={(event) => {
        const resize = active.current;
        if (!resize || resize.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        const next = clampWidth(
          resize.originalWidth +
            (event.clientX - resize.startX) * directionFactor,
          minWidth,
          maxWidth,
        );
        commit(next, resize.originalWidth);
      }}
      onPointerCancel={(event) => {
        const resize = active.current;
        if (!resize || resize.pointerId !== event.pointerId) return;
        event.stopPropagation();
        cancel(resize.originalWidth);
      }}
      onKeyDown={(event) => {
        if (disabled) return;
        if (event.key === "Escape" && active.current) {
          event.preventDefault();
          event.stopPropagation();
          cancel(active.current.originalWidth);
          return;
        }
        if (active.current || hasActiveTableResize(handleRef.current)) return;
        if (onReset && event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          onReset();
          return;
        }
        const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
        const measured =
          currentWidth ??
          (handleRef.current
            ? measuredColumnWidth(handleRef.current, minWidth, maxWidth)
            : width);
        const current = clampWidth(width || measured, minWidth, maxWidth);
        const next =
          event.key === "ArrowLeft"
            ? clampWidth(current - step * directionFactor, minWidth, maxWidth)
            : event.key === "ArrowRight"
              ? clampWidth(current + step * directionFactor, minWidth, maxWidth)
              : event.key === "Home"
                ? minWidth
                : event.key === "End"
                  ? maxWidth
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        const original = current;
        update(next);
        commit(next, original);
      }}
    />
  );
}

export {
  MAX_WIDTH as WORK_ITEM_COLUMN_MAX_WIDTH,
  MIN_WIDTH as WORK_ITEM_COLUMN_MIN_WIDTH,
};
