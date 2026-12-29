/**
 * #1294: the reminder-scan step that sends due-soon and overdue reminders for work items.
 * One reminder per item and type, only for live, assigned, non-final items, and never twice
 * under two concurrent scans.
 */
import { and, eq, ne, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { updateImportedWorkItemInTransaction } from "../../apps/api/src/imports/reconcile";
import type { ImportItem } from "../../apps/api/src/imports/schema";
import { createApp } from "../../apps/api/src/index";
import { listWorkItemsNeedingReminder } from "../../apps/api/src/scheduler/repository";
import {
  processWorkItemReminder,
  scanWorkItemReminders,
} from "../../apps/api/src/scheduler/work-item-reminders";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  requireRow,
} from "./helpers/fixtures";
import { workItemWorld } from "./helpers/p4-closeout";
import { makeState } from "./helpers/reach-world";

async function setup() {
  const { user, workspace } = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const world = await workItemWorld(workspace.id, project.id);
  // createWorkspaceMember already gives the staff user a person row.
  const person = requireRow(
    await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id)),
    "person",
  );
  const overdue = (daysAgo = 1) => {
    const now = new Date();
    return new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() - daysAgo,
      ),
    );
  };
  async function item(
    title: string,
    values: Partial<typeof schema.workItemTable.$inferInsert> = {},
  ) {
    const created = await world.makeItem(title);
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: person.id, dueDate: overdue(), ...values })
      .where(eq(schema.workItemTable.id, created.id));
    return created.id;
  }
  return { workspace, project, person, user, world, item, overdue };
}

// Sent reminders only: the `rearmed` marker is scheduler bookkeeping, not a reminder.
const markers = (workItemId: string) =>
  db
    .select()
    .from(schema.workItemReminderSentTable)
    .where(
      and(
        eq(schema.workItemReminderSentTable.workItemId, workItemId),
        ne(schema.workItemReminderSentTable.reminderType, "rearmed"),
      ),
    );
const notifications = (workItemId: string) =>
  db
    .select()
    .from(schema.notificationTable)
    .where(eq(schema.notificationTable.resourceId, workItemId));
type InboxRow = {
  kind: string | null;
  resourceType: string | null;
  resourceId: string | null;
  workItemKey?: string | null;
};
/** What the assignee sees through the native inbox read path. */
async function inboxFor(user: Parameters<typeof mockAuthenticatedSession>[0]) {
  mockAuthenticatedSession(user);
  const response = await createApp().app.request("/api/notification");
  expect(response.status).toBe(200);
  return (await response.json()) as InboxRow[];
}

