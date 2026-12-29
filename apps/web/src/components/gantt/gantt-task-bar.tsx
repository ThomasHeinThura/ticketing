import { Button } from "@taskdesk/ui";
import { addDays, differenceInCalendarDays, startOfDay } from "date-fns";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import { useUpdateTask } from "@/hooks/mutations/task/use-update-task";
import { cn } from "@/lib/cn";
import { TaskUpdateError } from "@/lib/task-update-error";
import { toast } from "@/lib/toast";
import type Task from "@/types/task";

const CLICK_MOVE_THRESHOLD_PX = 4;
const MOBILE_MOVE_THRESHOLD_PX = 14;

type ScheduledTask = Task & {
  scheduleStart: Date;
  scheduleEnd: Date;
};

export function getGanttTaskBarStateClass(
  category: Task["stateCategory"],
): string {
  if (category === "completed")
    return "border-success/35 bg-success/15 dark:bg-success/20";
  if (category === "cancelled")
    return "border-muted-foreground/30 bg-muted/60 dark:bg-muted/40";
  return "border-info/35 bg-info/15 dark:bg-info/20";
}

type GanttTaskBarProps = {
  task: ScheduledTask;
  timeline: {
    days: Date[];
    rangeStart: Date;
    gridTemplateColumns: string;
  };
  pixelsPerDay: number;
  isMobile?: boolean;
  onOpenTask: () => void;
  canEditDates?: boolean;
  /** The left edge is the due date and the right edge the start date. */
  endpointsSwapped?: boolean;
  onDatesChange?: (start: Date, end: Date) => Promise<void>;
};

function getBarGridColumns(
  scheduleStart: Date,
  scheduleEnd: Date,
  rangeStart: Date,
  trackCount: number,
): { barInView: boolean; lineStart: number; lineEnd: number } {
  const startIndex = differenceInCalendarDays(scheduleStart, rangeStart);
  const endIndex = differenceInCalendarDays(scheduleEnd, rangeStart);
  const barInView = endIndex >= 0 && startIndex < trackCount && trackCount > 0;
  if (!barInView) {
    return { barInView: false, lineStart: 1, lineEnd: 1 };
  }
  const lineStart = Math.max(1, Math.min(startIndex + 1, trackCount));
  const lineEnd = Math.max(
    lineStart + 1,
    Math.min(endIndex + 2, trackCount + 1),
  );
  return { barInView: true, lineStart, lineEnd };
}

function toIsoDay(d: Date) {
  return startOfDay(d).toISOString();
}

