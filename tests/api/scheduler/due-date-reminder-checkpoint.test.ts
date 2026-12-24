import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertOwned: vi.fn(),
  createNotification: vi.fn(),
  listTasks: vi.fn(),
  lockTask: vi.fn(),
  insertSent: vi.fn(),
  ReservationLost: class extends Error {},
}));

vi.mock("../../../apps/api/src/scheduler/leader-lock", () => ({
  assertJobExecutionOwned: () => mocks.assertOwned(),
  withJobLease: (_name: string, run: () => unknown) => run(),
  JobExecutionReservationLostError: mocks.ReservationLost,
}));
vi.mock(
  "../../../apps/api/src/notification/controllers/create-notification",
  () => ({
    default: (...args: unknown[]) => mocks.createNotification(...args),
  }),
);
vi.mock("../../../apps/api/src/database", () => ({
  default: { transaction: (fn: (tx: unknown) => unknown) => fn({}) },
}));
vi.mock("../../../apps/api/src/events", () => ({
  publishEvent: vi.fn(async () => {}),
}));
vi.mock("../../../apps/api/src/instance/settings/repository", () => ({
  findInstanceTimezone: vi.fn(async () => "UTC"),
  shareInstanceTimezone: vi.fn(async () => "UTC"),
}));
vi.mock("../../../apps/api/src/scheduler/repository", () => ({
  insertReminderSent: (...args: unknown[]) => mocks.insertSent(...args),
  listTasksNeedingReminder: (...args: unknown[]) => mocks.listTasks(...args),
  lockReminderTask: (...args: unknown[]) => mocks.lockTask(...args),
}));

import { checkDueDateReminders } from "../../../apps/api/src/scheduler/due-date-reminders";

describe("due-date reminder checkpoints", () => {
  beforeEach(() => {
    mocks.assertOwned.mockReset().mockResolvedValue(undefined);
    mocks.createNotification.mockReset().mockResolvedValue(undefined);
    mocks.listTasks.mockReset();
    mocks.insertSent.mockReset().mockResolvedValue(true);
    mocks.lockTask.mockReset().mockResolvedValue({ dueDate: null });
  });

  it("scans upcoming, regular overdue, and rearmed overdue windows", async () => {
    mocks.listTasks.mockResolvedValue([]);
    await checkDueDateReminders();
    expect(mocks.listTasks).toHaveBeenCalledTimes(3);
    for (const [start, end] of mocks.listTasks.mock.calls) {
      expect(end.getTime() - start.getTime()).toBe(24 * 60 * 60_000);
    }
    expect(mocks.listTasks.mock.calls.map((call) => call[4])).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("finishes the current reminder pair and refuses the next task", async () => {
    const dueDate = new Date(Date.now() - 25 * 60 * 60_000);
    mocks.lockTask.mockResolvedValue({
      dueDate,
      userId: "user-one",
      isFinal: false,
    });
    mocks.listTasks
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "task-one",
          title: "First",
          userId: "user-one",
          dueDate,
          projectId: "project-one",
          leadTimeMinutes: null,
        },
        {
          id: "task-two",
          title: "Second",
          userId: "user-two",
          dueDate,
          projectId: "project-two",
          leadTimeMinutes: null,
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.assertOwned
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new mocks.ReservationLost("reservation lost"));

    await expect(checkDueDateReminders()).rejects.toThrow("reservation lost");
    expect(mocks.insertSent).toHaveBeenCalledOnce();
    expect(mocks.createNotification).toHaveBeenCalledOnce();
  });
});
