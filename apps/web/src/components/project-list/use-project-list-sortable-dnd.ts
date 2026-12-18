/**
 * Shared lazy drag-and-drop lifecycle for the personal project list (#1476). Only the two
 * lazy sortable modules import this hook, so `@dnd-kit` still stays out of the initial and
 * portal chunks.
 */
import {
  type Announcements,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  MouseSensor,
  type ScreenReaderInstructions,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLiveAnnouncement } from "@/hooks/use-live-announcement";

export type ProjectListDropResult = {
  moved: boolean;
  /** The ordering intent changed locally but exceeded the durable bound. */
  saveRefused?: boolean;
};

function dispatchEscapeCancel(ownerDocument: Document) {
  const KeyboardEventConstructor =
    ownerDocument.defaultView?.KeyboardEvent ?? KeyboardEvent;
  ownerDocument.dispatchEvent(
    new KeyboardEventConstructor("keydown", {
      code: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );
}

export function useProjectListSortableDnd<
  TProject extends { id: string; name: string },
>({
  projects,
  pinnedIds,
  onMoveProject,
  containerRef,
  onActiveDragChange,
}: {
  /** The visible projects in display order (already search/kind/pin filtered). */
  projects: readonly TProject[];
  pinnedIds: ReadonlySet<string>;
  /** Composes the pure move into the preference and saves it; returns what happened. */
  onMoveProject: (activeId: string, overId: string) => ProjectListDropResult;
  /** The surface that owns the drag handles; focus recovery never searches outside it. */
  containerRef: { readonly current: HTMLElement | null };
  /** Reports the active row; an unmount mid-drag leaves the last report with the parent for recovery. */
  onActiveDragChange?: (projectId: string | undefined, name?: string) => void;
}) {
  const { t } = useTranslation();
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(
    null,
  );
  const [liveMessage, announce] = useLiveAnnouncement();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 8 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const draggingProject = projects.find(
    (project) => project.id === draggingProjectId,
  );
  const visibleIds = useMemo(
    () => projects.map((project) => project.id),
    [projects],
  );
  const nameOf = useMemo(() => {
    const names = new Map(
      projects.map((project) => [project.id, project.name]),
    );
    return (id: string) => names.get(id);
  }, [projects]);

  const dragItemNameRef = useRef<string | undefined>(undefined);
  const dragActiveIdRef = useRef<string | undefined>(undefined);
  const dragEndAnnouncementRef = useRef<string | undefined>(undefined);
  const suppressVanishCancelAnnouncementRef = useRef(false);
  const dragStartIndexRef = useRef(0);
  const keyboardSensorActiveRef = useRef(false);
  const transferActiveDragOnUnmountRef = useRef(false);
  const dragOwnerDocumentRef = useRef<Document | undefined>(undefined);
  const focusRestoreFrameRef = useRef(0);
  useEffect(() => () => cancelAnimationFrame(focusRestoreFrameRef.current), []);
  useEffect(
    () => () => {
      document.body.classList.remove("taskdesk-dragging");
      if (!keyboardSensorActiveRef.current) return;
      transferActiveDragOnUnmountRef.current = true;
      dispatchEscapeCancel(dragOwnerDocumentRef.current ?? document);
      transferActiveDragOnUnmountRef.current = false;
      keyboardSensorActiveRef.current = false;
    },
    [],
  );

  const accessibleNameOf = useCallback(
    (id: string) =>
      nameOf(id) ??
      (id === dragActiveIdRef.current ? dragItemNameRef.current : undefined),
    [nameOf],
  );

  // dnd-kit owns pickup/movement/drop/cancel speech. The drop message itself is chosen
  // by the outcome-aware drag-end handler below; returning undefined never falls back to
  // raw ids, so unknown rows simply stay quiet rather than exposing internal identifiers.
  const announcements = useMemo<Announcements>(
    () => ({
      onDragStart({ active }) {
        const item = accessibleNameOf(String(active.id));
        return item ? t("common:a11y.dnd.pickedUp", { item }) : undefined;
      },
      onDragOver({ active, over }) {
        const item = accessibleNameOf(String(active.id));
        if (!item) return undefined;
        if (!over || over.id === active.id) return undefined;
        const target = accessibleNameOf(String(over.id));
        return target ? t("common:a11y.dnd.over", { item, target }) : undefined;
      },
      onDragEnd: () => dragEndAnnouncementRef.current,
      onDragCancel({ active }) {
        // A row that disappears mid-drag is cancelled programmatically below; its one
        // outcome message comes from the vanish recovery path rather than being spoken twice.
        if (suppressVanishCancelAnnouncementRef.current) {
          suppressVanishCancelAnnouncementRef.current = false;
          return undefined;
        }
        const item = accessibleNameOf(String(active.id));
        return item ? t("common:a11y.dnd.cancelled", { item }) : undefined;
      },
    }),
    [accessibleNameOf, t],
  );
  const screenReaderInstructions = useMemo<ScreenReaderInstructions>(
    () => ({ draggable: t("common:a11y.dnd.instructions") }),
    [t],
  );

  const handleDragStart = (event: DragStartEvent) => {
    const activeId = String(event.active.id);
    document.body.classList.add("taskdesk-dragging");
    // Record this before a stale refresh can remove the row: vanish recovery focuses the
    // survivor now occupying the nearest position, not always the first row.
    dragStartIndexRef.current = visibleIds.indexOf(activeId);
    keyboardSensorActiveRef.current = event.activatorEvent.type === "keydown";
    const activatorNode = event.activatorEvent.target as Node | null;
    dragOwnerDocumentRef.current =
      activatorNode?.ownerDocument ??
      containerRef.current?.ownerDocument ??
      document;
    setDraggingProjectId(activeId);
    dragActiveIdRef.current = activeId;
    dragEndAnnouncementRef.current = undefined;
    suppressVanishCancelAnnouncementRef.current = false;
    dragItemNameRef.current = accessibleNameOf(activeId);
    onActiveDragChange?.(activeId, dragItemNameRef.current);
  };

  const endDrag = useCallback(() => {
    document.body.classList.remove("taskdesk-dragging");
    setDraggingProjectId(null);
    if (!transferActiveDragOnUnmountRef.current)
      onActiveDragChange?.(undefined);
  }, [onActiveDragChange]);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    const activeId = String(active.id);
    const item = accessibleNameOf(activeId);
    let endAnnouncement: string | undefined;
    if (!over) {
      endAnnouncement = item
        ? t("common:a11y.dnd.cancelled", { item })
        : undefined;
    } else if (active.id === over.id) {
      endAnnouncement = item
        ? t("common:a11y.dnd.dropped", { item })
        : undefined;
    } else {
      const overId = String(over.id);
      const target = accessibleNameOf(overId);
      const activePinned = pinnedIds.has(activeId);
      const overPinned = pinnedIds.has(overId);
      if (activePinned !== overPinned) {
        // The pin group always leads; a cross-group drop is cancelled before doing any work.
        endAnnouncement =
          item && target
            ? t("navigation:projectList.crossGroupMove", { item, target })
            : item
              ? t("common:a11y.dnd.cancelled", { item })
              : undefined;
      } else {
        const groupIds = visibleIds.filter(
          (id) => pinnedIds.has(id) === activePinned,
        );
        const result = onMoveProject(activeId, overId);
        if (result.moved && item) {
          const position = groupIds.indexOf(overId) + 1;
          endAnnouncement = t("navigation:projectList.movedToPosition", {
            name: item,
            position,
            total: groupIds.length,
          });
        } else if (result.saveRefused && item) {
          endAnnouncement = t("navigation:projectList.saveTooLargeDrag", {
            name: item,
          });
        } else {
          endAnnouncement = item
            ? t("common:a11y.dnd.cancelled", { item })
            : undefined;
        }
      }
    }
    dragEndAnnouncementRef.current = endAnnouncement;
    keyboardSensorActiveRef.current = false;
    endDrag();
  };

  const handleDragCancel = () => {
    keyboardSensorActiveRef.current = false;
    endDrag();
  };

  // A stale-reference refresh (or a filter change) can unmount the dragged row mid-drag.
  // dnd-kit then has no activator to return focus to, so cancel the drag and move focus to
  // the nearest surviving row's handle inside this same surface rather than <body> or the
  // other project list.
  useEffect(() => {
    if (!draggingProjectId) return;
    if (visibleIds.includes(draggingProjectId)) return;
    // dnd-kit has no public imperative cancel. The keyboard sensor already treats Escape
    // as cancellation, so dispatching one unwinds its document listeners and active state
    // instead of leaving a ghost sensor behind after the activator row is gone. The custom
    // accessibility hook suppresses dnd-kit's copy of this cancellation; the recovery
    // announcement below remains the single localized message.
    if (keyboardSensorActiveRef.current) {
      suppressVanishCancelAnnouncementRef.current = true;
      dispatchEscapeCancel(
        dragOwnerDocumentRef.current ??
          containerRef.current?.ownerDocument ??
          document,
      );
    }
    endDrag();
    if (dragItemNameRef.current)
      announce(
        t("common:a11y.dnd.cancelled", { item: dragItemNameRef.current }),
      );
    // The frame must survive the re-render endDrag itself triggers: a cleanup tied to
    // this effect would cancel it before it fires. The ref is only cancelled on unmount.
    focusRestoreFrameRef.current = requestAnimationFrame(() => {
      const fallbackIndex = Math.min(
        Math.max(dragStartIndexRef.current, 0),
        visibleIds.length - 1,
      );
      const fallbackId = visibleIds[fallbackIndex];
      if (!fallbackId) return;
      containerRef.current
        ?.querySelector<HTMLElement>(
          `[data-project-drag-handle="${window.CSS.escape(fallbackId)}"]`,
        )
        ?.focus();
    });
    // visibleIds identity tracks the visible list; only a disappearance matters here.
  }, [visibleIds, draggingProjectId, announce, endDrag, t, containerRef]);

  return {
    sensors,
    announcements,
    screenReaderInstructions,
    visibleIds,
    draggingProject,
    liveMessage,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
  };
}
