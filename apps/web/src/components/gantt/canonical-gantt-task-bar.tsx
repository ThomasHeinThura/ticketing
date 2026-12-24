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
import { dayMoved, dayToIso } from "@/lib/work-item-date";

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
      // Send only an endpoint whose day moved; the untouched one is never rewritten.
      const startMoved = task.startDate
        ? dayMoved(start, task.startDate)
        : dayMoved(start, task.dueDate, timeZone);
      const endMoved = task.dueDate
        ? dayMoved(end, task.dueDate, timeZone)
        : dayMoved(end, task.startDate);
      if (!startMoved && !endMoved) return;
      const updated = await updateWorkItem({
        key: task.id,
        version: currentWorkItemVersion(queryClient, {
          key: task.id,
          version: task.version,
        }),
        ...(startMoved ? { startDate: dayToIso(start, task.startDate) } : {}),
        ...(endMoved ? { dueDate: dayToIso(end, task.dueDate, timeZone) } : {}),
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