export function GanttTaskBar({
  task,
  timeline,
  pixelsPerDay,
  isMobile = false,
  onOpenTask,
  canEditDates = true,
  endpointsSwapped = false,
  onDatesChange,
}: GanttTaskBarProps) {
  const { t } = useTranslation();
  const { mutateAsync: updateTask } = useUpdateTask();
  const [dragDisplay, setDragDisplay] = useState<{
    start: Date;
    end: Date;
  } | null>(null);

  // Drop the drag overlay once server data matches
  useEffect(() => {
    if (!dragDisplay) return;
    const startMatches =
      differenceInCalendarDays(task.scheduleStart, dragDisplay.start) === 0;
    const endMatches =
      differenceInCalendarDays(task.scheduleEnd, dragDisplay.end) === 0;
    if (startMatches && endMatches) {
      setDragDisplay(null);
    }
  }, [dragDisplay, task.scheduleEnd, task.scheduleStart]);

  const displayStart = dragDisplay?.start ?? task.scheduleStart;
  const displayEnd = dragDisplay?.end ?? task.scheduleEnd;

  const trackCount = timeline.days.length;
  const { barInView, lineStart, lineEnd } = getBarGridColumns(
    displayStart,
    displayEnd,
    timeline.rangeStart,
    trackCount,
  );

  const persistDates = useCallback(
    async (nextStart: Date, nextEnd: Date): Promise<boolean> => {
      if (!canEditDates) return false;
      try {
        if (onDatesChange) await onDatesChange(nextStart, nextEnd);
        else
          await updateTask({
            ...task,
            startDate: toIsoDay(nextStart),
            dueDate: toIsoDay(nextEnd),
          });
        return true;
      } catch (error) {
        if (!(error instanceof TaskUpdateError)) {
          toast.error(
            error instanceof Error
              ? error.message
              : t("tasksExtra:gantt.updateDatesError"),
          );
        }
        return false;
      }
    },
    [task, updateTask, t, canEditDates, onDatesChange],
  );

  const pxPerDay = Math.max(pixelsPerDay, 1e-6);
  const moveThresholdPx = isMobile
    ? MOBILE_MOVE_THRESHOLD_PX
    : CLICK_MOVE_THRESHOLD_PX;

  const handleResizeLeftPointerDown = (event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const originX = event.clientX;
    const initialStart = task.scheduleStart;
    const initialEnd = task.scheduleEnd;
    const startIdx = differenceInCalendarDays(
      initialStart,
      timeline.rangeStart,
    );
    const endIdx = differenceInCalendarDays(initialEnd, timeline.rangeStart);

    const onMove = (ev: PointerEvent) => {
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextStartIdx = startIdx + deltaDays;
      nextStartIdx = Math.max(0, Math.min(nextStartIdx, endIdx));
      const nextStart = timeline.days[nextStartIdx] ?? initialStart;
      const nextEnd = initialEnd;
      setDragDisplay({ start: nextStart, end: nextEnd });
    };

    const onUp = async (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (ev.type === "pointercancel") {
        setDragDisplay(null);
        return;
      }
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextStartIdx = startIdx + deltaDays;
      nextStartIdx = Math.max(0, Math.min(nextStartIdx, endIdx));
      const nextStart = timeline.days[nextStartIdx] ?? initialStart;
      if (nextStart.getTime() === initialStart.getTime()) {
        setDragDisplay(null);
        return;
      }
      const ok = await persistDates(nextStart, initialEnd);
      if (!ok) {
        setDragDisplay(null);
      }
    };

    const onCancel = onUp;

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleResizeRightPointerDown = (event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const originX = event.clientX;
    const initialStart = task.scheduleStart;
    const initialEnd = task.scheduleEnd;
    const startIdx = differenceInCalendarDays(
      initialStart,
      timeline.rangeStart,
    );
    const endIdx = differenceInCalendarDays(initialEnd, timeline.rangeStart);

    const onMove = (ev: PointerEvent) => {
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextEndIdx = endIdx + deltaDays;
      nextEndIdx = Math.max(startIdx, Math.min(nextEndIdx, trackCount - 1));
      const nextEnd = timeline.days[nextEndIdx] ?? initialEnd;
      const nextStart = initialStart;
      setDragDisplay({ start: nextStart, end: nextEnd });
    };

    const onUp = async (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (ev.type === "pointercancel") {
        setDragDisplay(null);
        return;
      }
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextEndIdx = endIdx + deltaDays;
      nextEndIdx = Math.max(startIdx, Math.min(nextEndIdx, trackCount - 1));
      const nextEnd = timeline.days[nextEndIdx] ?? initialEnd;
      if (nextEnd.getTime() === initialEnd.getTime()) {
        setDragDisplay(null);
        return;
      }
      const ok = await persistDates(initialStart, nextEnd);
      if (!ok) {
        setDragDisplay(null);
      }
    };

    const onCancel = onUp;

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleMovePointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const originX = event.clientX;
    const initialStart = task.scheduleStart;
    const initialEnd = task.scheduleEnd;
    const durationDays = differenceInCalendarDays(initialEnd, initialStart);
    const startIdx = differenceInCalendarDays(
      initialStart,
      timeline.rangeStart,
    );

    const onMove = (ev: PointerEvent) => {
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextStartIdx = startIdx + deltaDays;
      const maxStart = trackCount - 1 - durationDays;
      nextStartIdx = Math.max(0, Math.min(nextStartIdx, maxStart));
      const nextStart = timeline.days[nextStartIdx] ?? initialStart;
      const nextEnd = addDays(nextStart, durationDays);
      setDragDisplay({ start: nextStart, end: nextEnd });
    };

    const onUp = async (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (ev.type === "pointercancel") {
        setDragDisplay(null);
        return;
      }
      const moved = Math.abs(ev.clientX - originX);
      const deltaDays = Math.round((ev.clientX - originX) / pxPerDay);
      let nextStartIdx = startIdx + deltaDays;
      const maxStart = trackCount - 1 - durationDays;
      nextStartIdx = Math.max(0, Math.min(nextStartIdx, maxStart));
      const nextStart = timeline.days[nextStartIdx] ?? initialStart;
      const nextEnd = addDays(nextStart, durationDays);

      if (moved < moveThresholdPx) {
        setDragDisplay(null);
        onOpenTask();
        return;
      }
      if (
        nextStart.getTime() === initialStart.getTime() &&
        nextEnd.getTime() === initialEnd.getTime()
      ) {
        setDragDisplay(null);
        return;
      }
      const ok = await persistDates(nextStart, nextEnd);
      if (!ok) {
        setDragDisplay(null);
      }
    };

    const onCancel = onUp;

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  if (!barInView || lineEnd <= lineStart) {
    return null;
  }

  // The resize handles sit inside the bar when they fit beside a usable move/open target. At the
  // Weeks scale a short bar carries them outside its edges instead (touch handles are 44 px); at
  // the Months scale a day is too narrow to resize by, so a short bar only opens and moves.
  const handleWidthPx = window.matchMedia?.("(pointer: coarse)").matches
    ? 44
    : 8;
  const handlesInside =
    (lineEnd - lineStart) * pxPerDay - 8 >= 2 * handleWidthPx + 16;
  const showHandles = handlesInside || pxPerDay >= 24;
  const [leftLabel, rightLabel] = endpointsSwapped
    ? (["tasksExtra:gantt.resizeDue", "tasksExtra:gantt.resizeStart"] as const)
    : (["tasksExtra:gantt.resizeStart", "tasksExtra:gantt.resizeDue"] as const);
  const assigneeInitials = task.assigneeName
    ? task.assigneeName
        .split(/\s+/u)
        .map((part) => part[0])
        .join("")
        .slice(0, 2)
        .toUpperCase()
    : "";
  const taskBarLabel = t("tasksExtra:gantt.taskAriaLabel", {
    title: task.title,
  });

  return (
    <div
      className="pointer-events-none absolute inset-0 z-[1] grid items-center"
      style={{
        gridTemplateColumns: timeline.gridTemplateColumns,
      }}
    >
      <div
        data-gantt-bar=""
        style={{ gridColumn: `${lineStart} / ${lineEnd}` }}
        className={cn(
          "group pointer-events-auto relative flex min-h-8 min-w-6 items-stretch rounded-md border bg-background text-left text-sm font-medium leading-none text-foreground shadow-sm transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11",
          handlesInside && "mx-1 overflow-hidden",
          getGanttTaskBarStateClass(task.stateCategory),
        )}
      >
        {showHandles ? (
          <Button
            variant="ghost"
            type="button"
            aria-label={t(leftLabel)}
            disabled={!canEditDates}
            onPointerDown={handleResizeLeftPointerDown}
            className={cn(
              "relative z-20 shrink-0 cursor-ew-resize touch-none border-r border-primary/15 bg-primary/8 hover:bg-primary/18",
              "min-h-8 w-2 min-w-2 px-0 sm:px-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11",
              !handlesInside &&
                "absolute inset-y-0 right-full justify-end border-transparent bg-transparent shadow-none before:shadow-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
            )}
          >
            {handlesInside ? null : (
              <span
                aria-hidden="true"
                className="mx-0.5 h-5 w-1 rounded-full bg-muted-foreground"
              />
            )}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          type="button"
          // WCAG 2.5.3: when the avatar fallback shows initials inside the bar,
          // the accessible name starts with them so visible text matches the name.
          aria-label={
            assigneeInitials
              ? `${assigneeInitials} ${taskBarLabel}`
              : taskBarLabel
          }
          className={cn(
            "relative z-10 min-h-8 min-w-0 flex-1 cursor-grab touch-manipulation overflow-hidden px-2 text-left active:cursor-grabbing [@media(pointer:coarse)]:min-h-11 sm:px-2.5",
            // Full padding on a one-day bar would push the end handle out of the clipped bar.
            (lineEnd - lineStart) * pxPerDay < 64 && "px-0.5 sm:px-0.5",
          )}
          onPointerDown={canEditDates ? handleMovePointerDown : undefined}
          onClick={canEditDates ? undefined : onOpenTask}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpenTask();
            }
          }}
        >
          <div className="absolute inset-0 z-0 bg-current/10 transition-colors group-hover:bg-current/15" />
          <span className="relative z-10 flex min-w-0 items-center gap-1.5">
            {task.assigneeName ? (
              <Avatar className="size-5 shrink-0" aria-hidden="true">
                <AvatarImage src={task.assigneeImage ?? ""} alt="" />
                <AvatarFallback className="text-[8px]">
                  {assigneeInitials}
                </AvatarFallback>
              </Avatar>
            ) : null}
            <span className="block min-w-0 truncate">{task.title}</span>
          </span>
        </Button>
        {showHandles ? (
          <Button
            variant="ghost"
            type="button"
            aria-label={t(rightLabel)}
            disabled={!canEditDates}
            onPointerDown={handleResizeRightPointerDown}
            className={cn(
              "relative z-20 shrink-0 cursor-ew-resize touch-none border-l border-primary/15 bg-primary/8 hover:bg-primary/18",
              "min-h-8 w-2 min-w-2 px-0 sm:px-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11",
              !handlesInside &&
                "absolute inset-y-0 left-full justify-start border-transparent bg-transparent shadow-none before:shadow-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
            )}
          >
            {handlesInside ? null : (
              <span
                aria-hidden="true"
                className="mx-0.5 h-5 w-1 rounded-full bg-muted-foreground"
              />
            )}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
