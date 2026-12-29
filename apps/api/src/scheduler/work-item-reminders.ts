import { randomUUID } from "node:crypto";
import { isPastDue, overdueThresholdInstant } from "@taskdesk/domain";
import db from "../database";
import {
  findInstanceTimezone,
  shareInstanceTimezone,
} from "../instance/settings/repository";
import { enqueueNotificationEvent } from "../notification/fanout";
import { resolveWorkItemReminderRecipients } from "../notification/work-item-reminder-recipients";
import { buildWindows } from "./due-date-reminders";
import {
  assertJobExecutionOwned,
  JobExecutionReservationLostError,
} from "./leader-lock";
import {
  insertWorkItemReminderSent,
  listWorkItemsNeedingReminder,
  lockLiveReminderProject,
  lockReminderWorkItem,
  type ReminderType,
} from "./repository";

export type ReminderItem = Awaited<
  ReturnType<typeof listWorkItemsNeedingReminder>
>[number];

/** The locked row still matches what the scan selected: same due date and assignee. */
export function workItemReminderStillApplies(
  locked: { dueDate: Date | null; assigneeId: string | null },
  scanned: { dueDate: Date | null; assigneeId: string | null },
): boolean {
  return (
    locked.assigneeId !== null &&
    locked.assigneeId === scanned.assigneeId &&
    locked.dueDate?.getTime() === scanned.dueDate?.getTime()
  );
}

const MINUTE_MS = 60_000;

export async function processWorkItemReminder(
  item: ReminderItem,
  reminderType: ReminderType,
  now: Date,
) {
  if (!item.userId || !item.dueDate) return;
  const kind =
    reminderType === "overdue" ? "work_item.overdue" : "work_item.due_soon";
  const dueDate = item.dueDate;

  // Marker, outbox event and inbox/delivery fan-out commit together; a second replica's
  // insert conflicts and sends nothing. Eligibility is re-checked under the row lock.
  await db.transaction(async (tx) => {
    const timeZone =
      reminderType === "overdue" ? await shareInstanceTimezone(tx) : "UTC";
    // Project before item: an import holds the project lock while it locks linked items.
    if (!(await lockLiveReminderProject(item.projectId, tx))) return;
    const locked = await lockReminderWorkItem(item.id, tx);
    if (!locked || !workItemReminderStillApplies(locked, item)) return;
    if (reminderType === "overdue" && !isPastDue(dueDate, now, timeZone))
      return;
    if (locked.projectId !== item.projectId) return;
    if (!(await insertWorkItemReminderSent(item.id, reminderType, tx))) return;
    const comparison =
      reminderType === "overdue"
        ? overdueThresholdInstant(dueDate, timeZone)
        : dueDate;
    const hours = Math.max(
      0,
      Math.round(
        Math.abs(comparison.getTime() - now.getTime()) / (60 * MINUTE_MS),
      ),
    );
    await enqueueNotificationEvent(
      tx,
      {
        id: `evt_${randomUUID()}`,
        kind,
        occurredAt: now.toISOString(),
        actor: { type: "system", id: null, name: "TaskDesk" },
        scope: {
          workspaceId: locked.workspaceId,
          ...(locked.organisationId
            ? { organisationId: locked.organisationId }
            : {}),
          projectId: locked.projectId,
        },
        payload: {
          workItemId: item.id,
          key: locked.key,
          url: `/agent/work-items/${encodeURIComponent(locked.key)}`,
          dueDate: dueDate.toISOString(),
          ...(reminderType === "overdue"
            ? { hoursOverdue: hours }
            : { hoursRemaining: hours }),
        },
        causationId: null,
        depth: 0,
        originAutomationId: null,
      },
      { resolveRecipients: resolveWorkItemReminderRecipients },
    );
  });
}

/** `work_item.due_soon` / `work_item.overdue` of the `reminder-scan` job (#1294). */
export async function scanWorkItemReminders(
  now = new Date(),
): Promise<{ degraded: boolean }> {
  let degraded = false;
  const timeZone = await findInstanceTimezone();
  // The overdue window is followed by a pass over re-armed items older than the window.
  const scans = Object.values(buildWindows(now)).flatMap((window) =>
    window.type === "overdue"
      ? [
          { window, rearmed: false },
          { window, rearmed: true },
        ]
      : [{ window, rearmed: false }],
  );
  for (const { window, rearmed } of scans) {
    await assertJobExecutionOwned();
    try {
      const items = await listWorkItemsNeedingReminder(
        window.start,
        window.end,
        window.type,
        rearmed,
        timeZone,
      );
      for (const item of items) {
        await assertJobExecutionOwned();
        try {
          await processWorkItemReminder(item, window.type, now);
        } catch (error) {
          if (error instanceof JobExecutionReservationLostError) throw error;
          degraded = true;
          console.error("Failed to process work item reminder", {
            workItemId: item.id,
            reminderType: window.type,
            error,
          });
        }
      }
    } catch (error) {
      if (error instanceof JobExecutionReservationLostError) throw error;
      degraded = true;
      console.error("Failed to query work items for reminders", {
        reminderType: window.type,
        error,
      });
    }
  }
  return { degraded };
}
