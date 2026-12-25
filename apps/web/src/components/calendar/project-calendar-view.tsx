import { useLocation, useNavigate } from "@tanstack/react-router";
import { useDelayedPending, useIsMobile } from "@taskdesk/ui";
import { format, startOfMonth } from "date-fns";
import { type JSX, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import CalendarToolbar from "@/components/calendar/calendar-toolbar";
import MonthGrid from "@/components/calendar/month-grid";
import {
  buildMonthWeeks,
  tasksInWeeks,
} from "@/components/calendar/month-grid-model";
import ScheduleFilterChips, {
  buildScheduleFilterChips,
} from "@/components/calendar/schedule-filter-chips";
import ScheduleViewState, {
  scheduleViewStatus,
} from "@/components/calendar/schedule-view-state";
import ProjectLayout from "@/components/common/project-layout";
import ProjectTaskSearchHeader from "@/components/common/project-task-search-header";
import PageTitle from "@/components/page-title";
import { useRescheduleWorkItem } from "@/components/work-item/work-item-calendar-reschedule";
import {
  ScheduleSelectionBar,
  ScheduleSelectionToggle,
  useScheduleSelection,
} from "@/components/work-item/work-item-calendar-selection";
import WorkItemSidePane from "@/components/work-item/work-item-side-pane";
import { shortcuts } from "@/constants/shortcuts";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useScheduleProject } from "@/hooks/queries/work-item/use-schedule-project";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { authClient } from "@/lib/auth-client";
import { filterProjectTasks } from "@/lib/filter-project-tasks";
import type {
  CalendarView,
  ProjectCalendarSearch,
} from "@/lib/project-board-search";
import {
  projectViewFiltersFromSearch,
  withProjectViewState,
} from "@/lib/project-board-search-state";
import {
  buildCalendarRange,
  calendarAnchorDay,
  dateFromCalendarMonth,
  shiftCalendarSearch,
  switchCalendarView,
} from "@/lib/project-calendar-state";
import { createProjectViewShortcutHandlers } from "@/lib/project-layout-navigation";
import {
  getProjectLayoutStorage,
  writeProjectLayoutPreference,
} from "@/lib/project-layout-preference";
import { useServerToday } from "@/lib/server-clock";
import { toScheduledTasks } from "@/lib/task-schedule";
import { toast } from "@/lib/toast";
import { useUserPreferencesStore } from "@/store/user-preferences";

// Lanes are capped so a busy week cannot push a row taller than the viewport;
// anything past the cap surfaces as a per-day overflow hint. A week or day has the whole
// viewport to itself, so it shows more lanes.
const MAX_LANES_DESKTOP = 3;
const MAX_LANES_MOBILE = 2;
const MAX_LANES_RANGE = 12;

export type ProjectCalendarViewProps = {
  projectId: string;
  workspaceId: string;
  /** Canonical key when rendered under `/agent/projects/$projectKey/calendar`. */
  projectKey?: string;
  search: ProjectCalendarSearch;
  onSearchChange: (
    update: (previous: ProjectCalendarSearch) => ProjectCalendarSearch,
    options?: { replace?: boolean },
  ) => void;
};

