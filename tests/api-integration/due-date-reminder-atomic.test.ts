/**
 * P0R1-04: the due-date reminder's sent marker and its notification row commit in one
 * transaction. A failure after the marker rolls both back, so the next run delivers.
 */
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { checkDueDateReminders } from "../../apps/api/src/scheduler/due-date-reminders";
import * as schedulerRepository from "../../apps/api/src/scheduler/repository";
import updateTask from "../../apps/api/src/task/controllers/update-task";
import updateTaskDueDate from "../../apps/api/src/task/controllers/update-task-due-date";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { seedLegacy, setupWorld } from "./helpers/reach-world";

function utcMidnightDaysAgo(daysAgo: number, base = new Date()) {
  return new Date(
    Date.UTC(
      base.getUTCFullYear(),
      base.getUTCMonth(),
      base.getUTCDate() - daysAgo,
    ),
  );
}

function nextUtcMidnight(instant: Date) {
  return new Date(
    Date.UTC(
      instant.getUTCFullYear(),
      instant.getUTCMonth(),
      instant.getUTCDate() + 1,
    ),
  );
}

async function overdueTask() {
  const world = await setupWorld();
  const s = await seedLegacy(world, world.projectMember.user.id);
  await db
    .update(schema.taskTable)
    .set({
      userId: world.projectMember.user.id,
      dueDate: utcMidnightDaysAgo(1),
    })
    .where(eq(schema.taskTable.id, s.taskId));
  return { world, taskId: s.taskId };
}

const markers = (taskId: string) =>
  db
    .select()
    .from(schema.taskReminderSentTable)
    .where(eq(schema.taskReminderSentTable.taskId, taskId));
const notifications = (taskId: string) =>
  db
    .select()
    .from(schema.notificationTable)
    .where(eq(schema.notificationTable.resourceId, taskId));

