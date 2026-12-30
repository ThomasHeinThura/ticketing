import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  LoadingStatus,
  PageContainer,
  PageHeader,
  Skeleton,
} from "@taskdesk/ui";
import {
  addDays,
  addMonths,
  differenceInCalendarDays,
  eachMonthOfInterval,
  eachWeekOfInterval,
  format,
  parseISO,
} from "date-fns";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FeatureOff } from "@/components/agile/feature-off";
import { getGanttTaskBarStateClass } from "@/components/gantt/gantt-task-bar";
import PageTitle from "@/components/page-title";
import {
  getWorkspaceTimeline,
  type WorkspaceTimelineResponse,
} from "@/fetchers/work-item/get-workspace-timeline";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import useWorkspaceFeatures from "@/hooks/queries/feature-flag/use-workspace-features";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { formatCalendarDateShort, formatDate } from "@/lib/format";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/routes";
import { isoToDay } from "@/lib/work-item-date";
import { useUserPreferencesStore } from "@/store/user-preferences";

const DAY_WIDTH_REM = { weeks: 0.5, months: 0.25 } as const;
const AXIS_HEIGHT_PX = 32;
const RAIL_CLASS =
  "sticky left-0 z-10 w-36 shrink-0 border-r border-border bg-background sm:w-64";
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type ProjectLaneSummary = {
  startDay: string;
  endDay: string;
  totalCount: number;
  completedCount: number;
  cancelledCount: number;
  stateKind: "completed" | "cancelled" | "open";
  progressPct: number;
};

export function computeProjectLaneSummary(
  items: WorkspaceTimelineResponse["items"],
  milestones: WorkspaceTimelineResponse["milestones"],
  timeZone?: string,
): ProjectLaneSummary | null {
  const days: string[] = [];
  let completedCount = 0;
  let cancelledCount = 0;
  for (const item of items) {
    if (item.stateGroup === "completed") completedCount += 1;
    else if (item.stateGroup === "cancelled") cancelledCount += 1;
    const start = item.startDate?.slice(0, 10) ?? "";
    if (ISO_DAY_RE.test(start)) days.push(start);
    if (item.dueDate) {
      const due = dueDay(item.dueDate, timeZone);
      if (ISO_DAY_RE.test(due)) days.push(due);
    }
  }
  for (const milestone of milestones) {
    const day = milestone.date.slice(0, 10);
    if (ISO_DAY_RE.test(day)) days.push(day);
  }
  if (days.length === 0) return null;
  days.sort();
  const totalCount = items.length;
  const activeTotal = totalCount - cancelledCount;
  const stateKind: ProjectLaneSummary["stateKind"] =
    totalCount > 0 && completedCount === totalCount
      ? "completed"
      : totalCount > 0 && cancelledCount === totalCount
        ? "cancelled"
        : "open";
  const progressPct =
    activeTotal > 0 ? Math.round((completedCount / activeTotal) * 100) : 0;
  return {
    startDay: days[0] as string,
    endDay: days[days.length - 1] as string,
    totalCount,
    completedCount,
    cancelledCount,
    stateKind,
    progressPct,
  };
}

export function computeTargetScrollLeft({
  scrollerWidth,
  railWidth,
  trackWidth,
  targetPct,
  align,
}: {
  scrollerWidth: number;
  railWidth: number;
  trackWidth: number;
  targetPct: number;
  align: "center" | "start";
}): number {
  const viewportTrackWidth = Math.max(0, scrollerWidth - railWidth);
  const maxScrollLeft = Math.max(0, trackWidth - viewportTrackWidth);
  const targetPx = (targetPct / 100) * trackWidth;
  const raw =
    align === "center" ? targetPx - viewportTrackWidth / 2 : targetPx - 32;
  return Math.max(0, Math.min(maxScrollLeft, raw));
}

type WorkspaceTimelineProps = {
  scale: "weeks" | "months";
  onScaleChange: (scale: "weeks" | "months") => void;
};

/** The due calendar day as `yyyy-MM-dd`, the same day the due-date field shows. */
function dueDay(value: string, timeZone?: string) {
  const day = isoToDay(value, timeZone);
  return day && !Number.isNaN(day.getTime()) ? format(day, "yyyy-MM-dd") : "";
}

