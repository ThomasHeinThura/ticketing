import { describe, expect, it } from "vitest";
import { buildWindows } from "../../../apps/api/src/scheduler/due-date-reminders";
import { isReminderDue } from "../../../apps/api/src/scheduler/reminder-timing";
import { workItemReminderStillApplies } from "../../../apps/api/src/scheduler/work-item-reminders";

const due = new Date("2026-12-01T10:00:00.000Z");
const scanned = { dueDate: due, assigneeId: "person-1" };

describe("work item reminder windows", () => {
  const now = new Date("2026-12-01T10:00:00.000Z");
  const windows = buildWindows(now);

  it("reuses the legacy 24 hour windows and notification types", () => {
    expect(windows.overdue.end).toEqual(now);
    expect(windows.overdue.start.getTime()).toBe(now.getTime() - 86_400_000);
    expect(windows.overdue.type).toBe("overdue");
    expect(windows.overdue.notificationType).toBe("task_overdue");
    expect(windows.upcoming.type).toBe("configured_before");
    expect(windows.upcoming.notificationType).toBe("due_date_reminder");
  });

  it("is due once the lead time has been reached and stays due for the window", () => {
    const leadTimeMinutes = 60;
    const at = (minutes: number) => new Date(due.getTime() + minutes * 60_000);
    expect(isReminderDue({ dueDate: due, leadTimeMinutes, now: at(-61) })).toBe(
      false,
    );
    expect(isReminderDue({ dueDate: due, leadTimeMinutes, now: at(-60) })).toBe(
      true,
    );
    expect(
      isReminderDue({ dueDate: due, leadTimeMinutes, now: at(24 * 60 - 60) }),
    ).toBe(true);
    expect(
      isReminderDue({ dueDate: due, leadTimeMinutes, now: at(24 * 60 - 59) }),
    ).toBe(false);
  });
});

describe("workItemReminderStillApplies", () => {
  const locked = { ...scanned };

  it("accepts an unchanged item", () => {
    expect(workItemReminderStillApplies(locked, scanned)).toBe(true);
  });

  it("rejects a moved due date and a cleared or changed assignee", () => {
    expect(
      workItemReminderStillApplies(
        { ...locked, dueDate: new Date(due.getTime() + 1) },
        scanned,
      ),
    ).toBe(false);
    expect(
      workItemReminderStillApplies({ ...locked, dueDate: null }, scanned),
    ).toBe(false);
    expect(
      workItemReminderStillApplies({ ...locked, assigneeId: null }, scanned),
    ).toBe(false);
    expect(
      workItemReminderStillApplies(
        { ...locked, assigneeId: "person-2" },
        scanned,
      ),
    ).toBe(false);
  });
});