describe("API integration: due-date reminder atomicity", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("writes the marker and the notification together and never repeats", async () => {
    const { taskId } = await overdueTask();
    expect(await checkDueDateReminders()).toEqual({ degraded: false });
    expect(await markers(taskId)).toHaveLength(1);
    const rows = await notifications(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe("task_overdue");

    await checkDueDateReminders();
    expect(await markers(taskId)).toHaveLength(1);
    expect(await notifications(taskId)).toHaveLength(1);
  });

  it("catches up overdue and upcoming reminders once after a missed scan", async () => {
    const { taskId } = await overdueTask();
    await db
      .update(schema.taskTable)
      .set({ dueDate: utcMidnightDaysAgo(1) })
      .where(eq(schema.taskTable.id, taskId));
    await checkDueDateReminders();
    await checkDueDateReminders();
    expect(
      (await notifications(taskId)).filter(
        (row) => row.type === "task_overdue",
      ),
    ).toHaveLength(1);

    const upcoming = await overdueTask();
    await db
      .update(schema.taskTable)
      .set({ dueDate: new Date(Date.now() + 60 * 60_000) })
      .where(eq(schema.taskTable.id, upcoming.taskId));
    await checkDueDateReminders();
    await checkDueDateReminders();
    expect(
      (await notifications(upcoming.taskId)).filter(
        (row) => row.type === "due_date_reminder",
      ),
    ).toHaveLength(1);
  });

  it("re-arms only legacy tasks newly overdue after a timezone switch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-02T11:55:00.000Z"));
    try {
      const world = await setupWorld();
      const due = new Date("2026-12-01T00:00:00.000Z");
      const historical = new Date("2026-11-30T00:00:00.000Z");
      const seeded = await seedLegacy(world, world.projectMember.user.id);
      const [firstTask] = await db
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, seeded.taskId));
      if (!firstTask) throw new Error("missing seeded legacy task");
      const [task3] = await db
        .insert(schema.taskTable)
        .values({
          projectId: world.project.id,
          userId: world.projectMember.user.id,
          title: "Historical legacy task",
          description: "d",
          priority: "medium",
          status: firstTask.status,
          columnId: firstTask.columnId,
          dueDate: historical,
          number: 3,
          position: 3,
        })
        .returning();
      const [task4] = await db
        .insert(schema.taskTable)
        .values({
          projectId: world.project.id,
          userId: world.projectMember.user.id,
          title: "Final legacy task",
          description: "d",
          priority: "medium",
          status: firstTask.status,
          columnId: firstTask.columnId,
          dueDate: due,
          number: 4,
          position: 4,
        })
        .returning();
      if (!task3 || !task4) throw new Error("missing inserted legacy task");
      await db
        .update(schema.taskTable)
        .set({ userId: world.projectMember.user.id, dueDate: due })
        .where(
          sql`${schema.taskTable.id} IN (${seeded.taskId}, ${seeded.otherTaskId})`,
        );
      const newlyOverdueId = seeded.taskId;
      const remindedId = seeded.otherTaskId;
      const historicalId = task3.id;
      const finalId = task4.id;
      const finalColumn = (
        await db
          .select({ id: schema.columnTable.id })
          .from(schema.columnTable)
          .where(
            and(
              eq(schema.columnTable.projectId, world.project.id),
              eq(schema.columnTable.isFinal, true),
            ),
          )
          .limit(1)
      )[0];
      if (!finalColumn) throw new Error("missing final column");
      await db
        .update(schema.taskTable)
        .set({ columnId: finalColumn.id })
        .where(eq(schema.taskTable.id, finalId));
      await db.insert(schema.taskReminderSentTable).values({
        taskId: remindedId,
        reminderType: "overdue",
      });
      await db
        .update(schema.instanceSettingTable)
        .set({ timezone: "Etc/GMT+12" })
        .where(eq(schema.instanceSettingTable.id, "singleton"));

      const [admin] = await db
        .insert(schema.userTable)
        .values({
          id: "timezone-switch-admin",
          name: "Admin",
          email: "timezone-switch-admin@example.test",
          role: "admin",
        })
        .returning();
      if (!admin) throw new Error("instance admin fixture missing");
      await ensureStaffPersonForUser(admin.id);
      mockAuthenticatedSession(admin);
      const [settings] = await db
        .select({ updatedAt: schema.instanceSettingTable.updatedAt })
        .from(schema.instanceSettingTable)
        .where(eq(schema.instanceSettingTable.id, "singleton"));
      if (!settings) throw new Error("instance settings fixture missing");
      const response = await createApp().app.request("/api/instance/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedUpdatedAt: settings.updatedAt.toISOString(),
          changes: { timezone: "Etc/GMT-14" },
        }),
      });
      expect(response.status).toBe(200);
      expect(
        (await markers(newlyOverdueId)).map((row) => row.reminderType),
      ).toEqual(["rearmed"]);
      for (const taskId of [remindedId, historicalId, finalId]) {
        expect(
          (await markers(taskId)).some((row) => row.reminderType === "rearmed"),
        ).toBe(false);
      }

      expect(await checkDueDateReminders()).toEqual({ degraded: false });
      expect(await checkDueDateReminders()).toEqual({ degraded: false });
      expect(
        (await notifications(newlyOverdueId)).filter(
          (row) => row.type === "task_overdue",
        ),
      ).toHaveLength(1);
      for (const taskId of [remindedId, historicalId, finalId]) {
        expect(
          (await notifications(taskId)).filter(
            (row) => row.type === "task_overdue",
          ),
        ).toHaveLength(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes timezone re-arm markers with concurrent due-date edits", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T11:55:00.000Z"));
    try {
      const { world, taskId } = await overdueTask();
      const now = new Date("2026-12-02T11:55:00.000Z");
      const historical = new Date("2026-11-30T00:00:00.000Z");
      const identity = await resolveIdentity({
        userId: world.projectMember.user.id,
        credential: "session",
      });
      if (!identity) throw new Error("missing identity");
      const hasRearmedMarker = async () =>
        (await markers(taskId)).some((row) => row.reminderType === "rearmed");
      const expectBlocked = async (pending: Promise<unknown>) => {
        let settled = false;
        void pending.then(
          () => (settled = true),
          () => (settled = true),
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(settled).toBe(false);
      };

      let releaseWriter!: () => void;
      let signalWriterLocked!: () => void;
      const writerLocked = new Promise<void>((resolve) => {
        signalWriterLocked = resolve;
      });
      const writerHold = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      const writerFirst = db.transaction(async (tx) => {
        await tx
          .select({ id: schema.taskTable.id })
          .from(schema.taskTable)
          .where(eq(schema.taskTable.id, taskId))
          .for("update");
        await tx
          .delete(schema.taskReminderSentTable)
          .where(eq(schema.taskReminderSentTable.taskId, taskId));
        await tx
          .update(schema.taskTable)
          .set({ dueDate: historical })
          .where(eq(schema.taskTable.id, taskId));
        signalWriterLocked();
        await writerHold;
      });
      await writerLocked;
      let rearmAfterWriter: Promise<number> | undefined;
      try {
        rearmAfterWriter = db.transaction((tx) =>
          schedulerRepository.rearmNewlyOverdueTasksForTimezoneChange(
            "Etc/GMT+12",
            "Etc/GMT-14",
            now,
            tx,
          ),
        );
        await expectBlocked(rearmAfterWriter);
      } finally {
        releaseWriter();
        await Promise.allSettled(
          rearmAfterWriter ? [writerFirst, rearmAfterWriter] : [writerFirst],
        );
      }
      expect(await rearmAfterWriter).toBe(0);
      expect(await hasRearmedMarker()).toBe(false);
      expect(await checkDueDateReminders()).toEqual({ degraded: false });
      expect(await notifications(taskId)).toHaveLength(0);

      await db
        .update(schema.taskTable)
        .set({ dueDate: new Date("2026-12-01T00:00:00.000Z") })
        .where(eq(schema.taskTable.id, taskId));
      let releaseRearm!: () => void;
      let signalRearmLocked!: () => void;
      const rearmLocked = new Promise<void>((resolve) => {
        signalRearmLocked = resolve;
      });
      const rearmHold = new Promise<void>((resolve) => {
        releaseRearm = resolve;
      });
      const rearmFirst = db.transaction(async (tx) => {
        const count =
          await schedulerRepository.rearmNewlyOverdueTasksForTimezoneChange(
            "Etc/GMT+12",
            "Etc/GMT-14",
            now,
            tx,
          );
        signalRearmLocked();
        await rearmHold;
        return count;
      });
      await rearmLocked;
      let editAfterRearm: Promise<unknown> | undefined;
      try {
        expect(await hasRearmedMarker()).toBe(false);
        editAfterRearm = updateTaskDueDate({
          identity,
          id: taskId,
          dueDate: historical.toISOString(),
          currentUserId: world.projectMember.user.id,
        });
        await expectBlocked(editAfterRearm);
      } finally {
        releaseRearm();
        await Promise.allSettled(
          editAfterRearm ? [rearmFirst, editAfterRearm] : [rearmFirst],
        );
      }
      expect(await rearmFirst).toBe(1);
      await editAfterRearm;
      expect(await hasRearmedMarker()).toBe(false);
      await db
        .update(schema.instanceSettingTable)
        .set({ timezone: "Etc/GMT-14" })
        .where(eq(schema.instanceSettingTable.id, "singleton"));
      expect(await checkDueDateReminders()).toEqual({ degraded: false });
      expect(await notifications(taskId)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears markers only when a full task update changes the due date", async () => {
    const { world, taskId } = await overdueTask();
    await checkDueDateReminders();
    expect(await markers(taskId)).toHaveLength(1);
    const task = (
      await db
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, taskId))
    )[0];
    if (!task?.dueDate) throw new Error("missing task or due date");
    const identity = await resolveIdentity({
      userId: world.projectMember.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("missing identity");
    const update = (dueDate: string) =>
      updateTask(
        identity,
        task.id,
        undefined,
        task.title,
        task.status,
        task.startDate?.toISOString(),
        dueDate,
        task.projectId,
        task.description ?? "",
        task.priority,
        task.position ?? 0,
        task.userId ?? undefined,
        world.projectMember.user.id,
      );
    await update(task.dueDate.toISOString());
    expect(await markers(taskId)).toHaveLength(1);
    await update(
      new Date(utcMidnightDaysAgo(1).getTime() + 60 * 60_000).toISOString(),
    );
    expect(await markers(taskId)).toHaveLength(0);
    await checkDueDateReminders();
    expect(await markers(taskId)).toHaveLength(1);
  });

  it("does not deliver or mark a candidate rescheduled after the scan", async () => {
    const { world, taskId } = await overdueTask();
    const [task] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId));
    if (!task) throw new Error("missing task");
    const identity = await resolveIdentity({
      userId: world.projectMember.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("missing identity");
    const nextDue = new Date(Date.now() + 7 * 24 * 60 * 60_000);
    let resume!: () => void;
    let scanned!: () => void;
    let foundCandidate = false;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const candidateRead = new Promise<void>((resolve) => {
      scanned = resolve;
    });
    const original = schedulerRepository.listTasksNeedingReminder;
    const spy = vi
      .spyOn(schedulerRepository, "listTasksNeedingReminder")
      .mockImplementation(async (...args) => {
        const tasks = await original(...args);
        if (args[2] === "overdue" && !args[4]) {
          foundCandidate = tasks.some((candidate) => candidate.id === taskId);
          scanned();
          await paused;
        }
        return tasks;
      });
    const scan = checkDueDateReminders();
    try {
      await candidateRead;
      await updateTask(
        identity,
        task.id,
        undefined,
        task.title,
        task.status,
        task.startDate?.toISOString(),
        nextDue.toISOString(),
        task.projectId,
        task.description ?? "",
        task.priority,
        task.position ?? 0,
        task.userId ?? undefined,
        world.projectMember.user.id,
      );
    } finally {
      resume();
      await scan;
      spy.mockRestore();
    }
    expect(foundCandidate).toBe(true);
    expect(await markers(taskId)).toHaveLength(0);
    expect(await notifications(taskId)).toHaveLength(0);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(nextUtcMidnight(nextDue).getTime() + 60_000));
      expect(await checkDueDateReminders()).toEqual({ degraded: false });
      expect(await markers(taskId)).toHaveLength(1);
      expect((await notifications(taskId))[0]?.type).toBe("task_overdue");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failure after the marker rolls the marker back and the retry delivers", async () => {
    const { taskId } = await overdueTask();
    // The notification insert fails after the marker insert, inside the same transaction.
    await db.execute(sql`
      CREATE FUNCTION p0_fail_notification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated crash after marker'; END $$`);
    await db.execute(sql`
      CREATE TRIGGER p0_fail_notification BEFORE INSERT ON notification
      FOR EACH ROW EXECUTE FUNCTION p0_fail_notification()`);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await checkDueDateReminders()).degraded).toBe(true);
      expect(await markers(taskId)).toHaveLength(0);
      expect(await notifications(taskId)).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER p0_fail_notification ON notification`);
      await db.execute(sql`DROP FUNCTION p0_fail_notification()`);
      errors.mockRestore();
    }

    expect(await checkDueDateReminders()).toEqual({ degraded: false });
    expect(await markers(taskId)).toHaveLength(1);
    expect(await notifications(taskId)).toHaveLength(1);
  });
});
