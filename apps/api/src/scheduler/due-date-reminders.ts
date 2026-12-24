import { isPastDue } from "@taskdesk/domain";
import db from "../database";
import { publishEvent } from "../events";
import {
  findInstanceTimezone,
  shareInstanceTimezone,
} from "../instance/settings/repository";
import createNotification from "../notification/controllers/create-notification";
import {
  assertJobExecutionOwned,
  JobExecutionReservationLostError,
  withJobLease,
} from "./leader-lock";
import { REMINDER_WINDOW_MINUTES } from "./reminder-timing";
import {
  insertReminderSent,
  listTasksNeedingReminder,
  lockReminderTask,
  type ReminderType,
} from "./repository";

const MINUTE_MS = 60 * 1000;

export function buildWindows(now: Date) {
  const nowMs = now.getTime();

  return {
    upcoming: {
      start: new Date(nowMs - REMINDER_WINDOW_MINUTES * MINUTE_MS),
      end: now,
      type: "configured_before" as ReminderType,
      notificationType: "due_date_reminder" as const,
    },
    overdue: {
      end: now,
      start: new Date(nowMs - REMINDER_WINDOW_MINUTES * MINUTE_MS),
      type: "overdue" as ReminderType,
      notificationType: "task_overdue" as const,
    },
  };
}

async function getTasksNeedingReminder(
  windowStart: Date,
  windowEnd: Date,
  reminderType: ReminderType,
  timeZone: string,
  rearmed = false,
) {
  return listTasksNeedingReminder(
    windowStart,
    windowEnd,
    reminderType,
    timeZone,
    rearmed,
  );
}

async function processReminder(
  task: {
    id: string;
    title: string;
    userId: string | null;
    dueDate: Date | null;
    projectId: string;
    leadTimeMinutes: number | null;
  },
  reminderType: ReminderType,
  notificationType: "due_date_reminder" | "task_overdue",
  now: Date,
) {
  if (!task.userId) return;
  const userId = task.userId;

  // P0R1-04: the sent marker and the notification row commit together. A failure after the
  // marker rolls both back, so the next run retries; a committed marker always has its
  // notification (or a deliberate preference/reach skip). The realtime publish follows commit.
  const notification = await db.transaction(async (tx) => {
    const timeZone =
      reminderType === "overdue" ? await shareInstanceTimezone(tx) : "UTC";
    const current = await lockReminderTask(task.id, tx);
    if (
      !current ||
      current.dueDate?.getTime() !== task.dueDate?.getTime() ||
      current.userId !== userId ||
      current.isFinal
    )
      return null;
    if (
      reminderType === "overdue" &&
      (!task.dueDate || !isPastDue(task.dueDate, now, timeZone))
    )
      return null;
    const inserted = await insertReminderSent(task.id, reminderType, tx);
    if (!inserted) return null;
    return createNotification({
      userId,
      type: notificationType,
      eventData: {
        taskTitle: task.title,
        reminderType,
        leadTimeMinutes: task.leadTimeMinutes ?? 1440,
        dueDate: task.dueDate?.toISOString() ?? null,
      },
      resourceId: task.id,
      resourceType: "task",
      executor: tx,
    });
  });
  if (notification) {
    await publishEvent("notification.created", {
      notificationId: notification.id,
      userId,
    }).catch(() => {});
  }
}

export async function checkDueDateReminders(): Promise<{ degraded: boolean }> {
  return withJobLease(
    "due-date-reminders",
    async () => {
      const now = new Date();
      const timeZone = await findInstanceTimezone();
      const windows = buildWindows(now);
      let degraded = false;

      for (const window of [
        { ...windows.upcoming, rearmed: false },
        { ...windows.overdue, rearmed: false },
        { ...windows.overdue, rearmed: true },
      ]) {
        await assertJobExecutionOwned();
        try {
          const tasks = await getTasksNeedingReminder(
            window.start,
            window.end,
            window.type,
            timeZone,
            window.rearmed,
          );

          for (const task of tasks) {
            // A reminder is one unit from its sent marker through notification
            // creation. Check only before beginning the next task.
            await assertJobExecutionOwned();
            try {
              await processReminder(
                task,
                window.type,
                window.notificationType,
                now,
              );
            } catch (error) {
              if (error instanceof JobExecutionReservationLostError)
                throw error;
              degraded = true;
              console.error("Failed to process due date reminder", {
                taskId: task.id,
                reminderType: window.type,
                error,
              });
            }
          }
        } catch (error) {
          if (error instanceof JobExecutionReservationLostError) throw error;
          degraded = true;
          console.error("Failed to query tasks for due date reminders", {
            reminderType: window.type,
            error,
          });
        }
      }

      return { degraded };
    },
    () => ({ degraded: false }),
  );
}
