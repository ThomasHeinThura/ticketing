import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import ResizeHandle from "./work-item-column-resize-handle";

export const MIN_BOARD_COLUMN_WIDTH = 200;
export const MAX_BOARD_COLUMN_WIDTH = 480;
export const DEFAULT_BOARD_COLUMN_WIDTH = 240;

export function clampBoardColumnWidth(width: number): number {
  return Math.max(
    MIN_BOARD_COLUMN_WIDTH,
    Math.min(MAX_BOARD_COLUMN_WIDTH, Math.round(width)),
  );
}

export function boardColumnStorageKey(
  projectId: string,
  scope: string,
  columnId: string,
): string {
  return `taskdesk.board-column-width:${projectId}:${scope}:${encodeURIComponent(columnId)}`;
}

function boardColumnStoragePrefix(
  projectId: string | undefined,
  scope: string,
): string | undefined {
  return projectId
    ? `taskdesk.board-column-width:${projectId}:${scope}:`
    : undefined;
}

function parseStoredWidth(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clampBoardColumnWidth(parsed) : undefined;
}

function readStoredBoardColumnWidths(
  keyPrefix: string | undefined,
): Record<string, number> {
  if (!keyPrefix || typeof window === "undefined") return {};
  try {
    const result: Record<string, number> = {};
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(keyPrefix)) continue;
      let columnId: string;
      try {
        columnId = decodeURIComponent(key.slice(keyPrefix.length));
      } catch {
        continue;
      }
      const width = parseStoredWidth(window.localStorage.getItem(key));
      if (width !== undefined) {
        result[columnId] = width;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function useBoardColumnWidths(
  projectId: string | undefined,
  scope: string,
) {
  const keyPrefix = boardColumnStoragePrefix(projectId, scope);
  const [widths, setWidths] = useState<Record<string, number>>(() =>
    readStoredBoardColumnWidths(keyPrefix),
  );
  const [previewWidths, setPreviewWidths] = useState<Record<string, number>>(
    {},
  );

  useEffect(() => {
    setWidths(readStoredBoardColumnWidths(keyPrefix));
    setPreviewWidths({});
  }, [keyPrefix]);

  useEffect(() => {
    if (!keyPrefix || typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        setWidths({});
        return;
      }
      if (!event.key.startsWith(keyPrefix)) return;
      let columnId: string;
      try {
        columnId = decodeURIComponent(event.key.slice(keyPrefix.length));
      } catch {
        return;
      }
      const nextWidth = parseStoredWidth(event.newValue);
      setWidths((current) => {
        if (nextWidth === undefined) {
          if (!(columnId in current)) return current;
          const next = { ...current };
          delete next[columnId];
          return next;
        }
        if (current[columnId] === nextWidth) return current;
        return { ...current, [columnId]: nextWidth };
      });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [keyPrefix]);

  const previewColumnWidth = useCallback(
    (columnId: string, width: number | undefined) => {
      setPreviewWidths((current) => {
        if (width === undefined) {
          if (!(columnId in current)) return current;
          const next = { ...current };
          delete next[columnId];
          return next;
        }
        const clamped = clampBoardColumnWidth(width);
        if (current[columnId] === clamped) return current;
        return { ...current, [columnId]: clamped };
      });
    },
    [],
  );

  const setColumnWidth = useCallback(
    (columnId: string, width: number) => {
      const clamped = clampBoardColumnWidth(width);
      previewColumnWidth(columnId, undefined);
      if (projectId && typeof window !== "undefined") {
        try {
          window.localStorage.setItem(
            boardColumnStorageKey(projectId, scope, columnId),
            String(clamped),
          );
        } catch {
          // Ignore storage quota or private browsing errors.
        }
      }
      setWidths((current) => {
        if (current[columnId] === clamped) return current;
        return { ...current, [columnId]: clamped };
      });
    },
    [previewColumnWidth, projectId, scope],
  );

  const resetColumnWidth = useCallback(
    (columnId: string) => {
      previewColumnWidth(columnId, undefined);
      if (projectId && typeof window !== "undefined") {
        try {
          window.localStorage.removeItem(
            boardColumnStorageKey(projectId, scope, columnId),
          );
        } catch {
          // Ignore storage quota or private browsing errors.
        }
      }
      setWidths((current) => {
        if (!(columnId in current)) return current;
        const next = { ...current };
        delete next[columnId];
        return next;
      });
    },
    [previewColumnWidth, projectId, scope],
  );

  return {
    widths,
    previewWidths,
    previewColumnWidth,
    setColumnWidth,
    resetColumnWidth,
  };
}

/**
 * Reuses the shared `ResizeHandle` (`WorkItemColumnResizeHandle`) for Kanban columns.
 */
export function BoardColumnResizeHandle({
  label,
  columnId,
  scopeKey,
  width,
  onPreview,
  onResize,
  onReset,
}: {
  label: string;
  columnId: string;
  scopeKey: string;
  width?: number;
  onPreview: (columnId: string, nextWidth: number | undefined) => void;
  onResize: (columnId: string, nextWidth: number) => void;
  onReset?: (columnId: string) => void;
}) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>();

  const measureColumn = useCallback(() => {
    const column = containerRef.current?.closest<HTMLElement>(
      '[data-testid="work-item-board-column"]',
    );
    const rectWidth = column?.getBoundingClientRect().width ?? 0;
    if (rectWidth > 0) {
      const clamped = clampBoardColumnWidth(rectWidth);
      setMeasuredWidth((current) => (current === clamped ? current : clamped));
    }
  }, []);

  useLayoutEffect(() => {
    if (width !== undefined) return;
    measureColumn();
    const column = containerRef.current?.closest<HTMLElement>(
      '[data-testid="work-item-board-column"]',
    );
    if (!column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureColumn);
    observer.observe(column);
    return () => observer.disconnect();
  }, [measureColumn, width]);

  return (
    <div
      ref={containerRef}
      className="hidden md:contents"
      onPointerEnter={() => {
        if (width === undefined) measureColumn();
      }}
      onFocusCapture={() => {
        if (width === undefined) measureColumn();
      }}
    >
      <ResizeHandle
        label={t("workItems:list.resizeColumn", { column: label })}
        testId="work-item-board-column-resize-handle"
        stretch
        edge
        scopeKey={scopeKey}
        currentWidth={width ?? measuredWidth ?? DEFAULT_BOARD_COLUMN_WIDTH}
        minWidth={MIN_BOARD_COLUMN_WIDTH}
        maxWidth={MAX_BOARD_COLUMN_WIDTH}
        onPreview={(nextWidth) => onPreview(columnId, nextWidth)}
        onCommit={(nextWidth) => onResize(columnId, nextWidth)}
        onCancel={() => onPreview(columnId, undefined)}
        onReset={onReset ? () => onReset(columnId) : undefined}
      />
    </div>
  );
}
