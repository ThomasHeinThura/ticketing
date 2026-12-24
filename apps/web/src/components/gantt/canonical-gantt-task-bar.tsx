import { useMutation, useQueryClient } from "@tanstack/react-query";
import { differenceInCalendarDays } from "date-fns";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { rescheduledFields } from "@/components/calendar/calendar-reschedule";
import { GanttTaskBar } from "@/components/gantt/gantt-task-bar";
import {
  currentWorkItemVersion,
  workItemMutationScope,
  writeWorkItemResponse,
} from "@/components/work-item/work-item-save";
import updateWorkItem from "@/fetchers/work-item/update-work-item";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { dayToIso } from "@/lib/work-item-date";

export function CanonicalGanttTaskBar(
  props: ComponentProps<typeof GanttTaskBar> & { workspaceId: string },
) {
  const { task, workspaceId } = props;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const permission = useWorkspacePermission(workspaceId, task.projectId);
  const timeZone = useInstanceTimezone();
  const save = useMutation({
    scope: workItemMutationScope(task.id),
    mutationFn: async ({ start, end }: { start: Date; end: Date }) => {
      // Compare with the edges the bar was drawn with, so an edge nobody dragged is never sent.
      const startShift = differenceInCalendarDays(start, task.scheduleStart);
      const endShift = differenceInCalendarDays(end, task.scheduleEnd);
      if (!startShift && !endShift) return;
      const fields =
        startShift === endShift && task.startDate && task.dueDate
          ? rescheduledFields(task, startShift, timeZone)
          : {
              ...(startShift
                ? { startDate: dayToIso(start, task.startDate) }
                : {}),
              ...(endShift
                ? { dueDate: dayToIso(end, task.dueDate, timeZone) }
                : {}),
            };
      const updated = await updateWorkItem({
        key: task.id,
        version: currentWorkItemVersion(queryClient, {
          key: task.id,
          version: task.version,
        }),
        ...fields,
      });
      writeWorkItemResponse(queryClient, task.id, updated, {
        startDate: updated.startDate,
        dueDate: updated.dueDate,
      });
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["work-items", task.projectId],
        }),
        queryClient.invalidateQueries({
          queryKey: ["work-items", "detail", task.id],
        }),
        queryClient.invalidateQueries({
          queryKey: ["work-items", "activity", task.id],
        }),
      ]);
    },
  });
  return (
    <GanttTaskBar
      {...props}
      canEditDates={
        !permission.isCheckingPermissions &&
        permission.canUpdateTasks() &&
        !save.isPending
      }
      onDatesChange={async (start, end) => {
        try {
          await save.mutateAsync({ start, end });
        } catch {
          throw new Error(t("workItems:journey.saveError"));
        }
      }}
    />
  );
}
