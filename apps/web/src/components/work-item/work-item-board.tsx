import {
  type CollisionDetection,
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
import { Plus } from "lucide-react";
import {
  type CSSProperties,
  lazy,
  memo,
  type ReactNode,
  type Ref,
  Suspense,
  useCallback,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { ActionTooltip } from "@/components/common/action-tooltip";
import { ColumnShell } from "@/components/kanban-board/column/column-shell";
import TaskCard from "@/components/kanban-board/task-card";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useDndAccessibility } from "@/hooks/use-dnd-accessibility";
import { cn } from "@/lib/cn";
import { getColumnIcon } from "@/lib/column";
import {
  routes,
  type WorkItemSortDirection,
  type WorkItemSortField,
} from "@/lib/routes";
import {
  workItemKaneoView,
  workItemProjectSlug,
} from "@/lib/work-item-kaneo-view";
import { useUserPreferencesStore } from "@/store/user-preferences";
import type Task from "@/types/task";
import type { WorkItemRow } from "@/types/work-item";
import type {
  CombinedWorkItemColumn,
  CombinedWorkItemRow,
} from "@/types/work-item/combined";
import {
  BoardColumnResizeHandle,
  useBoardColumnWidths,
} from "./board-column-resize";
import ColumnCountBadge from "./column-count-badge";
import useWorkItemDragDrop from "./use-work-item-drag-drop";
import type { VirtualizedSortableItem } from "./virtualization/virtualized-sortable-list";
import { WorkItemBlockedBadge } from "./work-item-blocked-badge";
import WorkItemBoardSkeleton from "./work-item-board-skeleton";
import WorkItemContextMenu from "./work-item-context-menu";
import { WorkItemSlaBadge } from "./work-item-sla-badge";

/** Pointer drops should land in an empty combined column; keyboard keeps Kaneo's corner fallback. */
export const combinedBoardCollisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args);
  return pointerCollisions.length > 0
    ? pointerCollisions
    : closestCorners(args);
};

const VirtualizedSortableList = lazy(
  () => import("./virtualization/virtualized-sortable-list"),
) as unknown as typeof import("./virtualization/virtualized-sortable-list").default;

type ProjectState = { id: string; name: string; group?: string };

export type BoardCardPreferences = {
  showAssignees: boolean;
  showPriority: boolean;
  showDueDates: boolean;
  showLabels: boolean;
  showTaskNumbers: boolean;
  showTaskItemCounts: boolean;
};

export function useBoardCardPreferences(): BoardCardPreferences {
  return useUserPreferencesStore(
    useShallow((preferences) => ({
      showAssignees: preferences.showAssignees,
      showPriority: preferences.showPriority,
      showDueDates: preferences.showDueDates,
      showLabels: preferences.showLabels,
      showTaskNumbers: preferences.showTaskNumbers,
      showTaskItemCounts: preferences.showTaskItemCounts,
    })),
  );
}

const boardTaskViews = new WeakMap<WorkItemRow, Task>();
function cachedBoardTaskView(
  item: WorkItemRow,
  unavailableLabel: string,
): Task {
  if (item.unavailableFields.includes("title")) {
    return {
      ...workItemKaneoView(item),
      title: unavailableLabel,
    };
  }
  let task = boardTaskViews.get(item);
  if (!task) {
    task = workItemKaneoView(item);
    boardTaskViews.set(item, task);
  }
  return task;
}

const NO_ITEM_IDS: string[] = [];

function getCombinedSourceProject(
  item: WorkItemRow,
): CombinedWorkItemRow["sourceProject"] | undefined {
  const row = item as CombinedWorkItemRow;
  return typeof row.sourceProject?.id === "string" &&
    typeof row.sourceProject.key === "string" &&
    typeof row.sourceProject.name === "string"
    ? row.sourceProject
    : undefined;
}

