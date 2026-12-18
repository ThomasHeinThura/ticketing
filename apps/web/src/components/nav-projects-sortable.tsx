import { closestCenter, DndContext, DragOverlay } from "@dnd-kit/core";
import {
  restrictToFirstScrollableAncestor,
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
  SidebarMenuItem,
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

export type { ProjectListDropResult };

type ProjectRecord = NonNullable<
  Awaited<ReturnType<typeof getProjects>>
>[number];

function SortableProjectItem({
  id,
  project,
  dragLabel,
  renderProjectContents,
}: {
  id: string;
  project: ProjectRecord;
  dragLabel: string;
  renderProjectContents: (
    project: ProjectRecord,
    dragHandle: ReactNode,
  ) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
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
    transition,
  };

  const dragHandle = (
    <Button
      ref={setActivatorNodeRef}
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={dragLabel}
      data-project-drag-handle={id}
      className="absolute top-1/2 -translate-y-1/2 end-8 flex size-7 cursor-grab items-center justify-center rounded-lg p-0 text-sidebar-foreground outline-hidden ring-sidebar-ring transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 peer-hover/menu-button:text-sidebar-accent-foreground group-data-[collapsible=icon]:hidden group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 peer-data-[active=true]/menu-button:text-sidebar-accent-foreground md:opacity-0 active:cursor-grabbing touch-none"
      {...attributes}
      {...listeners}
    >
      <GripVertical aria-hidden="true" />
    </Button>
  );

  return (
    <SidebarMenuItem
      ref={setNodeRef}
      style={style}
      data-project-item={id}
      data-taskdesk-sortable=""
      className={isDragging ? "opacity-0" : undefined}
    >
      {renderProjectContents(project, dragHandle)}
    </SidebarMenuItem>
  );
}

export default function SortableProjectList({
  projects,
  pinnedIds,
  renderProjectContents,
  onMoveProject,
  containerRef,
}: {
  /** The visible projects in display order (already search/kind/pin filtered). */
  projects: ProjectRecord[];
  pinnedIds: ReadonlySet<string>;
  renderProjectContents: (
    project: ProjectRecord,
    dragHandle: ReactNode,
  ) => ReactNode;
  /** Composes the pure move into the preference and saves it; returns what happened. */
  onMoveProject: (activeId: string, overId: string) => ProjectListDropResult;
  /** The owning sidebar list; focus recovery never searches outside it. */
  containerRef: { readonly current: HTMLElement | null };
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
  });

  return (
    <DndContext
      // dnd-kit renders its hidden instructions and live region as siblings
      // of the children. Mounted in place they become non-<li> children of
      // the sidebar <ul>, so portal them out of the list.
      accessibility={{
        container: document.body,
        announcements,
        screenReaderInstructions,
      }}
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <SortableContext
        items={visibleIds}
        strategy={verticalListSortingStrategy}
      >
        {projects.map((project) => (
          <SortableProjectItem
            key={project.id}
            id={project.id}
            project={project}
            dragLabel={t("navigation:projectList.dragProject", {
              name: project.name,
            })}
            renderProjectContents={renderProjectContents}
          />
        ))}
      </SortableContext>
      {/* Portalled: SidebarContent may clip the project list. */}
      {createPortal(
        <>
          <DragOverlay dropAnimation={null}>
            {draggingProject ? (
              <div className="flex h-8 w-(--sidebar-width) max-w-64 items-center rounded-lg border bg-sidebar not-dark:bg-clip-padding ps-3.5 pe-2 text-sm text-sidebar-accent-foreground shadow-lg/5">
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
