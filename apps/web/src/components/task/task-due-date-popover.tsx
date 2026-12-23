import {
  Button,
  Calendar,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@taskdesk/ui";
import { X } from "lucide-react";
import type { RefObject } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useUpdateTaskDueDate } from "@/hooks/mutations/task/use-update-task-due-date";
import useInstanceTimezone from "@/hooks/queries/config/use-instance-timezone";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { toast } from "@/lib/toast";
import {
  dayToIso,
  isDueDateOptionDisabled,
  isoToDay,
} from "@/lib/work-item-date";
import { useUserPreferencesStore } from "@/store/user-preferences";
import type Task from "@/types/task";

type TaskDueDatePopoverProps = {
  task: Task;
  taskRef?: RefObject<Task | undefined>;
  children: React.ReactNode;
};

export default function TaskDueDatePopover({
  task,
  taskRef,
  children,
}: TaskDueDatePopoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const weekStartsOn = useUserPreferencesStore((state) => state.weekStartsOn);
  const { mutateAsync: updateTaskDueDate } = useUpdateTaskDueDate();
  const { canUpdateTasks } = useWorkspacePermission();
  const timeZone = useInstanceTimezone();
  const canEdit = canUpdateTasks();

  const handleDateChange = async (date: Date | undefined) => {
    try {
      const currentTask = taskRef?.current ?? task;
      await updateTaskDueDate({
        ...currentTask,
        dueDate: dayToIso(date, currentTask.dueDate ?? null, timeZone),
      });
      toast.success(t("tasksExtra:popover.dueDate.updateSuccess"));
      setOpen(false);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("tasksExtra:popover.dueDate.updateError"),
      );
    }
  };

  if (!canEdit) return <>{children}</>;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="p-0" align="start">
        <Calendar
          mode="single"
          required
          selected={isoToDay(task.dueDate ?? null, timeZone)}
          onSelect={handleDateChange}
          disabled={
            task.startDate
              ? (day: Date) =>
                  isDueDateOptionDisabled(
                    day,
                    task.startDate ?? null,
                    task.dueDate ?? null,
                    timeZone,
                  )
              : undefined
          }
          className="w-full bg-popover"
          weekStartsOn={weekStartsOn}
        />
        {task.dueDate && (
          <div className="pt-2 border-t border-border">
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
              onClick={() => handleDateChange(undefined)}
            >
              <X className="h-4 w-4" />
              {t("tasksExtra:popover.dueDate.clear")}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
