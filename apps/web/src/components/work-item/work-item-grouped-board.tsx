import {
  closestCorners,
  DndContext,
  DragOverlay,
  pointerWithin,
  useDroppable,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Checkbox,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  useDelayedPending,
} from "@taskdesk/ui";
import type { TFunction } from "i18next";
import {
  type CSSProperties,
  lazy,
  Suspense,
  useCallback,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import { ColumnShell } from "@/components/kanban-board/column/column-shell";
import { getProjectLabels } from "@/fetchers/label/project-labels";
import getAssignablePeople from "@/fetchers/work-item/get-assignable-people";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useDndAccessibility } from "@/hooks/use-dnd-accessibility";
import { cn } from "@/lib/cn";
import { getInitials } from "@/lib/get-initials";
import { getPriorityIcon } from "@/lib/priority";
import {
  boardGroupItemId,
  buildBoardGroups,
  type CustomFieldGroupDefinition,
  type CustomFieldGroupPerson,
  parseBoardGroupId,
  parseBoardGroupItemId,
  type WorkItemBoardGroup,
  type WorkItemBoardGroupField,
} from "@/lib/work-item-board-groups";
import type { WorkItemRow } from "@/types/work-item";
import {
  BoardColumnResizeHandle,
  useBoardColumnWidths,
} from "./board-column-resize";
import useWorkItemGroupDrag from "./use-work-item-group-drag";
import type { VirtualizedSortableItem } from "./virtualization/virtualized-sortable-list";
import {
  BoardCard,
  type BoardCardPreferences,
  useBoardCardPreferences,
} from "./work-item-board";
import WorkItemBoardSkeleton from "./work-item-board-skeleton";
import WorkItemContextMenu from "./work-item-context-menu";

const VirtualizedSortableList = lazy(
  () => import("./virtualization/virtualized-sortable-list"),
) as unknown as typeof import("./virtualization/virtualized-sortable-list").default;

export function groupedBoardCollisionDetection(
  args: Parameters<typeof closestCorners>[0],
) {
  if (args.pointerCoordinates) {
    const group = pointerWithin(args).find((collision) =>
      parseBoardGroupId(collision.id),
    );
    return group ? [group] : [];
  }
  return closestCorners(args);
}

/**
 * `VW-13`: the Kaneo board with its columns split by assignee or priority instead of state.
 * The columns, cards, drag overlay and selection are the board's own; only the grouping and
 * what a drop writes differ (`use-work-item-group-drag.ts`). State transitions and rank
 * belong to the state grouping, so neither is offered here.
 */
