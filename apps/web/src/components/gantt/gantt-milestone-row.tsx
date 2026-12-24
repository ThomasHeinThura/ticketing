import { differenceInCalendarDays } from "date-fns";
import { useTranslation } from "react-i18next";
import type { listMilestones } from "@/fetchers/project/overview";
import { cn } from "@/lib/cn";
import { formatDateShort } from "@/lib/format";
import { parseTaskDate } from "@/lib/task-schedule";

type Milestones = Awaited<ReturnType<typeof listMilestones>>;

export function GanttMilestoneRow({
  milestones,
  rangeStart,
  rangeEnd,
  columns,
  width,
  taskWidth,
  labelDays,
  showTaskRail = true,
}: {
  milestones: Milestones;
  rangeStart: Date;
  rangeEnd: Date;
  columns: string;
  width: string;
  taskWidth: string;
  /** Day columns a label may cover; labels that would overlap move to the next line. */
  labelDays: number;
  showTaskRail?: boolean;
}) {
  const { t } = useTranslation();
  const visible = milestones.flatMap((milestone) => {
    const date = parseTaskDate(String(milestone.date));
    return date && date >= rangeStart && date <= rangeEnd
      ? [{ ...milestone, parsedDate: date }]
      : [];
  });
  if (visible.length === 0) return null;
  return (
    <div
      data-testid="gantt-milestone-row"
      className="grid min-h-9 items-center border-b border-border/70 bg-muted/20"
      style={{
        gridTemplateColumns: showTaskRail
          ? `${taskWidth}rem max-content`
          : "max-content",
      }}
    >
      {showTaskRail ? (
        <div className="sticky left-0 z-[11] flex min-h-9 items-center border-r border-border bg-background px-3 text-xs font-medium text-muted-foreground">
          {t("projectOverview:milestones.title")}
        </div>
      ) : null}
      <div
        className="grid min-h-9 items-center"
        style={{ gridTemplateColumns: columns, minWidth: width }}
      >
        {visible.map((milestone) => (
          <div
            key={milestone.id}
            className={cn(
              "truncate px-1 text-[10px] font-medium text-foreground",
            )}
            style={{
              gridColumn: `${differenceInCalendarDays(milestone.parsedDate, rangeStart) + 1} / span ${Math.min(labelDays, differenceInCalendarDays(rangeEnd, milestone.parsedDate) + 1)}`,
            }}
            title={`${milestone.name} · ${formatDateShort(milestone.parsedDate)}`}
          >
            ◆ {milestone.name}
          </div>
        ))}
      </div>
    </div>
  );
}
