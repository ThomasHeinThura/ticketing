import { describe, expect, it } from "vitest";
import { buildWindows } from "../../../apps/api/src/scheduler/due-date-reminders";
import { overdueThresholdInScanWindow } from "../../../apps/api/src/scheduler/overdue-scan";
import { isReminderDue } from "../../../apps/api/src/scheduler/reminder-timing";
import { workItemReminderStillApplies } from "../../../apps/api/src/scheduler/work-item-reminders";
import { isPastDue } from "../../../packages/domain/src/due-date";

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

describe("overdueThresholdInScanWindow", () => {
  const windowStart = new Date("2026-12-02T00:00:00.000Z");
  const windowEnd = new Date("2026-12-02T01:00:00.000Z");
  const dateOnly = new Date("2026-12-01T00:00:00.000Z");

  it("includes the exact zoned threshold at either edge and excludes instants outside", () => {
    const inWindow = (at: Date, end: Date) =>
      overdueThresholdInScanWindow({
        dueDate: dateOnly,
        windowStart: at,
        windowEnd: end,
        timeZone: "UTC",
      });
    expect(
      overdueThresholdInScanWindow({
        dueDate: dateOnly,
        windowStart,
        windowEnd,
        timeZone: "UTC",
      }),
    ).toBe(true);
    expect(inWindow(new Date("2026-12-01T23:00:00.000Z"), windowStart)).toBe(
      true,
    );
    expect(
      overdueThresholdInScanWindow({
        dueDate: new Date("2026-12-01T00:00:00.001Z"),
        windowStart,
        windowEnd,
        timeZone: "UTC",
      }),
    ).toBe(true);
    expect(
      overdueThresholdInScanWindow({
        dueDate: new Date("2026-11-30T00:00:00.000Z"),
        windowStart,
        windowEnd,
        timeZone: "UTC",
      }),
    ).toBe(false);
  });

  it("keeps a repeat scan idempotent by classifying the same threshold the same way", () => {
    const input = {
      dueDate: dateOnly,
      windowStart,
      windowEnd,
      timeZone: "America/New_York",
    };
    expect(overdueThresholdInScanWindow(input)).toBe(
      overdueThresholdInScanWindow(input),
    );
  });

  it("keeps rearmed items strictly disjoint from the regular window", () => {
    const input = {
      dueDate: dateOnly,
      windowStart,
      windowEnd,
      timeZone: "UTC",
    };
    expect(overdueThresholdInScanWindow(input)).toBe(true);
    expect(overdueThresholdInScanWindow({ ...input, rearmed: true })).toBe(
      false,
    );
    expect(
      overdueThresholdInScanWindow({
        ...input,
        windowStart: new Date("2026-12-02T02:00:00.000Z"),
        windowEnd: new Date("2026-12-02T03:00:00.000Z"),
        rearmed: true,
      }),
    ).toBe(true);
  });

  it.each([
    [
      "America/New_York",
      "2026-03-07T12:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
    ],
    [
      "America/New_York",
      "2026-10-31T12:00:00.000Z",
      "2026-11-01T04:00:00.000Z",
    ],
    [
      "Australia/Lord_Howe",
      "2026-10-03T12:00:00.000Z",
      "2026-10-03T13:30:00.000Z",
    ],
  ])("uses the DST-safe threshold in %s", (timeZone, dueDate, thresholdIso) => {
    const threshold = new Date(thresholdIso);
    expect(
      overdueThresholdInScanWindow({
        dueDate: new Date(dueDate),
        windowStart: new Date(threshold.getTime() - 1),
        windowEnd: threshold,
        timeZone,
      }),
    ).toBe(true);
    expect(
      overdueThresholdInScanWindow({
        dueDate: new Date(dueDate),
        windowStart: new Date(threshold.getTime() + 1),
        windowEnd: new Date(threshold.getTime() + 60_000),
        timeZone,
      }),
    ).toBe(false);
  });

  it("changes the owned scan window when the instance timezone changes", () => {
    const input = {
      dueDate: new Date("2026-12-01T00:00:00.000Z"),
      windowStart: new Date("2026-12-01T10:00:00.000Z"),
      windowEnd: new Date("2026-12-01T11:00:00.000Z"),
    };
    expect(
      overdueThresholdInScanWindow({ ...input, timeZone: "Etc/GMT-14" }),
    ).toBe(true);
    expect(overdueThresholdInScanWindow({ ...input, timeZone: "UTC" })).toBe(
      false,
    );
  });

  it("keeps a Goose Bay due instant inside the widened historical fallback scan", () => {
    expect(
      overdueThresholdInScanWindow({
        dueDate: new Date("2009-11-01T03:30:00.000Z"),
        windowStart: new Date("2009-11-01T02:10:00.000Z"),
        windowEnd: new Date("2009-11-01T03:10:00.000Z"),
        timeZone: "America/Goose_Bay",
      }),
    ).toBe(true);
  });

  it("classifies only items newly overdue at a timezone switch", () => {
    const now = new Date("2026-12-02T11:55:00.000Z");
    const newlyOverdue = new Date("2026-12-01T00:00:00.000Z");
    const historical = new Date("2026-11-25T00:00:00.000Z");
    expect(isPastDue(newlyOverdue, now, "Etc/GMT+12")).toBe(false);
    expect(isPastDue(newlyOverdue, now, "Etc/GMT-14")).toBe(true);
    expect(isPastDue(historical, now, "Etc/GMT+12")).toBe(true);
    expect(isPastDue(historical, now, "Etc/GMT-14")).toBe(true);
  });
});