export default function WorkItemGroupedBoard({
  projectId,
  field,
  customField,
  customFieldPeople = [],
  workItems,
  peopleEnabled,
  isLoading,
  isError,
  onRetry,
  hasMore,
  isLoadingMore,
  onLoadMore,
  canSelect,
  canAssign,
  canUnassignAny,
  canUpdate,
  canSetPriority,
  selectedKeys,
  onSelectionChange,
  onOpenItem,
}: {
  projectId: string;
  field: WorkItemBoardGroupField;
  customField?: CustomFieldGroupDefinition;
  customFieldPeople?: CustomFieldGroupPerson[];
  workItems: WorkItemRow[] | undefined;
  /** Whether the assignable people may be fetched yet (capabilities have loaded). */
  peopleEnabled: boolean;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  onLoadMore: () => void;
  canSelect: boolean;
  canAssign: boolean;
  /** `assign` capability: may clear anyone's assignee (else only people on the project). */
  canUnassignAny: boolean;
  canUpdate: boolean;
  canSetPriority: boolean;
  selectedKeys: string[];
  onSelectionChange: (key: string, checked: boolean) => void;
  onOpenItem?: (key: string) => void;
}) {
  const timeZone = useInstanceTimezone();
  const { t } = useTranslation();
  const preferences = useBoardCardPreferences();
  const unassignedLabel = t("tasks:assignee.unassigned");
  const unavailableLabel = t("workItems:list.unavailable");
  const openAndDragHintId = useId();
  const openOnlyHintId = useId();
  const keyboardHintIds = useMemo(
    () => ({ interactive: openAndDragHintId, readonly: openOnlyHintId }),
    [openAndDragHintId, openOnlyHintId],
  );
  const selectedKeySet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  // The assignee columns are the project's assignable people, so a person with no card yet is
  // still a drop target. The context menu reads the same query.
  const peopleQuery = useQuery({
    queryKey: ["projects", projectId, "assignable"],
    queryFn: () => getAssignablePeople(projectId),
    enabled: field === "assignee" && peopleEnabled,
    staleTime: 30_000,
  });
  const labelsQuery = useQuery({
    queryKey: ["projects", projectId, "labels"],
    queryFn: () => getProjectLabels(projectId),
    enabled: field === "label",
    staleTime: 30_000,
  });
  const people = useMemo(
    () =>
      (peopleQuery.data ?? []).map((person) => ({
        personId: person.personId,
        name: person.name,
      })),
    [peopleQuery.data],
  );
  const labels = useMemo(
    () =>
      (labelsQuery.data ?? []).map((label) => ({
        id: label.id,
        name: label.name,
        color: label.color,
      })),
    [labelsQuery.data],
  );
  const groups = useMemo(
    () =>
      buildBoardGroups(
        field,
        workItems ?? [],
        people,
        customField,
        customFieldPeople,
        labels,
        canUpdate,
      ),
    [
      field,
      workItems,
      people,
      customField,
      customFieldPeople,
      labels,
      canUpdate,
    ],
  );
  const drag = useWorkItemGroupDrag({
    projectId,
    field,
    workItems,
    groups,
    people,
    canAssign,
    canUpdate,
    canUnassign: (item) =>
      canUnassignAny ||
      (canUpdate &&
        people.some((person) => person.personId === item.assigneeId)),
    canSetPriority: canUpdate && canSetPriority,
    customField,
  });

  const describeDnd = useCallback(
    (id: string | number) => {
      const active = String(id);
      const draggedItemId = parseBoardGroupItemId(active)?.itemId ?? active;
      const title = workItems?.find((item) => item.id === draggedItemId)?.title;
      if (title) return title;
      const group = groups.find((candidate) => candidate.id === id);
      return group ? drag.groupName(group) : undefined;
    },
    [workItems, groups, drag],
  );
  const dndAccessibility = useDndAccessibility(describeDnd);
  const pending =
    isLoading ||
    (field === "assignee" && peopleQuery.isLoading) ||
    (field === "label" && labelsQuery.isLoading);
  const placeholderVisible = useDelayedPending(pending, {
    releaseNow: !pending && groups.length === 0,
  });
  const [retainFocusId, setRetainFocusId] = useState<string>();
  const onRetainFocus = useCallback(() => setRetainFocusId(undefined), []);
  const {
    widths: columnWidths,
    previewWidths,
    previewColumnWidth,
    setColumnWidth,
    resetColumnWidth,
  } = useBoardColumnWidths(projectId, `group:${field}`);

  if (
    isError ||
    (field === "assignee" && peopleQuery.isError) ||
    (field === "label" && labelsQuery.isError)
  ) {
    return (
      <Alert variant="error" data-primary-content-ready="true">
        <AlertTitle>{t("workItems:board.loadErrorTitle")}</AlertTitle>
        <AlertDescription>
          {t("workItems:board.loadErrorDescription")}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              onRetry();
              void peopleQuery.refetch();
              void labelsQuery.refetch();
            }}
          >
            {t("workItems:board.retry")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  if (pending || placeholderVisible) {
    return (
      <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
        <WorkItemBoardSkeleton visible={placeholderVisible} />
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <Empty data-primary-content-ready="true">
        <EmptyHeader>
          <EmptyTitle>{t("workItems:board.noStatesTitle")}</EmptyTitle>
          <EmptyDescription>
            {t("workItems:board.noStatesDescription")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <DndContext
      accessibility={dndAccessibility}
      sensors={drag.sensors}
      collisionDetection={groupedBoardCollisionDetection}
      onDragStart={(event) => {
        setRetainFocusId(undefined);
        drag.startDrag(event);
      }}
      onDragOver={drag.overDrag}
      onDragEnd={(event) => {
        if (event.over) setRetainFocusId(String(event.active.id));
        drag.endDrag(event);
      }}
      onDragCancel={drag.cancelDrag}
    >
      <WorkItemContextMenu items={workItems ?? []}>
        <div
          ref={drag.containerRef}
          className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-linear-to-b from-muted/20 to-background"
          data-testid="work-item-board"
          data-group={field}
          data-primary-content-ready="true"
        >
          <p className="sr-only" role="status" aria-live="polite">
            {drag.notice?.kind === "status" ? drag.notice.text : ""}
          </p>
          <span id={openAndDragHintId} className="sr-only">
            {t("common:a11y.taskOpenAndDragHint")}
          </span>
          <span id={openOnlyHintId} className="sr-only">
            {t("common:a11y.taskOpenHint")}
          </span>
          {drag.notice?.kind === "error" ? (
            <Alert
              variant="error"
              role="alert"
              data-testid="work-item-board-error"
            >
              <AlertDescription>{drag.notice.text}</AlertDescription>
            </Alert>
          ) : null}
          <div className="min-h-0 flex-1 overflow-x-auto [-webkit-overflow-scrolling:touch] max-md:snap-x max-md:snap-proximity max-md:scroll-px-4">
            <div className="flex h-full w-full gap-3 px-4 py-3 md:px-5">
              {groups.map((group) => (
                <GroupColumn
                  key={group.id}
                  group={group}
                  name={drag.groupName(group)}
                  disabled={drag.busy || !drag.canWrite || !group.droppable}
                  isOver={drag.overGroupId === group.id}
                  resizeScopeKey={`${projectId}:group:${field}:${group.id}`}
                  columnWidth={
                    previewWidths[group.id] ?? columnWidths[group.id]
                  }
                  onPreviewColumn={previewColumnWidth}
                  onResizeColumn={setColumnWidth}
                  onResetColumn={resetColumnWidth}
                  canSelect={canSelect}
                  selectedKeySet={selectedKeySet}
                  onSelectionChange={onSelectionChange}
                  onOpenItem={onOpenItem}
                  busy={drag.busy}
                  canWrite={drag.canWrite}
                  retainFocusId={retainFocusId}
                  onRetainFocus={onRetainFocus}
                  preferences={preferences}
                  unavailableLabel={unavailableLabel}
                  unassignedLabel={unassignedLabel}
                  keyboardHintIds={keyboardHintIds}
                  timeZone={timeZone}
                  t={t}
                />
              ))}
            </div>
          </div>
          {hasMore && (
            <div className="flex justify-center pb-3">
              <Button
                variant="outline"
                disabled={isLoadingMore}
                onClick={onLoadMore}
              >
                {isLoadingMore
                  ? t("workItems:board.loadingMore")
                  : t("workItems:board.loadMore")}
              </Button>
            </div>
          )}
        </div>
      </WorkItemContextMenu>
      <DragOverlay dropAnimation={drag.dropAnimation}>
        {drag.dragged ? (
          <div className="transform rotate-1 scale-[1.03] shadow-lg">
            <div className="ring-2 ring-ring/35 rounded-lg">
              <BoardCard
                item={drag.dragged}
                stateName={drag.dragged.stateName}
                busy
                canSelect={false}
                canTransition={false}
                canRank={false}
                selected={false}
                onSelectionChange={() => {}}
                onOpenItem={onOpenItem}
                overlay
                preferences={preferences}
                unavailableLabel={unavailableLabel}
                unassignedLabel={unassignedLabel}
                keyboardHintIds={keyboardHintIds}
                timeZone={timeZone}
                t={t}
              />
            </div>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

function GroupIcon({ group }: { group: WorkItemBoardGroup }) {
  if (group.field === "priority")
    return (
      <span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">
        {getPriorityIcon(String(group.value ?? "no-priority"))}
      </span>
    );
  if (group.field === "label")
    return (
      <span
        aria-hidden="true"
        className="size-3.5 shrink-0 rounded-full border border-border/50"
        style={{ backgroundColor: group.color }}
      />
    );
  return (
    <Avatar className="h-5 w-5">
      <AvatarImage src="" alt="" />
      <AvatarFallback className="border border-border/30 text-[10px] font-medium">
        {group.value === null ? "–" : getInitials(group.name)}
      </AvatarFallback>
    </Avatar>
  );
}

function GroupColumn({
  group,
  name,
  disabled,
  isOver,
  resizeScopeKey,
  columnWidth,
  onPreviewColumn,
  onResizeColumn,
  onResetColumn,
  canSelect,
  selectedKeySet,
  onSelectionChange,
  onOpenItem,
  busy,
  canWrite,
  retainFocusId,
  onRetainFocus,
  preferences,
  unavailableLabel,
  unassignedLabel,
  keyboardHintIds,
  timeZone,
  t,
}: {
  group: WorkItemBoardGroup;
  name: string;
  disabled: boolean;
  isOver: boolean;
  resizeScopeKey: string;
  columnWidth?: number;
  onPreviewColumn: (columnId: string, width: number | undefined) => void;
  onResizeColumn: (columnId: string, width: number) => void;
  onResetColumn: (columnId: string) => void;
  canSelect: boolean;
  selectedKeySet: ReadonlySet<string>;
  onSelectionChange: (key: string, checked: boolean) => void;
  onOpenItem?: (key: string) => void;
  busy: boolean;
  canWrite: boolean;
  retainFocusId?: string;
  onRetainFocus: () => void;
  preferences: BoardCardPreferences;
  unavailableLabel: string;
  unassignedLabel: string;
  keyboardHintIds: { interactive: string; readonly: string };
  timeZone: string;
  t: TFunction;
}) {
  const { setNodeRef } = useDroppable({
    id: group.id,
    disabled,
    data: { type: "group", group: group.id },
  });
  // A stable id array keeps SortableContext from re-rendering every card on each board render.
  const sortableIds = useMemo(
    () => group.items.map((item) => boardGroupItemId(group, item.id)),
    [group],
  );
  const headingId = `work-item-board-group-${group.id}`;
  const selectable = group.items.filter(
    (item) => !item.unavailableFields.includes("key"),
  );
  const renderGroupCard = (
    item: WorkItemRow,
    virtualItem?: VirtualizedSortableItem,
  ) => (
    <BoardCard
      key={item.id}
      item={item}
      sortableId={boardGroupItemId(group, item.id)}
      stateName={item.stateName}
      busy={busy}
      canSelect={canSelect}
      canTransition={canWrite && group.droppable}
      canRank={false}
      selected={selectedKeySet.has(item.key)}
      onSelectionChange={onSelectionChange}
      onOpenItem={onOpenItem}
      virtualItem={virtualItem}
      preferences={preferences}
      unavailableLabel={unavailableLabel}
      unassignedLabel={unassignedLabel}
      keyboardHintIds={keyboardHintIds}
      timeZone={timeZone}
      t={t}
    />
  );
  return (
    <fieldset
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-testid="work-item-board-column"
      data-group-id={group.id}
      style={
        columnWidth !== undefined
          ? ({ "--board-col-w": `${columnWidth}px` } as CSSProperties)
          : undefined
      }
      className={cn(
        "relative m-0 h-full min-h-0 shrink-0 border-0 p-0 max-md:min-w-[calc(100vw-4rem)] max-md:max-w-[calc(100vw-4rem)] max-md:snap-start",
        columnWidth !== undefined
          ? "md:w-(--board-col-w) md:min-w-(--board-col-w) md:flex-none"
          : "md:min-w-[200px] md:max-w-[480px] md:flex-1",
      )}
    >
      <ColumnShell
        isOver={isOver}
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <GroupIcon group={group} />
              <h2
                id={headingId}
                className="truncate text-sm font-medium text-foreground/95"
              >
                {name}
              </h2>
              <span
                role="img"
                className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
                aria-label={t("workItems:board.groupCount", {
                  total: group.items.length,
                  group: name,
                })}
              >
                {group.items.length}
              </span>
            </div>
            {canSelect && selectable.length > 0 && (
              <Checkbox
                aria-label={t("workItems:board.selectColumn", { state: name })}
                checked={selectable.every((item) =>
                  selectedKeySet.has(item.key),
                )}
                onCheckedChange={(checked) => {
                  for (const item of selectable)
                    onSelectionChange(item.key, Boolean(checked));
                }}
              />
            )}
          </div>
        }
      >
        <SortableContext
          items={sortableIds}
          strategy={verticalListSortingStrategy}
        >
          {group.items.length === 0 ? (
            <p className="px-2 py-5 text-center text-xs text-muted-foreground">
              {t("workItems:board.groupEmpty")}
            </p>
          ) : group.items.length > 50 ? (
            <Suspense
              fallback={
                <ul className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1">
                  {group.items.map((item) => renderGroupCard(item))}
                </ul>
              }
            >
              <VirtualizedSortableList
                items={group.items}
                getItemId={(item) => boardGroupItemId(group, item.id)}
                as="ul"
                className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1"
                estimateSize={150}
                gap={8}
                retainFocusId={retainFocusId}
                onRetainFocus={onRetainFocus}
                renderItem={renderGroupCard}
              />
            </Suspense>
          ) : (
            <ul className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1">
              {group.items.map((item) => renderGroupCard(item))}
            </ul>
          )}
        </SortableContext>
      </ColumnShell>
      <BoardColumnResizeHandle
        label={name}
        columnId={group.id}
        scopeKey={resizeScopeKey}
        width={columnWidth}
        onPreview={onPreviewColumn}
        onResize={onResizeColumn}
        onReset={onResetColumn}
      />
    </fieldset>
  );
}