/** Puts each milestone label on the first line where it does not cover the one before it. */
function stackMilestones(
  milestones: WorkspaceTimelineResponse["milestones"],
  dayWidthRem: number,
) {
  const lineEnds: number[] = [];
  return milestones.map((milestone) => {
    const start = (Date.parse(milestone.date) / 86_400_000) * dayWidthRem;
    const free = lineEnds.findIndex((end) => end <= start);
    const line = free === -1 ? lineEnds.length : free;
    // Marker, date and gap take about 6rem beside the name.
    lineEnds[line] = start + 6 + milestone.name.length * 0.45;
    return { milestone, line };
  });
}

export function getWorkspaceTimelineBarPosition(
  startDate: string | null,
  dueDate: string | null,
  from: string,
  to: string,
  timeZone?: string,
) {
  const day = (value: string) => value.slice(0, 10);
  const due = dueDate ? dueDay(dueDate, timeZone) : null;
  const rangeStart = new Date(`${day(from)}T00:00:00.000Z`).getTime();
  const rangeEnd = new Date(`${day(to)}T23:59:59.999Z`).getTime();
  // The projected due day can precede the start day; draw from the earlier to the later.
  const [first, last] = [
    day(startDate ?? due ?? ""),
    day(due ?? startDate ?? ""),
  ].sort();
  const start = new Date(`${first}T00:00:00.000Z`).getTime();
  const end = new Date(`${last}T23:59:59.999Z`).getTime();
  const duration = rangeEnd - rangeStart;
  if (
    ![rangeStart, rangeEnd, start, end, duration].every(Number.isFinite) ||
    duration <= 0
  )
    return { left: "0%", width: "0%" };
  const left = Math.max(
    0,
    Math.min(100, ((start - rangeStart) / duration) * 100),
  );
  const right = Math.max(
    0,
    Math.min(100, ((end - rangeStart) / duration) * 100),
  );
  return { left: `${left}%`, width: `${right - left}%` };
}

function describeSchedule(
  {
    startDate,
    dueDate,
  }: {
    startDate: string | null;
    dueDate: string | null;
  },
  timeZone: string,
) {
  return [startDate, dueDate && dueDay(dueDate, timeZone)]
    .flatMap((date) => (date ? [formatCalendarDateShort(date)] : []))
    .join(" – ");
}

