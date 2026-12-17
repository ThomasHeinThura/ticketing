/**
 * Shared lazy drag-and-drop lifecycle for the personal project list (#1476). Only the two
 * lazy sortable modules import this hook, so `@dnd-kit` still stays out of the initial and
 * portal chunks.
 */
import {
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  MouseSensor,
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
  reason?: string;
};

export function useProjectListSortableDnd<
  TProject extends { id: string; name: string },
>({
  projects,
  pinnedIds,
  onMoveProject,
  containerRef,
}: {
  /** The visible projects in display order (already search/kind/pin filtered). */
  projects: readonly TProject[];
  pinnedIds: ReadonlySet<string>;
  /** Composes the pure move into the preference and saves it; returns what happened. */
  onMoveProject: (activeId: string, overId: string) => ProjectListDropResult;
  /** The surface that owns the drag handles; focus recovery never searches outside it. */
  containerRef: { readonly current: HTMLElement | null };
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
    return (id: string) => names.get(id) ?? id;
  }, [projects]);

  useEffect(
    () => () => document.body.classList.remove("taskdesk-dragging"),
    [],
  );

  const dragItemNameRef = useRef("");
  const dragStartIndexRef = useRef(0);
  const focusRestoreFrameRef = useRef(0);
  useEffect(() => () => cancelAnimationFrame(focusRestoreFrameRef.current), []);

  const handleDragStart = (event: DragStartEvent) => {
    const activeId = String(event.active.id);
    document.body.classList.add("taskdesk-dragging");
    // Record this before a stale refresh can remove the row: vanish recovery focuses the
    // survivor now occupying the nearest position, not always the first row.
    dragStartIndexRef.current = visibleIds.indexOf(activeId);
    setDraggingProjectId(activeId);
    dragItemNameRef.current = nameOf(activeId);
    announce(t("common:a11y.dnd.pickedUp", { item: dragItemNameRef.current }));
  };

  const endDrag = useCallback(() => {
    document.body.classList.remove("taskdesk-dragging");
    setDraggingProjectId(null);
  }, []);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    endDrag();
    const activeId = String(active.id);
    if (!over || active.id === over.id) {
      announce(t("common:a11y.dnd.dropped", { item: nameOf(activeId) }));
      return;
    }
    const overId = String(over.id);
    const activePinned = pinnedIds.has(activeId);
    const overPinned = pinnedIds.has(overId);
    if (activePinned !== overPinned) {
      // The pin group always leads; a cross-group drop is cancelled before doing any work.
      announce(t("navigation:projectList.crossGroupMove"));
      return;
    }
    const groupIds = visibleIds.filter(
      (id) => pinnedIds.has(id) === activePinned,
    );
    const result = onMoveProject(activeId, overId);
    if (result.moved) {
      const position = groupIds.indexOf(overId) + 1;
      announce(
        t("navigation:projectList.movedToPosition", {
          name: nameOf(activeId),
          position,
          total: groupIds.length,
        }),
      );
    }
  };

  const handleDragCancel = () => {
    const id = draggingProjectId;
    endDrag();
    if (id) announce(t("common:a11y.dnd.cancelled", { item: nameOf(id) }));
  };

  // A stale-reference refresh (or a filter change) can unmount the dragged row mid-drag.
  // dnd-kit then has no activator to return focus to, so cancel the drag and move focus to
  // the nearest surviving row's handle inside this same surface rather than <body> or the
  // other project list.
  useEffect(() => {
    if (!draggingProjectId) return;
    if (visibleIds.includes(draggingProjectId)) return;
    endDrag();
    announce(t("common:a11y.dnd.cancelled", { item: dragItemNameRef.current }));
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
    visibleIds,
    draggingProjectId,
    draggingProject,
    liveMessage,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
  };
}
