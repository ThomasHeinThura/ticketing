/**
 * The projects page's lazy drag-and-drop layer (#1476). It is only ever imported after
 * primary paint on the active view, so `@dnd-kit` stays out of the initial and portal
 * chunks. Rows themselves (cells, links, menus) are rendered by the page through
 * `renderRowCells`; this module adds the sortable row wrapper, the grip handle and the
 * keyboard/pointer interaction with localised announcements.
 */
import { closestCenter, DndContext, DragOverlay } from "@dnd-kit/core";
import {
  restrictToParentElement,
  restrictToVerticalAxis,
} from "@dnd-kit/modifiers";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Button,
  motionDurationMs,
  motionEasing,
  TableBody,
  TableRow,
} from "@taskdesk/ui";
import { GripVertical } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  type ProjectListDropResult,
  useProjectListSortableDnd,
} from "@/components/project-list/use-project-list-sortable-dnd";
import type getProjects from "@/fetchers/project/get-projects";
import { cn } from "@/lib/cn";

export type ProjectListTableDropResult = ProjectListDropResult;

type ProjectRecord = NonNullable<
  Awaited<ReturnType<typeof getProjects>>
>[number];

function SortableProjectRow({
  id,
  project,
  dragLabel,
  onClick,
  renderRowCells,
}: {
  id: string;
  project: ProjectRecord;
  dragLabel: string;
  onClick: () => void;
  renderRowCells: (project: ProjectRecord, dragHandle: ReactNode) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    isSorting,
  } = useSortable({
    id,
    // The reorder already moves the row; animating the index change too
    // replays the same move from a stale offset.
    animateLayoutChanges: () => false,
    // dnd-kit defaults to `ease`; this is the app's curve.
    transition: {
      duration: motionDurationMs("base"),
      easing: motionEasing("out"),
    },
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    // Only while a drag is live, or the dropped row eases back from the drop
    // point over a list that has already reordered.
    transition: isSorting ? transition : undefined,
  };

  const dragHandle = (
    <Button
      ref={setActivatorNodeRef}
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={dragLabel}
      data-project-drag-handle={id}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      className="-ms-1 size-7 shrink-0 cursor-grab text-muted-foreground active:cursor-grabbing touch-none"
      {...attributes}
      {...listeners}
    >
      <GripVertical aria-hidden="true" className="size-4" />
    </Button>
  );

  return (
    <TableRow
      interactive
      ref={setNodeRef}
      style={style}
      data-dragging={isDragging ? "" : undefined}
      data-project-item={id}
      data-taskdesk-sortable=""
      className={cn(
        "group/row",
        isDragging && "relative z-10 bg-muted shadow-md",
      )}
      onClick={onClick}
    >
      {renderRowCells(project, dragHandle)}
    </TableRow>
  );
}

export default function ProjectsPageSortableTable({
  projects,
  pinnedIds,
  renderRowCells,
  onMoveProject,
  onRowClick,
  containerRef,
  onActiveDragChange,
}: {
  /** The visible projects in display order (already search/kind/pin filtered). */
  projects: ProjectRecord[];
  pinnedIds: ReadonlySet<string>;
  renderRowCells: (project: ProjectRecord, dragHandle: ReactNode) => ReactNode;
  /** Composes the pure move into the preference and saves it; returns what happened. */
  onMoveProject: (
    activeId: string,
    overId: string,
  ) => ProjectListTableDropResult;
  onRowClick: (project: ProjectRecord) => void;
  /** The owning table scroll container; focus recovery never searches outside it. */
  containerRef: { readonly current: HTMLElement | null };
  /** Lets the page recover when the whole sortable table unmounts mid-drag. */
  onActiveDragChange?: (projectId: string | undefined, name?: string) => void;
}) {
  const { t } = useTranslation();
  const {
    sensors,
    announcements,
    screenReaderInstructions,
    visibleIds,
    draggingProject,
    liveMessage,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
  } = useProjectListSortableDnd({
    projects,
    pinnedIds,
    onMoveProject,
    containerRef,
    onActiveDragChange,
  });

  return (
    <DndContext
      accessibility={{
        container: document.body,
        announcements,
        screenReaderInstructions,
      }}
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <TableBody>
        <SortableContext
          items={visibleIds}
          strategy={verticalListSortingStrategy}
        >
          {projects.map((project) => (
            <SortableProjectRow
              key={project.id}
              id={project.id}
              project={project}
              dragLabel={t("navigation:projectList.dragProject", {
                name: project.name,
              })}
              onClick={() => onRowClick(project)}
              renderRowCells={renderRowCells}
            />
          ))}
        </SortableContext>
      </TableBody>
      {createPortal(
        <>
          <DragOverlay dropAnimation={null}>
            {draggingProject ? (
              <div className="flex h-9 w-56 items-center rounded-lg border bg-background not-dark:bg-clip-padding px-3 text-sm shadow-lg/5">
                <span className="truncate">{draggingProject.name}</span>
              </div>
            ) : null}
          </DragOverlay>
          <div role="status" aria-live="polite" className="sr-only">
            {liveMessage}
          </div>
        </>,
        document.body,
      )}
    </DndContext>
  );
}