/**
 * The project board (`docs/03-features/views.md` `VW-8`-`VW-10`, `VW-14`): one column per
 * active project state in project order, cards in rank order.
 *
 * Capabilities are inputs, not inferences. `canTransition` and `canRank` are the strict
 * `transitionTasks` / `rankTasks` flags from `/api/capabilities`; a control that needs one is
 * not rendered without it. That is a usability affordance only -- the server re-checks every
 * write, and every failure it returns is surfaced here (404 gone, 409 conflict, 422 rejected).
 *
 * Kaneo's mouse, touch and keyboard sensors drive canonical rank/transition writes.
 * Workflow offers and guards remain authoritative; failures refresh persisted rows.
 */
export default function WorkItemBoard({
  projectId,
  states,
  statesError,
  workItems,
  isLoading,
  isError,
  onRetry,
  hasMore,
  isLoadingMore,
  onLoadMore,
  canSelect,
  canTransition,
  canRank,
  selectedKeys,
  onSelectionChange,
  onOpenItem,
  sort = "position",
  dir = "asc",
  wipLimits,
  combinedColumns,
  combinedCapabilities,
  onCreateInState,
}: {
  projectId: string;
  /**
   * Kaneo's per-column "+" (feature-contracts-p1 views edge cases): opens the create dialog for
   * this column. Omitted when the caller cannot create, and never offered on a combined board.
   */
  onCreateInState?: (
    state: { id: string; name: string },
    trigger: HTMLButtonElement,
  ) => void;
  /** `VW-12`: optional work-in-progress limit per state id. */
  wipLimits?: ReadonlyMap<string, number>;
  /** Template IDs are presentation columns only; items retain their concrete states. */
  combinedColumns?: CombinedWorkItemColumn[];
  combinedCapabilities?: ReadonlyMap<
    string,
    { canRank: boolean; canTransition: boolean; canBulkAct: boolean }
  >;
  /** Must match the server query: non-rank sorts retain its cursor order. */
  sort?: WorkItemSortField;
  dir?: WorkItemSortDirection;
  states: ProjectState[] | undefined;
  statesError: boolean;
  workItems: WorkItemRow[] | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  onLoadMore: () => void;
  canSelect: boolean;
  canTransition: boolean;
  canRank: boolean;
  selectedKeys: string[];
  onSelectionChange: (key: string, checked: boolean) => void;
  onOpenItem?: (key: string) => void;
}) {
  const { t } = useTranslation();
  const timeZone = useInstanceTimezone();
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
  const combined = Boolean(combinedColumns);
  const {
    dragged,
    pendingItemIds,
    notice,
    canReorder,
    itemsByState,
    containerRef: boardRef,
    sensors,
    dropAnimation,
    startDrag,
    endDrag,
    cancelDrag,
    childrenDialog,
    noteDialog,
  } = useWorkItemDragDrop({
    projectId,
    states,
    workItems,
    canRank,
    canTransition,
    sort,
    dir,
    combined,
    canRankForProject: (sourceProjectId) =>
      combinedCapabilities?.get(sourceProjectId)?.canRank ?? false,
    canTransitionForProject: (sourceProjectId) =>
      combinedCapabilities?.get(sourceProjectId)?.canTransition ?? false,
  });
  const describeDnd = useCallback(
    (id: string | number) =>
      workItems?.find((item) => item.id === id)?.title ??
      states?.find((state) => state.id === id)?.name,
    [workItems, states],
  );
  const dndAccessibility = useDndAccessibility(describeDnd);
  // One stable id array per column: a fresh array gives SortableContext a new context value,
  // which re-renders every card in the column.
  const itemIdsByState = useMemo(
    () =>
      new Map(
        [...itemsByState].map(([stateId, stateItems]) => [
          stateId,
          stateItems.map((item) => item.id),
        ]),
      ),
    [itemsByState],
  );
  const placeholderVisible = useDelayedPending(isLoading || !states, {
    releaseNow:
      !isLoading &&
      Boolean(states) &&
      (states?.length === 0 || workItems?.length === 0),
  });
  const [retainFocusId, setRetainFocusId] = useState<string>();
  const onRetainFocus = useCallback(() => setRetainFocusId(undefined), []);
  const {
    widths: columnWidths,
    previewWidths,
    previewColumnWidth,
    setColumnWidth,
    resetColumnWidth,
  } = useBoardColumnWidths(projectId, combined ? "combined" : "state");

  if (isError || statesError) {
    return (
      <Alert variant="error" data-primary-content-ready="true">
        <AlertTitle>{t("workItems:board.loadErrorTitle")}</AlertTitle>
        <AlertDescription>
          {t("workItems:board.loadErrorDescription")}
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t("workItems:board.retry")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  if (isLoading || !states || placeholderVisible) {
    return (
      <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
        <WorkItemBoardSkeleton visible={placeholderVisible} />
      </div>
    );
  }

  if (states.length === 0) {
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
      sensors={sensors}
      collisionDetection={
        combined ? combinedBoardCollisionDetection : closestCorners
      }
      onDragStart={(event) => {
        setRetainFocusId(undefined);
        startDrag(event);
      }}
      onDragEnd={(event) => {
        if (event.over) setRetainFocusId(String(event.active.id));
        endDrag(event);
      }}
      onDragCancel={cancelDrag}
    >
      <WorkItemContextMenu items={workItems ?? []}>
        <div
          ref={boardRef}
          className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-linear-to-b from-muted/20 to-background"
          data-testid="work-item-board"
          data-primary-content-ready="true"
        >
          <p className="sr-only" role="status" aria-live="polite">
            {notice?.kind === "status" ? notice.text : ""}
          </p>
          <span id={openAndDragHintId} className="sr-only">
            {t("common:a11y.taskOpenAndDragHint")}
          </span>
          <span id={openOnlyHintId} className="sr-only">
            {t("common:a11y.taskOpenHint")}
          </span>
          {/* Below md one column fits the screen and the board snaps to column starts; md and
              up keep Kaneo's widths and free scrolling. Proximity snapping never fights the
              drag autoscroll. */}
          <div className="min-h-0 flex-1 overflow-x-auto [-webkit-overflow-scrolling:touch] max-md:snap-x max-md:snap-proximity max-md:scroll-px-4">
            <div className="flex h-full w-full gap-3 px-4 py-3 md:px-5">
              {states.map((state) => {
                const stateItems = itemsByState.get(state.id) ?? [];
                const selectable = stateItems.filter((item) => {
                  const itemCanBulkAct = combined
                    ? (combinedCapabilities?.get(item.projectId)?.canBulkAct ??
                      false)
                    : canSelect;
                  return (
                    itemCanBulkAct && !item.unavailableFields.includes("key")
                  );
                });
                const headingId = `work-item-board-column-${state.id}`;
                const currentStateLabel = t("workItems:board.currentState", {
                  state: state.name,
                });
                const stateIconTone =
                  state.group === "completed"
                    ? "text-success-foreground [&>svg]:text-success-foreground"
                    : state.group === "started"
                      ? "text-warning-foreground [&>svg]:text-warning-foreground"
                      : state.group === "unstarted"
                        ? "text-info-foreground [&>svg]:text-info-foreground"
                        : "text-muted-foreground";
                const renderColumnCard = (
                  item: WorkItemRow,
                  virtualItem?: VirtualizedSortableItem,
                ) => (
                  <BoardCard
                    key={item.id}
                    item={item}
                    stateName={state.name}
                    currentStateLabel={currentStateLabel}
                    busy={pendingItemIds.has(item.id)}
                    pending={pendingItemIds.has(item.id)}
                    canSelect={
                      combined
                        ? canSelect &&
                          (combinedCapabilities?.get(item.projectId)
                            ?.canBulkAct ??
                            false)
                        : canSelect
                    }
                    canTransition={
                      combined
                        ? (combinedCapabilities?.get(item.projectId)
                            ?.canTransition ?? false)
                        : canTransition
                    }
                    canRank={
                      combined
                        ? sort === "position" &&
                          dir === "asc" &&
                          (combinedCapabilities?.get(item.projectId)?.canRank ??
                            false)
                        : canReorder
                    }
                    selected={selectedKeySet.has(item.key)}
                    onSelectionChange={onSelectionChange}
                    onOpenItem={onOpenItem}
                    sourceProject={
                      combined ? getCombinedSourceProject(item) : undefined
                    }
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
                  <BoardColumn
                    key={state.id}
                    state={state}
                    headingId={headingId}
                    disabled={!canTransition && !canReorder}
                    combined={combined}
                    resizeScopeKey={`${projectId}:${combined ? "combined" : "state"}:${state.id}`}
                    columnWidth={
                      previewWidths[state.id] ?? columnWidths[state.id]
                    }
                    onPreviewColumn={previewColumnWidth}
                    onResizeColumn={setColumnWidth}
                    onResetColumn={resetColumnWidth}
                    header={
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={stateIconTone}>
                            {getColumnIcon(
                              state.id,
                              state.group === "completed" ||
                                state.group === "cancelled",
                            )}
                          </span>
                          <h2
                            id={headingId}
                            className="truncate text-sm font-medium text-foreground/95"
                          >
                            {state.name}
                          </h2>
                          <ColumnCountBadge
                            total={stateItems.length}
                            limit={wipLimits?.get(state.id)}
                            state={state.name}
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          {canSelect && selectable.length > 0 && (
                            <Checkbox
                              aria-label={t("workItems:board.selectColumn", {
                                state: state.name,
                              })}
                              checked={selectable.every((item) =>
                                selectedKeySet.has(item.key),
                              )}
                              onCheckedChange={(checked) => {
                                for (const item of selectable) {
                                  onSelectionChange(item.key, Boolean(checked));
                                }
                              }}
                            />
                          )}
                          {onCreateInState && !combined ? (
                            <ActionTooltip label={t("tasks:kanban.addTask")}>
                              <Button
                                variant="ghost"
                                type="button"
                                onClick={(event) =>
                                  onCreateInState(
                                    { id: state.id, name: state.name },
                                    event.currentTarget,
                                  )
                                }
                                className="flex items-center rounded-md px-2 py-1 text-left text-muted-foreground transition-colors hover:bg-accent/50"
                                aria-label={`${t("tasks:kanban.addTask")}: ${state.name}`}
                                data-testid="work-item-board-column-create"
                              >
                                <Plus className="w-4 h-4 text-muted-foreground" />
                              </Button>
                            </ActionTooltip>
                          ) : null}
                        </div>
                      </div>
                    }
                  >
                    <SortableContext
                      items={itemIdsByState.get(state.id) ?? NO_ITEM_IDS}
                      strategy={verticalListSortingStrategy}
                    >
                      {stateItems.length === 0 ? (
                        <p className="px-2 py-5 text-center text-xs text-muted-foreground">
                          {t("workItems:board.emptyColumn")}
                        </p>
                      ) : stateItems.length > 50 ? (
                        <Suspense
                          fallback={
                            <ul className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1">
                              {stateItems.map((item) => renderColumnCard(item))}
                            </ul>
                          }
                        >
                          <VirtualizedSortableList
                            items={stateItems}
                            getItemId={(item) => item.id}
                            as="ul"
                            className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1"
                            estimateSize={150}
                            gap={8}
                            retainFocusId={retainFocusId}
                            onRetainFocus={onRetainFocus}
                            renderItem={renderColumnCard}
                          />
                        </Suspense>
                      ) : (
                        <ul className="flex min-h-24 flex-1 list-none flex-col gap-2 py-1">
                          {stateItems.map((item) => renderColumnCard(item))}
                        </ul>
                      )}
                    </SortableContext>
                  </BoardColumn>
                );
              })}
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
      <DragOverlay dropAnimation={dropAnimation}>
        {dragged ? (
          <div className="transform rotate-1 scale-[1.03] shadow-lg">
            <div className="ring-2 ring-ring/35 rounded-lg">
              <BoardCard
                item={dragged}
                stateName={
                  states.find((state) => state.id === dragged.stateId)?.name ??
                  dragged.stateName
                }
                busy
                canSelect={false}
                canTransition={false}
                canRank={false}
                selected={false}
                onSelectionChange={() => {}}
                onOpenItem={onOpenItem}
                sourceProject={
                  combined ? getCombinedSourceProject(dragged) : undefined
                }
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
      {childrenDialog}
      {noteDialog}
    </DndContext>
  );
}

function BoardColumn({
  state,
  headingId,
  header,
  children,
  disabled,
  combined = false,
  resizeScopeKey,
  columnWidth,
  onPreviewColumn,
  onResizeColumn,
  onResetColumn,
}: {
  state: ProjectState;
  headingId: string;
  header: ReactNode;
  children: ReactNode;
  disabled: boolean;
  combined?: boolean;
  resizeScopeKey: string;
  columnWidth?: number;
  onPreviewColumn: (columnId: string, width: number | undefined) => void;
  onResizeColumn: (columnId: string, width: number) => void;
  onResetColumn: (columnId: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: state.id,
    disabled,
    data: { type: "column", state },
  });
  return (
    <fieldset
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-testid="work-item-board-column"
      {...(combined
        ? { "data-template-id": state.id }
        : { "data-state-id": state.id })}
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
      <ColumnShell header={header} isOver={isOver}>
        {children}
      </ColumnShell>
      <BoardColumnResizeHandle
        label={state.name}
        columnId={state.id}
        scopeKey={resizeScopeKey}
        width={columnWidth}
        onPreview={onPreviewColumn}
        onResize={onResizeColumn}
        onReset={onResetColumn}
      />
    </fieldset>
  );
}

/** `WorkItemContextMenu` wraps the board, so the card itself opens no menu. */
function noContextMenu() {}

/** One Kaneo task card for a canonical row; shared with the grouped board (`VW-13`). */
export const BoardCard = memo(function BoardCard({
  item,
  sortableId,
  stateName,
  currentStateLabel,
  busy,
  pending = false,
  canSelect,
  canTransition,
  canRank,
  selected,
  onSelectionChange,
  onOpenItem,
  overlay = false,
  virtualItem,
  sourceProject,
  preferences,
  unavailableLabel,
  unassignedLabel,
  keyboardHintIds,
  timeZone = "UTC",
  t,
}: {
  item: WorkItemRow;
  /** DnD-only identifier for a card rendered in more than one group. */
  sortableId?: string;
  stateName: string;
  currentStateLabel?: string;
  /** Disables dragging this card. */
  busy: boolean;
  /** This card's own move is waiting for the server; the rest of the board stays usable. */
  pending?: boolean;
  canSelect: boolean;
  canTransition: boolean;
  canRank: boolean;
  selected: boolean;
  onSelectionChange: (key: string, checked: boolean) => void;
  onOpenItem?: (key: string) => void;
  overlay?: boolean;
  virtualItem?: VirtualizedSortableItem;
  sourceProject?: CombinedWorkItemRow["sourceProject"];
  preferences: BoardCardPreferences;
  unavailableLabel: string;
  unassignedLabel: string;
  keyboardHintIds?: { interactive: string; readonly: string };
  timeZone?: string;
  t: TFunction;
}) {
  const actionable = !item.unavailableFields.includes("key");
  // Stable props let the memoised Kaneo card skip renders that do not change this card.
  const task = useMemo(
    () => cachedBoardTaskView(item, unavailableLabel),
    [item, unavailableLabel],
  );
  const displayPreferences = useMemo(
    () =>
      item.unavailableFields.length === 0
        ? preferences
        : {
            ...preferences,
            showPriority:
              preferences.showPriority &&
              !item.unavailableFields.includes("priority"),
            showDueDates:
              preferences.showDueDates &&
              !item.unavailableFields.includes("dueDate"),
            showAssignees:
              preferences.showAssignees &&
              !item.unavailableFields.includes("assigneeName"),
            showTaskNumbers: preferences.showTaskNumbers && actionable,
          },
    [preferences, item.unavailableFields, actionable],
  );
  const badges = useMemo(
    () =>
      // The SLA and Blocked badges share the card's metadata row, inside its border. The
      // slot stays empty without either, so a card never gets an empty metadata row.
      item.sla || (item.blockedByOpenCount ?? 0) > 0 ? (
        <>
          {item.sla ? <WorkItemSlaBadge sla={item.sla} /> : null}
          <WorkItemBlockedBadge blockedByOpenCount={item.blockedByOpenCount} />
        </>
      ) : undefined,
    [item.sla, item.blockedByOpenCount],
  );
  const onToggleSelection = useCallback(
    () => onSelectionChange(item.key, !selected),
    [onSelectionChange, item.key, selected],
  );
  const onOpenTask = useCallback(() => {
    if (!actionable || overlay) return;
    if (onOpenItem) onOpenItem(item.key);
    else window.location.assign(routes.workItemDetail.build({ key: item.key }));
  }, [actionable, overlay, onOpenItem, item.key]);
  const disableDragDrop =
    overlay || busy || !actionable || (!canTransition && !canRank);
  return (
    <li
      ref={virtualItem?.measureRef as Ref<HTMLLIElement> | undefined}
      data-index={virtualItem?.index}
      data-virtual-item-id={virtualItem?.id}
      data-testid={
        overlay ? "work-item-drag-overlay-card" : "work-item-board-card"
      }
      data-work-item-key={item.key}
      data-pending={pending ? "true" : undefined}
      aria-busy={pending ? true : undefined}
      style={virtualItem?.style as CSSProperties | undefined}
      className={cn(
        "group/board-card flex flex-col gap-2",
        !overlay &&
          !virtualItem &&
          "-mx-1.5 -my-1 px-1.5 py-1 min-h-30 [content-visibility:auto] [contain-intrinsic-size:auto_112px]",
        pending && "opacity-70",
      )}
    >
      {sourceProject ? (
        <span
          className="px-1 text-xs text-muted-foreground"
          data-source-project-id={sourceProject.id}
        >
          {sourceProject.key} · {sourceProject.name}
        </span>
      ) : null}
      {canSelect ? (
        <div className="flex items-start gap-2">
          <Checkbox
            aria-label={t("workItems:bulk.selectItem", { key: item.key })}
            checked={selected}
            disabled={!actionable}
            onCheckedChange={(checked) =>
              onSelectionChange(item.key, Boolean(checked))
            }
          />
        </div>
      ) : null}
      <TaskCard
        task={task}
        sortableId={sortableId}
        disableDragDrop={disableDragDrop}
        workspaceId={item.workspaceId}
        projectSlug={workItemProjectSlug(item)}
        taskHref={
          actionable
            ? routes.workItemDetail.build({ key: item.key })
            : undefined
        }
        taskIsCompleted={
          item.stateCategory === "completed" ||
          item.stateCategory === "cancelled"
        }
        timeZone={timeZone}
        displayPreferences={displayPreferences}
        isSelected={selected}
        isFocused={false}
        selectionEnabled={canSelect && actionable}
        onToggleSelection={onToggleSelection}
        badges={badges}
        onContextMenuTask={noContextMenu}
        openTaskOnLinkClick={Boolean(onOpenItem)}
        onOpenTask={onOpenTask}
        keyboardHintId={
          keyboardHintIds
            ? disableDragDrop
              ? keyboardHintIds.readonly
              : keyboardHintIds.interactive
            : undefined
        }
        unassignedLabel={unassignedLabel}
        t={t}
      />
      {!actionable || item.unavailableFields.includes("priority") ? (
        <span className="sr-only">{unavailableLabel}</span>
      ) : null}
      <span className="sr-only">
        {currentStateLabel ??
          t("workItems:board.currentState", { state: stateName })}
      </span>
    </li>
  );
});