export default function ProjectCalendarView({
  projectId,
  workspaceId,
  projectKey,
  search,
  onSearchChange,
}: ProjectCalendarViewProps): JSX.Element {
  const { t } = useTranslation();
  const { taskId, month } = search;
  const view: CalendarView = search.calendarView ?? "month";
  const navigate = useNavigate();
  const location = useLocation();
  const { data: session } = authClient.useSession();
  const {
    data: project,
    isLoading,
    isError,
    refetch,
  } = useScheduleProject(projectId, workspaceId, search.filter);
  const weekStartsOn = useUserPreferencesStore((state) => state.weekStartsOn);
  const permission = useWorkspacePermission(workspaceId, projectId);
  const reschedule = useRescheduleWorkItem(projectId);
  const timeZone = useInstanceTimezone();
  const canReschedule =
    !permission.isCheckingPermissions && permission.canUpdateTasks();
  const handleReschedule = useCallback(
    (task: Parameters<typeof reschedule.reschedule>[0], dayShift: number) =>
      reschedule.reschedule(
        task,
        dayShift,
        () => toast.error(t("workItems:journey.saveError")),
        () => toast.error(t("workItems:journey.invalidScheduleMove")),
      ),
    [reschedule, t],
  );
  const isMobile = useIsMobile();
  const today = useServerToday();
  const visibleMonth = useMemo(
    () => dateFromCalendarMonth(month ?? "", startOfMonth(today)),
    [month, today],
  );

  const filters = projectViewFiltersFromSearch(search);
  const scheduledTasks = useMemo(() => {
    if (!project) return [];
    const filterOptions = {
      filters,
      query: search.q,
      projectSlug: project.slug,
      weekStartsOn,
      timeZone,
    };
    return toScheduledTasks(
      {
        ...project,
        columns: project.columns.map((column) => ({
          ...column,
          tasks: filterProjectTasks(column.tasks, filterOptions),
        })),
        plannedTasks: filterProjectTasks(
          project.plannedTasks ?? [],
          filterOptions,
        ),
      },
      timeZone,
    );
  }, [filters, project, search.q, timeZone, weekStartsOn]);

  const isFiltered =
    buildScheduleFilterChips(search).length > 0 || Boolean(search.q?.trim());
  const viewStatus = scheduleViewStatus({
    isLoading,
    isError,
    isEmpty: scheduledTasks.length === 0,
  });

  const placeholderVisible = useDelayedPending(viewStatus === "loading");

  // `VW-25`: the week and day views are anchored on the URL's `date` (else today); the month
  // view keeps its own `month`. A week or day is one row of the same grid.
  const anchorDate = search.date;
  const anchor = useMemo(
    () => calendarAnchorDay({ date: anchorDate }, today),
    [anchorDate, today],
  );
  const weeks = useMemo(
    () =>
      view === "month"
        ? buildMonthWeeks(visibleMonth, weekStartsOn)
        : buildCalendarRange(view, anchor, weekStartsOn),
    [anchor, view, visibleMonth, weekStartsOn],
  );
  const gridMonth = view === "month" ? visibleMonth : anchor;

  // Select all, and the selection itself, only reach what the visible weeks show.
  const visibleKeys = useMemo(
    () => tasksInWeeks(weeks, scheduledTasks).map((task) => task.id),
    [weeks, scheduledTasks],
  );
  const selection = useScheduleSelection({
    projectId,
    allKeys: visibleKeys,
    paneOpen: Boolean(taskId),
  });

  const handlePreviousMonth = useCallback(() => {
    onSearchChange((previous) =>
      shiftCalendarSearch(previous, view, visibleMonth, anchor, -1),
    );
  }, [anchor, onSearchChange, view, visibleMonth]);

  const handleNextMonth = useCallback(() => {
    onSearchChange((previous) =>
      shiftCalendarSearch(previous, view, visibleMonth, anchor, 1),
    );
  }, [anchor, onSearchChange, view, visibleMonth]);

  const handleToday = useCallback(() => {
    onSearchChange((previous) =>
      withProjectViewState(previous, { month: undefined, date: undefined }),
    );
  }, [onSearchChange]);

  const handleViewChange = useCallback(
    (next: CalendarView) => {
      onSearchChange((previous) =>
        switchCalendarView(previous, view, next, visibleMonth, anchor, today),
      );
    },
    [anchor, onSearchChange, today, view, visibleMonth],
  );

  const updateQuery = useCallback(
    (q: string) => {
      onSearchChange(
        (previous) => withProjectViewState(previous, { q: q || undefined }),
        { replace: true },
      );
    },
    [onSearchChange],
  );

  const handleOpenTask = useCallback(
    (nextTaskId: string) => {
      if (selection.active) {
        selection.toggleKey(nextTaskId);
        return;
      }
      onSearchChange(
        (previous) => withProjectViewState(previous, { taskId: nextTaskId }),
        { replace: true },
      );
    },
    [onSearchChange, selection],
  );

  const handleCloseTaskSheet = useCallback(() => {
    onSearchChange(
      (previous) => withProjectViewState(previous, { taskId: undefined }),
      { replace: true },
    );
  }, [onSearchChange]);

  const viewShortcutHandlers = createProjectViewShortcutHandlers(
    {
      workspaceId,
      projectId,
      projectKey: projectKey ? (project?.slug ?? projectKey) : undefined,
    },
    location.searchStr,
    (href) => navigate({ href }),
    (layout) =>
      writeProjectLayoutPreference(
        getProjectLayoutStorage(),
        session?.user.id,
        projectId,
        layout,
      ),
  );

  useRegisterShortcuts({
    sequentialShortcuts: {
      [shortcuts.view.prefix]: {
        [shortcuts.view.board]: viewShortcutHandlers.board,
        [shortcuts.view.list]: viewShortcutHandlers.list,
        [shortcuts.view.backlog]: viewShortcutHandlers.backlog,
        [shortcuts.view.gantt]: viewShortcutHandlers.gantt,
        [shortcuts.view.calendar]: () => {},
      },
    },
  });

  const handleSelectDay = useCallback(
    (day: Date) => {
      onSearchChange((previous) =>
        withProjectViewState(previous, {
          calendarView: "day",
          date: format(day, "yyyy-MM-dd"),
          month: undefined,
        }),
      );
    },
    [onSearchChange],
  );

  return (
    <ProjectLayout
      realtimeMode="canonical"
      projectId={projectId}
      workspaceId={workspaceId}
      activeView="calendar"
      headerActions={
        <ProjectTaskSearchHeader
          value={search.q ?? ""}
          onValueChange={updateQuery}
          placeholder={t("tasksExtra:boardSearchPlaceholder")}
          clearLabel={t("common:actions.clearAll")}
          activeLabel={t("tasksExtra:boardSearchActive")}
        />
      }
    >
      <PageTitle
        title={t("tasksExtra:calendar.pageTitle", { name: project?.name })}
        hideAppName
      />
      <div className="mx-auto flex h-full min-h-0 w-full max-w-[1440px] flex-col bg-background">
        <CalendarToolbar
          visibleMonth={gridMonth}
          anchor={anchor}
          rangeDays={weeks[0]}
          view={view}
          onViewChange={handleViewChange}
          onPreviousMonth={handlePreviousMonth}
          onNextMonth={handleNextMonth}
          onToday={handleToday}
          actions={
            <ScheduleSelectionToggle
              workspaceId={workspaceId}
              projectId={projectId}
              selection={selection}
            />
          }
        />
        <ScheduleSelectionBar
          workspaceId={workspaceId}
          projectId={projectId}
          selection={selection}
        />

        <ScheduleFilterChips
          search={search}
          onChange={(patch) =>
            onSearchChange(
              (previous) => withProjectViewState(previous, patch),
              { replace: true },
            )
          }
        />

        {viewStatus === "loading" ||
        viewStatus === "error" ||
        placeholderVisible ? (
          <ScheduleViewState
            layout="calendar"
            status={viewStatus === "error" ? "error" : "loading"}
            visible={viewStatus === "error" || placeholderVisible}
            isFiltered={isFiltered}
            onRetry={() => void refetch()}
          />
        ) : (
          <>
            {viewStatus === "empty" ? (
              <ScheduleViewState
                layout="calendar"
                status="empty"
                isFiltered={isFiltered}
                onRetry={() => void refetch()}
                compact
              />
            ) : null}
            <MonthGrid
              weeks={weeks}
              tasks={scheduledTasks}
              visibleMonth={gridMonth}
              maxLanes={
                view !== "month"
                  ? MAX_LANES_RANGE
                  : isMobile
                    ? MAX_LANES_MOBILE
                    : MAX_LANES_DESKTOP
              }
              projectSlug={project?.slug}
              onOpenTask={handleOpenTask}
              onReschedule={
                // A day has one column, so there is nowhere to drag a bar to; the date
                // editor in the detail pane is the way to move it (`VW-30`).
                canReschedule && !selection.selectionMode && view !== "day"
                  ? handleReschedule
                  : undefined
              }
              selectionMode={selection.active}
              selectedIds={selection.selectedKeys}
              today={today}
              onSelectDay={handleSelectDay}
            />
          </>
        )}

        <WorkItemSidePane itemKey={taskId} onClose={handleCloseTaskSheet} />
      </div>
    </ProjectLayout>
  );
}
