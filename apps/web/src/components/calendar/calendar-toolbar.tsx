import { Button } from "@taskdesk/ui";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { JSX, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatDate } from "@/lib/format";
import { CALENDAR_VIEWS, type CalendarView } from "@/lib/project-board-search";

type CalendarToolbarProps = {
  /** The month shown in month view; in the week and day views it is the anchor's month. */
  visibleMonth: Date;
  /** The week or day the range is anchored on (`VW-25`). */
  anchor?: Date;
  /** The Monday-or-Sunday-first days of the visible week, for the week range label. */
  rangeDays?: Date[];
  view?: CalendarView;
  onViewChange?: (view: CalendarView) => void;
  onPreviousMonth: () => void;
  onNextMonth: () => void;
  onToday: () => void;
  /** Extra controls placed before the range navigation (the selection switch). */
  actions?: ReactNode;
  /** Optional inline search control placed beside the heading. */
  headingLevel?: 1 | 2;
};

function rangeLabel(
  view: CalendarView,
  visibleMonth: Date,
  anchor: Date | undefined,
  rangeDays: Date[] | undefined,
): string {
  if (view === "month" || !anchor)
    return formatDate(visibleMonth, { month: "long", year: "numeric" });
  if (view === "day")
    return formatDate(anchor, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  const first = rangeDays?.[0] ?? anchor;
  const last = rangeDays?.at(-1) ?? anchor;
  return `${formatDate(first, { day: "numeric", month: "short" })} – ${formatDate(
    last,
    { day: "numeric", month: "short", year: "numeric" },
  )}`;
}

export default function CalendarToolbar({
  visibleMonth,
  anchor,
  rangeDays,
  view = "month",
  onViewChange,
  onPreviousMonth,
  onNextMonth,
  onToday,
  actions,
  headingLevel = 1,
}: CalendarToolbarProps): JSX.Element {
  const { t } = useTranslation();
  const Heading = headingLevel === 1 ? "h1" : "h2";

  return (
    <div className="px-4 pt-4 pb-3 md:px-8 md:pt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex w-full min-w-0 flex-wrap items-center gap-3 sm:w-auto">
          <Heading className="text-2xl font-semibold tracking-tight text-foreground">
            {t("tasksExtra:calendar.title")}
          </Heading>
          <span
            className="text-base text-muted-foreground"
            data-testid="calendar-month-label"
          >
            {rangeLabel(view, visibleMonth, anchor, rangeDays)}
          </span>
        </div>

        <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto">
          {actions ? (
            <div className="[&_button]:min-h-11 [&_button]:min-w-11 sm:[&_button]:min-h-0 sm:[&_button]:min-w-0">
              {actions}
            </div>
          ) : null}
          {onViewChange ? (
            <fieldset
              aria-label={t("tasksExtra:calendar.viewGroup")}
              className="m-0 inline-flex min-w-0 items-center gap-0.5 rounded-[10px] border-0 bg-muted p-[3px]"
            >
              {CALENDAR_VIEWS.map((mode) => (
                <Button
                  key={mode}
                  variant="ghost"
                  type="button"
                  className={`inline-flex min-h-11 min-w-11 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition-colors sm:h-7 sm:min-h-0 sm:min-w-0 ${view === mode ? "bg-card text-foreground shadow-xs/5" : "text-muted-foreground hover:text-foreground"}`}
                  aria-pressed={view === mode}
                  onClick={() => onViewChange(mode)}
                >
                  {t(`tasksExtra:calendar.view.${mode}`)}
                </Button>
              ))}
            </fieldset>
          ) : null}
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              className="min-h-11 min-w-11 touch-manipulation sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              aria-label={t(
                view === "month"
                  ? "tasksExtra:calendar.previousMonth"
                  : view === "week"
                    ? "tasksExtra:calendar.previousWeek"
                    : "tasksExtra:calendar.previousDay",
              )}
              onClick={onPreviousMonth}
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="min-h-11 min-w-11 touch-manipulation sm:h-7 sm:min-h-0 sm:min-w-0 sm:px-2.5"
              onClick={onToday}
            >
              {t("tasksExtra:calendar.today")}
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="min-h-11 min-w-11 touch-manipulation sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
              aria-label={t(
                view === "month"
                  ? "tasksExtra:calendar.nextMonth"
                  : view === "week"
                    ? "tasksExtra:calendar.nextWeek"
                    : "tasksExtra:calendar.nextDay",
              )}
              onClick={onNextMonth}
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