describe("API integration: work item due-date reminders (#1294)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("sends one overdue reminder per item and never repeats it", async () => {
    const { item, user } = await setup();
    const id = await item("Overdue");
    const [row] = await db
      .select({ key: schema.workItemTable.key })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id));
    expect(await scanWorkItemReminders()).toEqual({ degraded: false });
    expect(await markers(id)).toHaveLength(1);
    expect(await notifications(id)).toHaveLength(1);
    const inbox = await inboxFor(user);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      kind: "work_item.overdue",
      resourceType: "work_item",
      resourceId: id,
      workItemKey: row?.key,
    });

    await scanWorkItemReminders();
    expect(await markers(id)).toHaveLength(1);
    expect(await inboxFor(user)).toHaveLength(1);
  });

  it("sends the due-soon reminder at the default lead time, once", async () => {
    const { item, user } = await setup();
    const id = await item("Due soon", {
      dueDate: new Date(Date.now() + 60 * 60_000),
    });
    await scanWorkItemReminders();
    await scanWorkItemReminders();
    const inbox = await inboxFor(user);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      kind: "work_item.due_soon",
      resourceType: "work_item",
      resourceId: id,
    });
  });

  it("sends nothing for archived, deleted, final, resolved or unassigned items", async () => {
    const { item, project, workspace, world } = await setup();
    const done = await makeState(workspace.id, project.id, "completed", false);
    const ids = [
      await item("Archived", { archivedAt: new Date() }),
      await item("Deleted", { deletedAt: new Date() }),
      await item("Final", { stateId: done.state.id }),
      await item("Resolved", { resolvedAt: new Date() }),
      await item("Unassigned", { assigneeId: null }),
    ];
    expect(world.state.id).not.toBe(done.state.id);
    await scanWorkItemReminders();
    for (const id of ids) {
      expect(await markers(id)).toHaveLength(0);
      expect(await notifications(id)).toHaveLength(0);
    }
  });

  it("creates one reminder under two concurrent scans", async () => {
    const { item } = await setup();
    const id = await item("Raced");
    await Promise.all([scanWorkItemReminders(), scanWorkItemReminders()]);
    expect(await markers(id)).toHaveLength(1);
    expect(await notifications(id)).toHaveLength(1);
  });

  it("re-arms only newly overdue items when the instance timezone changes", async () => {
    const { item } = await setup();
    const admin = requireRow(
      await db
        .insert(schema.userTable)
        .values({
          id: "timezone-switch-admin",
          email: "timezone-switch-admin@example.test",
          name: "Timezone Switch Admin",
          role: "admin",
        })
        .returning(),
      "timezone switch admin",
    );
    await ensureStaffPersonForUser(admin.id);
    const sent = await item("Previously sent", {
      dueDate: new Date("2026-12-01T00:00:00Z"),
    });
    const newlyOverdue = await item("Newly overdue", {
      dueDate: new Date("2026-12-01T00:00:00Z"),
    });
    const historical = await item("Already overdue", {
      dueDate: new Date("2026-11-25T00:00:00Z"),
    });
    await db
      .insert(schema.workItemReminderSentTable)
      .values({ workItemId: sent, reminderType: "overdue" });
    await db
      .update(schema.instanceSettingTable)
      .set({ timezone: "Etc/GMT+12" })
      .where(eq(schema.instanceSettingTable.id, "singleton"));

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T11:55:00Z"));
    try {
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
      const rearmed = await db
        .select({ workItemId: schema.workItemReminderSentTable.workItemId })
        .from(schema.workItemReminderSentTable)
        .where(eq(schema.workItemReminderSentTable.reminderType, "rearmed"));
      expect(rearmed.map((row) => row.workItemId)).toEqual([newlyOverdue]);
      await scanWorkItemReminders();
      expect(await markers(newlyOverdue)).toHaveLength(1);
      expect(await notifications(newlyOverdue)).toHaveLength(1);
      expect(await markers(sent)).toHaveLength(1);
      expect(await notifications(historical)).toHaveLength(0);
      expect(
        await db
          .select()
          .from(schema.workItemReminderSentTable)
          .where(
            and(
              eq(schema.workItemReminderSentTable.workItemId, sent),
              eq(schema.workItemReminderSentTable.reminderType, "rearmed"),
            ),
          ),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(schema.workItemReminderSentTable)
          .where(
            and(
              eq(schema.workItemReminderSentTable.workItemId, historical),
              eq(schema.workItemReminderSentTable.reminderType, "rearmed"),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("decides with the time zone in force when it sends, not when it scanned", async () => {
    const { item } = await setup();
    const now = new Date("2026-12-24T03:00:00Z");
    const id = await item("Zone changed in flight", {
      dueDate: new Date("2026-12-23T00:00:00Z"),
    });
    const [selected] = await listWorkItemsNeedingReminder(
      new Date(now.getTime() - 86_400_000),
      now,
      "overdue",
    );
    if (!selected) throw new Error("expected the item to be selected");
    await db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", timezone: "America/Los_Angeles" })
      .onConflictDoUpdate({
        target: schema.instanceSettingTable.id,
        set: { timezone: "America/Los_Angeles" },
      });
    await processWorkItemReminder(selected, "overdue", now);
    expect(await markers(id)).toHaveLength(0);
    expect(await notifications(id)).toHaveLength(0);
  });

  it("sends nothing for an item cancelled between selection and send", async () => {
    const { item, project, workspace } = await setup();
    const id = await item("Cancelled in flight");
    const [selected] = await listWorkItemsNeedingReminder(
      new Date(Date.now() - 86_400_000),
      new Date(),
      "overdue",
    );
    expect(selected?.id).toBe(id);
    const cancelled = await makeState(
      workspace.id,
      project.id,
      "cancelled",
      false,
    );
    await db
      .update(schema.workItemTable)
      .set({ stateId: cancelled.state.id })
      .where(eq(schema.workItemTable.id, id));
    if (selected)
      await processWorkItemReminder(selected, "overdue", new Date());
    expect(await markers(id)).toHaveLength(0);
    expect(await notifications(id)).toHaveLength(0);
  });

  it("sends nothing when the project is archived while the send waits for the project lock", async () => {
    const { item, project } = await setup();
    const id = await item("Archived in flight");
    const [selected] = await listWorkItemsNeedingReminder(
      new Date(Date.now() - 86_400_000),
      new Date(),
      "overdue",
    );
    expect(selected?.id).toBe(id);
    let sending: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      // Lock the project as `archive-project.ts` does so the send blocks, then archive it.
      await tx
        .select({ id: schema.projectTable.id })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, project.id))
        .for("update");
      const holder = requireRow(
        (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))
          .rows,
        "backend pid",
      ).pid;
      if (selected)
        sending = processWorkItemReminder(selected, "overdue", new Date());
      await expect
        .poll(
          async () => {
            const result = await db.execute<{ n: number }>(
              sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holder} = ANY(pg_blocking_pids(pid))`,
            );
            return result.rows[0]?.n ?? 0;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      await tx
        .update(schema.projectTable)
        .set({ archivedAt: new Date() })
        .where(eq(schema.projectTable.id, project.id));
    });
    await sending;
    expect(await markers(id)).toHaveLength(0);
    expect(await notifications(id)).toHaveLength(0);
  });

  it("re-arms the reminder when an import moves the due date", async () => {
    const { item, project, workspace, user, overdue } = await setup();
    const id = await item("Imported");
    await scanWorkItemReminders();
    expect(await markers(id)).toHaveLength(1);

    const [row] = await db
      .select({ title: schema.workItemTable.title })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id));
    await db.transaction((tx) =>
      updateImportedWorkItemInTransaction(tx, {
        workspaceId: workspace.id,
        projectId: project.id,
        targetId: id,
        actorId: user.id,
        actorType: "person",
        apiKeyId: null,
        item: {
          title: row?.title ?? "Imported",
          dueDate: overdue(2),
        } as ImportItem,
      }),
    );
    expect(await markers(id)).toHaveLength(0);
    await scanWorkItemReminders();
    expect(await markers(id)).toHaveLength(1);
  });
  it("reminds about an item overdue by more than a window once its due date is moved, and only that item", async () => {
    const { item, project, workspace, user } = await setup();
    const longAgo = () => new Date(Date.now() - 48 * 3_600_000);
    const moved = await item("Moved", { dueDate: longAgo() });
    const untouched = await item("Untouched", { dueDate: longAgo() });
    await scanWorkItemReminders();
    expect(await notifications(moved)).toHaveLength(0);
    expect(await notifications(untouched)).toHaveLength(0);

    const [row] = await db
      .select({ title: schema.workItemTable.title })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, moved));
    await db.transaction((tx) =>
      updateImportedWorkItemInTransaction(tx, {
        workspaceId: workspace.id,
        projectId: project.id,
        targetId: moved,
        actorId: user.id,
        actorType: "person",
        apiKeyId: null,
        item: {
          title: row?.title ?? "Moved",
          dueDate: new Date(Date.now() - 72 * 3_600_000),
        } as ImportItem,
      }),
    );
    await scanWorkItemReminders();
    expect(await markers(moved)).toHaveLength(1);
    expect(await notifications(moved)).toHaveLength(1);
    expect(await notifications(untouched)).toHaveLength(0);

    await scanWorkItemReminders();
    expect(await notifications(moved)).toHaveLength(1);
  });
});
