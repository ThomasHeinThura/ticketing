import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { GanttTaskBar } from "@/components/gantt/gantt-task-bar";
import {
  currentWorkItemVersion,
  workItemMutationScope,
  writeWorkItemResponse,
} from "@/components/work-item/work-item-save";
import updateWorkItem from "@/fetchers/work-item/update-work-item";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { dayMoved, isoToDay, validateScheduleMove } from "@/lib/work-item-date";

export function CanonicalGanttTaskBar(
  props: ComponentProps<typeof GanttTaskBar> & { workspaceId: string },
) {
  const { task, workspaceId } = props;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const timeZone = useInstanceTimezone();
  const permission = useWorkspacePermission(workspaceId, task.projectId);
  const save = useMutation({
    scope: workItemMutationScope(task.id),
    mutationFn: async (fields: { startDate?: string; dueDate?: string }) => {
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
  // A due day can project before the start day (a short timed range in a zone behind UTC).
  // The bar is drawn earliest day first, so its left edge is then the due date.
  const startDay = isoToDay(task.startDate);
  const dueDay = isoToDay(task.dueDate, timeZone);
  const endpointsSwapped = Boolean(startDay && dueDay && startDay > dueDay);
  return (
    <GanttTaskBar
      {...props}
      endpointsSwapped={endpointsSwapped}
      canEditDates={
        !permission.isCheckingPermissions &&
        permission.canUpdateTasks() &&
        !save.isPending
      }
      onDatesChange={async (left, right) => {
        const [start, end] = endpointsSwapped ? [right, left] : [left, right];
        const startMoved = dayMoved(
          start,
          task.startDate ?? task.dueDate,
          task.startDate ? undefined : timeZone,
        );
        const endMoved = dayMoved(
          end,
          task.dueDate ?? task.startDate,
          task.dueDate ? timeZone : undefined,
        );
        if (!startMoved && !endMoved) return;
        // A whole-bar move of a one-date item moves that date and adds no other.
        const wholeMove = startMoved && endMoved;
        const fields = validateScheduleMove(
          task,
          {
            ...(startMoved && (task.startDate || !wholeMove) ? { start } : {}),
            ...(endMoved && (task.dueDate || !wholeMove) ? { due: end } : {}),
          },
          timeZone,
        );
        if (!fields)
          throw new Error(t("workItems:journey.invalidScheduleMove"));
        try {
          await save.mutateAsync(fields);
        } catch {
          throw new Error(t("workItems:journey.saveError"));
        }
      }}
    />
  );
}