export default function WorkspaceTimeline({
  scale,
  onScaleChange,
}: WorkspaceTimelineProps) {
  const { t } = useTranslation();
  const {
    data: workspace,
    isLoading: workspaceLoading,
    isError: workspaceFailed,
    refetch: refetchWorkspace,
  } = useActiveWorkspace();
  const timeZone = useInstanceTimezone();
  const features = useWorkspaceFeatures(workspace?.id);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [range] = useState(() => {
    const start = addMonths(new Date(), -18);
    // Derived from the clamped start: the API rejects a window wider than 36 months.
    return {
      from: format(start, "yyyy-MM-dd"),
      to: format(addMonths(start, 36), "yyyy-MM-dd"),
    };
  });
  const { from, to } = range;
  const weekStartsOn = useUserPreferencesStore((state) => state.weekStartsOn);
  const scrollRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const laneRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastScrollTopRef = useRef(0);
  const activeLaneIdRef = useRef<string | null>(null);
  const { ticks, trackWidth } = useMemo(() => {
    const interval = { start: parseISO(from), end: parseISO(to) };
    const dates =
      scale === "months"
        ? eachMonthOfInterval(interval)
        : eachWeekOfInterval(interval, { weekStartsOn });
    return {
      ticks: dates
        .filter((date) => date >= interval.start)
        .map((date) => {
          const day = format(date, "yyyy-MM-dd");
          return {
            day,
            date,
            left: getWorkspaceTimelineBarPosition(day, day, from, to).left,
          };
        }),
      trackWidth: `${(differenceInCalendarDays(interval.end, interval.start) + 1) * DAY_WIDTH_REM[scale]}rem`,
    };
  }, [from, to, scale, weekStartsOn]);
  const today = format(new Date(), "yyyy-MM-dd");
  const todayLeft = getWorkspaceTimelineBarPosition(
    today,
    today,
    from,
    to,
  ).left;
  const query = useInfiniteQuery({
    // The API binds its cursor to the instance time zone, so a zone change restarts paging.
    queryKey: ["workspace-timeline", workspace?.id, from, to, timeZone],
    queryFn: ({ pageParam }) =>
      getWorkspaceTimeline(workspace?.id ?? "", {
        from,
        to,
        cursor: pageParam,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(
      workspace?.id && features.hasData && features.isOn("feature.timeline"),
    ),
    retry: false,
    // Other people reschedule work too, and this screen has no realtime topic of its own.
    refetchOnMount: "always",
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const { items, milestones, milestonesTruncated, outsideRangeCount } =
    useMemo(() => {
      const itemById = new Map<
        string,
        WorkspaceTimelineResponse["items"][number]
      >();
      const milestoneById = new Map<
        string,
        WorkspaceTimelineResponse["milestones"][number]
      >();
      for (const page of query.data?.pages ?? []) {
        for (const item of page.items) itemById.set(item.id, item);
        for (const milestone of page.milestones)
          milestoneById.set(milestone.id, milestone);
      }
      return {
        items: [...itemById.values()],
        milestones: [...milestoneById.values()],
        milestonesTruncated: query.data?.pages[0]?.milestonesTruncated ?? false,
        outsideRangeCount: query.data?.pages[0]?.outsideRangeCount ?? 0,
      };
    }, [query.data]);
  const lanes = useMemo(() => {
    const groups = new Map<
      string,
      {
        projectId: string;
        name: string;
        key: string;
        items: typeof items;
        milestones: typeof milestones;
      }
    >();
    for (const item of items) {
      const lane = groups.get(item.projectId) ?? {
        projectId: item.projectId,
        name: item.projectName,
        key: item.projectKey,
        items: [],
        milestones: [],
      };
      lane.items.push(item);
      groups.set(item.projectId, lane);
    }
    for (const milestone of milestones) {
      const lane = groups.get(milestone.projectId) ?? {
        projectId: milestone.projectId,
        name: milestone.projectName,
        key: milestone.projectKey,
        items: [],
        milestones: [],
      };
      lane.milestones.push(milestone);
      groups.set(milestone.projectId, lane);
    }
    return [...groups.values()].map((lane) => ({
      ...lane,
      milestones: stackMilestones(lane.milestones, DAY_WIDTH_REM[scale]),
      summary: computeProjectLaneSummary(lane.items, lane.milestones, timeZone),
    }));
  }, [items, milestones, scale, timeZone]);
  const hasLanes = lanes.length > 0;
  function getRailWidth(scroller: HTMLElement, track: HTMLDivElement) {
    return Math.max(0, scroller.scrollWidth - track.offsetWidth);
  }
  function scrollToPct(targetPct: number, align: "center" | "start") {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    if (!scroller || !track) return;
    scroller.scrollLeft = computeTargetScrollLeft({
      scrollerWidth: scroller.clientWidth,
      railWidth: getRailWidth(scroller, track),
      trackWidth: track.offsetWidth,
      targetPct,
      align,
    });
  }
  function scrollLaneIntoViewIfOffscreen(lane: (typeof lanes)[number]) {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    if (!scroller || !track || !lane.summary) return;
    const trackWidthPx = track.offsetWidth;
    if (trackWidthPx <= 0) return;
    const railWidth = getRailWidth(scroller, track);
    const pos = getWorkspaceTimelineBarPosition(
      lane.summary.startDay,
      lane.summary.endDay,
      from,
      to,
      timeZone,
    );
    const leftPct = Number.parseFloat(pos.left);
    const widthPct = Number.parseFloat(pos.width);
    const laneLeftPx = (leftPct / 100) * trackWidthPx;
    const laneRightPx =
      laneLeftPx + Math.max((widthPct / 100) * trackWidthPx, 8);
    const visibleLeft = scroller.scrollLeft;
    const visibleRight =
      visibleLeft + Math.max(0, scroller.clientWidth - railWidth);
    if (laneRightPx < visibleLeft + 8 || laneLeftPx > visibleRight - 8) {
      scroller.scrollLeft = computeTargetScrollLeft({
        scrollerWidth: scroller.clientWidth,
        railWidth,
        trackWidth: trackWidthPx,
        targetPct: leftPct,
        align: "start",
      });
    }
  }
  function handleScroll() {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    if (!scroller || !track) return;
    const nextScrollTop = scroller.scrollTop;
    if (nextScrollTop === lastScrollTopRef.current) return;
    lastScrollTopRef.current = nextScrollTop;
    const scrollerRect = scroller.getBoundingClientRect();
    const headerBottom = scrollerRect.top + AXIS_HEIGHT_PX;
    const scrollerBottom = scrollerRect.bottom;
    const activeId = activeLaneIdRef.current;
    if (activeId) {
      const activeEl = laneRefs.current.get(activeId);
      if (activeEl) {
        const activeRect = activeEl.getBoundingClientRect();
        // Keep the active lane anchored while it remains visible so collapse clamping
        // (or a short bottom lane below a tall lane) does not yank horizontal scroll back.
        if (
          activeRect.bottom > headerBottom + 1 &&
          activeRect.top < scrollerBottom - 1
        ) {
          return;
        }
      }
    }
    let topLane: (typeof lanes)[number] | undefined;
    for (const lane of lanes) {
      const el = laneRefs.current.get(lane.projectId);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom > headerBottom + 1) {
        topLane = lane;
        break;
      }
    }
    if (topLane && topLane.projectId !== activeLaneIdRef.current) {
      activeLaneIdRef.current = topLane.projectId;
      scrollLaneIntoViewIfOffscreen(topLane);
    }
  }
  function jumpToToday() {
    scrollToPct(Number.parseFloat(todayLeft), "center");
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: a scale change resizes the track, so initial alignment must run again.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    if (!hasLanes || !scroller || !track) return;
    const summaries = lanes.flatMap((lane) =>
      lane.summary ? [lane.summary] : [],
    );
    activeLaneIdRef.current = lanes[0]?.projectId ?? null;
    lastScrollTopRef.current = scroller.scrollTop;
    if (summaries.length === 0) {
      scrollToPct(Number.parseFloat(todayLeft), "center");
      return;
    }
    const dataMin = summaries.reduce(
      (min, s) => (s.startDay < min ? s.startDay : min),
      summaries[0]?.startDay ?? today,
    );
    const dataMax = summaries.reduce(
      (max, s) => (s.endDay > max ? s.endDay : max),
      summaries[0]?.endDay ?? today,
    );
    const todayDate = parseISO(today);
    const nearToday =
      todayDate >= addDays(parseISO(dataMin), -14) &&
      todayDate <= addDays(parseISO(dataMax), 14);
    if (nearToday) {
      scrollToPct(Number.parseFloat(todayLeft), "center");
    } else {
      const firstStart = summaries[0]?.startDay ?? today;
      const firstPos = getWorkspaceTimelineBarPosition(
        firstStart,
        firstStart,
        from,
        to,
        timeZone,
      );
      scrollToPct(Number.parseFloat(firstPos.left), "start");
    }
  }, [hasLanes, scale, todayLeft, from, to, timeZone]);
  const title = t("tasksExtra:gantt.workspaceTimeline");
  if (workspaceLoading || features.isLoading)
    return (
      <LoadingStatus visible label={t("common:pageLoading")}>
        <PageTitle title={title} />
        <PageContainer>
          <PageHeader title={title} />
          <Skeleton className="h-24 w-full" />
        </PageContainer>
      </LoadingStatus>
    );
  if (!workspace?.id && !workspaceFailed)
    return (
      <>
        <PageTitle title={title} />
        <PageContainer>
          <PageHeader title={title} />
          <div
            data-testid="workspace-timeline-empty"
            className="rounded-md border border-border p-8 text-center text-sm text-muted-foreground"
          >
            {t("tasksExtra:gantt.workspaceTimelineEmpty")}
          </div>
        </PageContainer>
      </>
    );
  if (!workspace?.id || features.isError || !features.hasData)
    return (
      <>
        <PageTitle title={title} />
        <PageContainer>
          <PageHeader title={title} />
          <Alert variant="error" role="alert">
            <AlertCircle className="size-4" />
            <AlertTitle>
              {t("tasksExtra:gantt.workspaceTimelineLoadFailed")}
            </AlertTitle>
            <AlertDescription>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void (workspaceFailed
                    ? refetchWorkspace()
                    : features.refetch())
                }
              >
                <RefreshCw className="mr-2 size-4" />
                {t("common:actions.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        </PageContainer>
      </>
    );
  if (!features.isOn("feature.timeline"))
    return (
      <>
        <PageTitle title={title} />
        <PageContainer>
          <PageHeader title={title} />
          <FeatureOff feature="workspaceTimeline" headingLevel={2} />
        </PageContainer>
      </>
    );
  return (
    <>
      <PageTitle title={title} />
      <PageContainer
        scroll={!hasLanes}
        className={hasLanes ? "h-full min-h-0" : undefined}
      >
        <PageHeader
          className="shrink-0"
          title={title}
          actions={
            <div className="flex flex-wrap gap-2">
              {hasLanes ? (
                <Button size="sm" variant="outline" onClick={jumpToToday}>
                  {t("tasksExtra:gantt.jumpToToday")}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={scale === "weeks" ? "default" : "outline"}
                aria-pressed={scale === "weeks"}
                onClick={() => onScaleChange("weeks")}
              >
                {t("tasksExtra:gantt.scale.weeks")}
              </Button>
              <Button
                size="sm"
                variant={scale === "months" ? "default" : "outline"}
                aria-pressed={scale === "months"}
                onClick={() => onScaleChange("months")}
              >
                {t("tasksExtra:gantt.scale.months")}
              </Button>
            </div>
          }
        />
        {query.isLoading ? (
          <LoadingStatus visible label={t("common:pageLoading")}>
            <Skeleton className="h-24 w-full" />
          </LoadingStatus>
        ) : null}
        {query.isError && !query.isFetchNextPageError ? (
          <Alert variant="error" role="alert" className="shrink-0">
            <AlertCircle className="size-4" />
            <AlertTitle>
              {t("tasksExtra:gantt.workspaceTimelineLoadFailed")}
            </AlertTitle>
            <AlertDescription>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void query.refetch()}
              >
                <RefreshCw className="mr-2 size-4" />
                {t("common:actions.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {!query.isError && !query.isLoading && lanes.length === 0 ? (
          <div
            data-testid="workspace-timeline-empty"
            className="rounded-md border border-border p-8 text-center text-sm text-muted-foreground"
          >
            {t("tasksExtra:gantt.workspaceTimelineEmpty")}
          </div>
        ) : null}
        {outsideRangeCount > 0 ? (
          <p
            data-testid="workspace-timeline-outside"
            className="shrink-0 text-sm text-muted-foreground"
          >
            {t("tasksExtra:gantt.outsideRange", { count: outsideRangeCount })}{" "}
            <Link className="underline" to={routes.agentAllTasks.path}>
              {t("tasksExtra:gantt.outsideRangeList")}
            </Link>
          </p>
        ) : null}
        {milestonesTruncated ? (
          <p className="shrink-0 text-sm text-muted-foreground">
            {t("tasksExtra:gantt.milestonesTruncated", {
              count: milestones.length,
            })}
          </p>
        ) : null}
        {hasLanes ? (
          <section
            ref={scrollRef}
            aria-label={title}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be reachable by keyboard.
            tabIndex={0}
            data-scroll-owner="virtualized"
            data-testid="workspace-timeline-scroll"
            onScroll={handleScroll}
            className="min-h-0 flex-1 overflow-auto overscroll-x-contain rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring"
          >
            <div className="relative min-w-full w-max">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-0 flex"
              >
                <div className="w-36 shrink-0 sm:w-64" />
                <div
                  className="relative min-w-0 flex-1"
                  style={{ width: trackWidth, minWidth: trackWidth }}
                >
                  {ticks.map((tick) => (
                    <span
                      key={tick.day}
                      className="absolute inset-y-0 border-l border-border/70"
                      style={{ left: tick.left }}
                    />
                  ))}
                  <span
                    data-testid="workspace-timeline-today"
                    className="absolute inset-y-0 w-px bg-primary"
                    style={{ left: todayLeft }}
                  />
                </div>
              </div>
              <div className="sticky top-0 z-30 flex h-8 border-b border-border bg-background">
                <div className="sticky left-0 z-40 flex w-36 shrink-0 items-center border-r border-border bg-background px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground sm:w-64">
                  {t("tasksExtra:gantt.taskHeader")}
                </div>
                <div
                  ref={trackRef}
                  data-testid="workspace-timeline-axis"
                  className="relative h-8 min-w-0 flex-1 overflow-hidden text-xs text-muted-foreground"
                  style={{ width: trackWidth, minWidth: trackWidth }}
                >
                  {ticks.map((tick) => (
                    <span
                      key={tick.day}
                      className="absolute top-2 whitespace-nowrap pl-1"
                      style={{ left: tick.left }}
                    >
                      {formatDate(
                        tick.date,
                        scale === "months"
                          ? { month: "short", year: "2-digit" }
                          : { month: "short", day: "numeric" },
                      )}
                    </span>
                  ))}
                </div>
              </div>
              {lanes.map((lane) => {
                const isCollapsed = collapsed.has(lane.projectId);
                const summary = lane.summary;
                const summaryPos = summary
                  ? getWorkspaceTimelineBarPosition(
                      summary.startDay,
                      summary.endDay,
                      from,
                      to,
                      timeZone,
                    )
                  : null;
                const summaryScheduleText = summary
                  ? summary.startDay === summary.endDay
                    ? formatCalendarDateShort(summary.startDay)
                    : describeSchedule(
                        {
                          startDate: summary.startDay,
                          dueDate: summary.endDay,
                        },
                        timeZone,
                      )
                  : "";
                return (
                  <div
                    key={lane.projectId}
                    ref={(el) => {
                      if (el) laneRefs.current.set(lane.projectId, el);
                      else laneRefs.current.delete(lane.projectId);
                    }}
                    className="border-b border-border last:border-b-0"
                  >
                    <Collapsible
                      open={!isCollapsed}
                      onOpenChange={(open) => {
                        setCollapsed((current) => {
                          const next = new Set(current);
                          if (open) next.delete(lane.projectId);
                          else next.add(lane.projectId);
                          return next;
                        });
                        activeLaneIdRef.current = lane.projectId;
                        scrollLaneIntoViewIfOffscreen(lane);
                      }}
                    >
                      <div
                        data-testid={`workspace-timeline-project-header-${lane.key}`}
                        className="sticky top-8 z-20 flex min-h-10 items-stretch border-b border-border/60 bg-background"
                      >
                        <div className="sticky left-0 z-30 flex w-36 shrink-0 items-center border-r border-border bg-background sm:w-64">
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              className="h-full w-full justify-start gap-2 rounded-none px-2"
                            >
                              <span aria-hidden="true">
                                {isCollapsed ? (
                                  <ChevronRight className="size-4" />
                                ) : (
                                  <ChevronDown className="size-4" />
                                )}
                              </span>
                              <span className="truncate font-medium">
                                {lane.name}
                              </span>
                              <span className="shrink-0 text-muted-foreground">
                                <span className="hidden sm:inline">
                                  {lane.key} ·{" "}
                                </span>
                                {lane.items.length}
                              </span>
                              {isCollapsed && summaryScheduleText ? (
                                <span className="sr-only">
                                  {`, ${summaryScheduleText}`}
                                </span>
                              ) : null}
                            </Button>
                          </CollapsibleTrigger>
                        </div>
                        <div
                          className="relative min-w-0 flex-1"
                          style={{ width: trackWidth, minWidth: trackWidth }}
                        >
                          {summary && summaryPos && isCollapsed ? (
                            <>
                              <div
                                data-testid={`workspace-timeline-project-bar-${lane.key}`}
                                className={`absolute inset-y-1.5 min-w-2 overflow-hidden rounded-sm border ${getGanttTaskBarStateClass(summary.stateKind)}`}
                                style={summaryPos}
                                title={`${lane.name} · ${summaryScheduleText}`}
                              >
                                {summary.stateKind === "open" &&
                                summary.progressPct > 0 ? (
                                  <div
                                    aria-hidden="true"
                                    className="h-full bg-primary/25"
                                    style={{ width: `${summary.progressPct}%` }}
                                  />
                                ) : null}
                              </div>
                              {lane.milestones.length === 0 &&
                              summaryScheduleText ? (
                                <span
                                  aria-hidden="true"
                                  className="pointer-events-none absolute top-1/2 -translate-y-1/2 whitespace-nowrap text-[11px] text-muted-foreground"
                                  style={{
                                    left: `calc(${summaryPos.left} + max(${summaryPos.width}, 0.5rem) + 0.5rem)`,
                                  }}
                                >
                                  {summaryScheduleText}
                                </span>
                              ) : null}
                              {lane.milestones.map(({ milestone }) => {
                                const label = `${milestone.name} · ${formatCalendarDateShort(milestone.date)}`;
                                return (
                                  <span
                                    key={milestone.id}
                                    data-testid={`workspace-timeline-project-milestone-${milestone.id}`}
                                    className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-xs leading-none text-primary"
                                    style={{
                                      left: getWorkspaceTimelineBarPosition(
                                        milestone.date,
                                        milestone.date,
                                        from,
                                        to,
                                      ).left,
                                    }}
                                    title={label}
                                  >
                                    ◆<span className="sr-only">{label}</span>
                                  </span>
                                );
                              })}
                            </>
                          ) : null}
                          {summary && summaryPos && !isCollapsed ? (
                            <div
                              data-testid={`workspace-timeline-project-span-${lane.key}`}
                              aria-hidden="true"
                              className="pointer-events-none absolute top-1/2 h-1.5 min-w-1.5 -translate-y-1/2 rounded-full bg-primary/35"
                              style={summaryPos}
                            />
                          ) : null}
                        </div>
                      </div>
                      <CollapsiblePanel className="overflow-visible">
                        {lane.items.map((item) => (
                          <div key={item.id} className="flex min-h-9">
                            <div
                              className={`${RAIL_CLASS} flex items-center px-2`}
                            >
                              <Link
                                className="truncate text-xs text-muted-foreground underline"
                                to={routes.workItemDetail.path}
                                params={{ key: item.key }}
                              >
                                {item.key} · {item.title}
                                <span className="sr-only">
                                  {`, ${describeSchedule(item, timeZone)}, ${t(
                                    item.stateGroup === "completed"
                                      ? "tasksExtra:calendar.stateDone"
                                      : item.stateGroup === "cancelled"
                                        ? "tasksExtra:calendar.stateCancelled"
                                        : "tasksExtra:calendar.stateOpen",
                                  )}`}
                                </span>
                              </Link>
                            </div>
                            <div
                              className="relative min-w-0 flex-1"
                              style={{
                                width: trackWidth,
                                minWidth: trackWidth,
                              }}
                            >
                              <div
                                className={`absolute inset-y-1.5 min-w-1.5 rounded-sm border ${getGanttTaskBarStateClass(item.stateGroup === "completed" ? "completed" : item.stateGroup === "cancelled" ? "cancelled" : "open")}`}
                                style={getWorkspaceTimelineBarPosition(
                                  item.startDate,
                                  item.dueDate,
                                  from,
                                  to,
                                  timeZone,
                                )}
                                title={describeSchedule(item, timeZone)}
                              />
                            </div>
                          </div>
                        ))}
                        {lane.milestones.length > 0 ? (
                          <div className="flex min-h-9">
                            <div
                              className={`${RAIL_CLASS} flex items-center px-2 text-xs text-muted-foreground`}
                            >
                              {t("projectOverview:milestones.title")}
                            </div>
                            <div
                              className="relative min-w-0 flex-1"
                              style={{
                                width: trackWidth,
                                minWidth: trackWidth,
                                minHeight: `${1 + 1.25 * Math.max(...lane.milestones.map(({ line }) => line + 1))}rem`,
                              }}
                            >
                              {lane.milestones.map(({ milestone, line }) => (
                                <span
                                  key={milestone.id}
                                  className="absolute whitespace-nowrap text-xs text-muted-foreground"
                                  style={{
                                    top: `${0.5 + 1.25 * line}rem`,
                                    left: getWorkspaceTimelineBarPosition(
                                      milestone.date,
                                      milestone.date,
                                      from,
                                      to,
                                    ).left,
                                  }}
                                >
                                  ◆ {milestone.name} ·{" "}
                                  {formatCalendarDateShort(milestone.date)}
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </CollapsiblePanel>
                    </Collapsible>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
        {query.isFetchNextPageError ? (
          <Alert variant="error" role="alert" className="shrink-0">
            <AlertCircle className="size-4" />
            <AlertTitle>
              {t("tasksExtra:gantt.workspaceTimelineLoadFailed")}
            </AlertTitle>
            <AlertDescription>
              <Button
                variant="outline"
                size="sm"
                // A refused cursor (400) never succeeds again; reload from the first page.
                onClick={() =>
                  void (query.error instanceof HttpError &&
                  query.error.status === 400
                    ? query.refetch()
                    : query.fetchNextPage())
                }
              >
                <RefreshCw className="mr-2 size-4" />
                {t("common:actions.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {query.hasNextPage ? (
          <Button
            className="shrink-0 self-start"
            variant="outline"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage
              ? t("workItems:list.loadingMore")
              : t("workItems:list.loadMore")}
          </Button>
        ) : null}
      </PageContainer>
    </>
  );
}
