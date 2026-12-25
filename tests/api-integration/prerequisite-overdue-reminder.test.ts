/**
 * The `reminder-scan` step for `prerequisite.overdue`: once per overdue blocking prerequisite,
 * re-armed by a new due date or a reopen, delivered to the outbox (webhooks) and to the inbox of
 * exactly the people `owner_side` names, and hidden again the moment they lose sight of it.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isPastDue } from "@taskdesk/domain";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import {
  prerequisiteReminderSentTable,
  webhookTable,
} from "../../apps/api/src/database/schema";
import { processNextParentEvent } from "../../apps/api/src/events/outbox-consumer";
import {
  customerPortalScope,
  invalidateFeatureFlagCache,
} from "../../apps/api/src/feature-flag/enforce";
import { createApp } from "../../apps/api/src/index";
import * as portalInboxRepository from "../../apps/api/src/notification/portal-inbox-repository";
import { encryptSecret } from "../../apps/api/src/notification-preferences/secrets";
import {
  runReminderScanSteps,
  scanOverduePrerequisites,
} from "../../apps/api/src/scheduler/reminder-scan";
import { processNextWebhookDelivery } from "../../apps/api/src/webhook/delivery";
import {
  grantCustomerOrganisationMembership,
  json,
  PORTAL_HOST,
} from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";
import { seedIntake, submissionRow, submitAs } from "./helpers/intake-http";

process.env.TASKDESK_ENCRYPTION_KEY ??= "e1".repeat(32);

const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) =>
  new Date(
    Math.floor(Date.now() / DAY) * DAY - days * DAY, // date-only, as the UI stores it
  );

type User = Parameters<typeof mockAuthenticatedSession>[0];

async function personOf(userId: string) {
  return requireRow(
    await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, userId)),
    "person",
  );
}

async function addCustomer(
  orgId: string,
  options: {
    projectId?: string;
    membership?: boolean;
    banned?: boolean;
    active?: boolean;
  } = {},
) {
  const id = `cust-${randomUUID()}`;
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id,
        name: id,
        email: `${id}@example.test`,
        banned: options.banned ?? false,
      })
      .returning(),
    "customer user",
  );
  const person = requireRow(
    await db
      .insert(schema.personTable)
      .values({
        userId: id,
        organisationId: orgId,
        side: "customer",
        active: options.active ?? true,
        isPlaceholder: false,
      })
      .returning(),
    "customer person",
  );
  if (options.membership ?? true)
    await grantCustomerOrganisationMembership(orgId, person.id);
  if (options.projectId)
    await db
      .insert(schema.customerProjectAccessTable)
      .values({ personId: person.id, projectId: options.projectId });
  return { user, person };
}

async function world() {
  const { user: managerUser, workspace } = await createWorkspaceMember({
    role: "member",
  });
  const { project } = await createProjectFixture({
    workspaceId: workspace.id,
  });
  await grantProjectRole(managerUser.id, project.id, ["project:read"]);
  // Edits go through the real PATCH route as a workspace owner, so the manager stays read-only.
  const { user: editor } = await createWorkspaceMember({ role: "owner" });
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: workspace.id,
    userId: editor.id,
    role: "owner",
    joinedAt: new Date(),
  });
  await grantProjectRole(editor.id, project.id, [
    "project:read",
    "project:update",
  ]);
  const manager = await personOf(managerUser.id);
  const orgId = `cust-org-${randomUUID()}`;
  await db.insert(schema.organisationTable).values({
    id: orgId,
    key: orgId,
    name: "Customer org",
    isInternal: false,
    portalAccess: true,
  });
  await db
    .update(schema.workspaceTable)
    .set({ organisationId: orgId })
    .where(eq(schema.workspaceTable.id, workspace.id));
  await db
    .update(schema.projectTable)
    .set({ organisationId: orgId, managerId: manager.id })
    .where(eq(schema.projectTable.id, project.id));
  const customer = await addCustomer(orgId, { projectId: project.id });

  async function prerequisite(
    values: Partial<typeof schema.prerequisiteTable.$inferInsert> = {},
  ) {
    return requireRow(
      await db
        .insert(schema.prerequisiteTable)
        .values({
          projectId: project.id,
          title: "Sign the contract",
          ownerSide: "both",
          dueDate: daysAgo(3),
          isBlocking: true,
          ...values,
        })
        .returning(),
      "prerequisite",
    ).id;
  }

  async function patch(prerequisiteId: string, body: Record<string, unknown>) {
    mockAuthenticatedSession(editor);
    const response = await createApp().app.request(
      `/api/project/${project.id}/prerequisites/${prerequisiteId}`,
      { method: "PATCH", headers: json, body: JSON.stringify(body) },
    );
    expect(response.status).toBe(200);
  }

  return {
    workspace,
    project,
    orgId,
    manager,
    managerUser,
    customer,
    prerequisite,
    patch,
  };
}

const events = () =>
  db
    .select()
    .from(schema.outboxTable)
    .where(eq(schema.outboxTable.kind, "prerequisite.overdue"));
const markers = (prerequisiteId: string) =>
  db
    .select()
    .from(prerequisiteReminderSentTable)
    .where(eq(prerequisiteReminderSentTable.prerequisiteId, prerequisiteId));
const recipients = async (prerequisiteId: string) =>
  (
    await db
      .select({ personId: schema.notificationTable.personId })
      .from(schema.notificationTable)
      .where(eq(schema.notificationTable.resourceId, prerequisiteId))
  )
    .map((row) => row.personId)
    .sort();

async function staffInbox(user: User) {
  mockAuthenticatedSession(user);
  const response = await createApp().app.request("/api/notification");
  expect(response.status).toBe(200);
  return (await response.json()) as Array<{
    id: string;
    resourceId: string;
    kind: string;
    eventData: { projectKey?: string } | null;
  }>;
}

async function portal(user: User, path: string, method = "GET") {
  mockAuthenticatedSession(user, { portal: "customer" });
  return createApp().app.request(
    `http://${PORTAL_HOST}/api/portal/notification${path}`,
    { method, headers: { host: PORTAL_HOST, ...json } },
  );
}

async function portalInbox(user: User, path = "/v2/inbox") {
  const response = await portal(user, path);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    unreadCount: number;
    hasMore: boolean;
    nextCursor: string | null;
    data: Array<{
      id: string;
      kind: string;
      targetKind: string;
      requestRef: string | null;
    }>;
  };
}

async function setPortalFlag(projectId: string, enabled: boolean) {
  await db
    .insert(schema.projectFeatureFlagTable)
    .values({ projectId, featureKey: "feature.customer_portal", enabled })
    .onConflictDoUpdate({
      target: [
        schema.projectFeatureFlagTable.projectId,
        schema.projectFeatureFlagTable.featureKey,
      ],
      set: { enabled },
    });
  invalidateFeatureFlagCache();
}

/** The prototype every pooled connection queries through, for spies. */
async function connectionPrototype() {
  const client = await getDatabasePool().connect();
  client.release();
  return Object.getPrototypeOf(client) as {
    query(...args: unknown[]): unknown;
  };
}

/** Statements sent while `read` runs, starting from a cold flag cache. */
async function statementsFor(read: () => Promise<unknown>) {
  const spy = vi.spyOn(await connectionPrototype(), "query");
  invalidateFeatureFlagCache();
  try {
    await read();
    // Session settings are cached on their own clock, whatever the page holds.
    return spy.mock.calls.filter(
      ([query]) => !JSON.stringify(query).includes("instance_setting"),
    ).length;
  } finally {
    spy.mockRestore();
  }
}

const migration = () =>
  readFileSync(
    new URL(
      "../../apps/api/drizzle/0269_prerequisite_overdue_reminder.sql",
      import.meta.url,
    ),
    "utf8",
  );

/** Puts the database back before 0269, seeds it, then applies the real migration file. */
async function upgrade<T>(seed: () => Promise<T>): Promise<T> {
  await db.execute(sql`DROP TABLE "prerequisite_reminder_sent"`);
  try {
    return await seed();
  } finally {
    await db.execute(sql.raw(migration()));
  }
}

const seededIds = async () =>
  (await db.select().from(prerequisiteReminderSentTable))
    .map((row) => row.prerequisiteId)
    .sort();

describe("API integration: prerequisite.overdue reminder", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies migration 0269 idempotently and drops the marker with its prerequisite", async () => {
    await db.execute(sql.raw(migration()));
    await db.execute(sql.raw(migration()));
    const columns = await db.execute<{
      column_name: string;
      column_default: string | null;
      is_nullable: string;
    }>(sql`SELECT column_name, column_default, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'prerequisite_reminder_sent'
      ORDER BY ordinal_position`);
    expect(columns.rows).toEqual([
      {
        column_name: "prerequisite_id",
        column_default: null,
        is_nullable: "NO",
      },
      {
        column_name: "sent_at",
        column_default: expect.stringContaining("'UTC'"),
        is_nullable: "NO",
      },
    ]);
    const w = await world();
    const id = await w.prerequisite();
    await scanOverduePrerequisites();
    expect(await markers(id)).toHaveLength(1);
    await db
      .delete(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, id));
    expect(await markers(id)).toHaveLength(0);
  });

  it("seeds the overdue backlog on upgrade, so only later overdues notify", async () => {
    const w = await world();
    const backlog = await upgrade(async () => ({
      rescheduled: await w.prerequisite(),
      reopened: await w.prerequisite(),
      untouched: await w.prerequisite({ ownerSide: "us" }),
      future: await w.prerequisite({ dueDate: daysAgo(-5) }),
    }));
    const seeded = [
      backlog.rescheduled,
      backlog.reopened,
      backlog.untouched,
    ].sort();
    expect(await seededIds()).toEqual(seeded);
    const before = await db.select().from(prerequisiteReminderSentTable);
    await db.execute(sql.raw(migration()));
    expect(await db.select().from(prerequisiteReminderSentTable)).toEqual(
      before,
    );

    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(0);
    expect(await db.select().from(schema.notificationTable)).toHaveLength(0);

    const created = await w.prerequisite();
    await w.patch(backlog.rescheduled, {
      dueDate: daysAgo(2).toISOString(),
    });
    await w.patch(backlog.reopened, { completed: true });
    await w.patch(backlog.reopened, { completed: false });
    await scanOverduePrerequisites(new Date(daysAgo(-7).getTime()));
    const emitted = (await events()).map(
      (event) =>
        (event.payload as { payload: { prerequisiteId: string } }).payload
          .prerequisiteId,
    );
    expect(emitted.sort()).toEqual(
      [created, backlog.rescheduled, backlog.reopened, backlog.future].sort(),
    );
    expect(await recipients(backlog.untouched)).toEqual([]);
  });

  it.each([
    null,
    "UTC",
    "Asia/Yangon",
    "asia/yangon",
    "Etc/GMT+12",
    "Pacific/Kiritimati",
    "Not/AZone",
  ])(
    "backfills exactly what isPastDue calls overdue in instance timezone %s",
    async (timezone) => {
      const w = await world();
      if (timezone)
        await db.update(schema.instanceSettingTable).set({ timezone });
      else await db.delete(schema.instanceSettingTable);
      const hour = 60 * 60_000;
      const dues = [
        ...[-3, -2, -1, 0, 1, 2].map((days) => daysAgo(days)),
        ...Array.from(
          { length: 25 },
          (_, i) => new Date(Date.now() + (i - 12) * 5 * hour),
        ),
      ];
      const ids = await upgrade(async () => {
        const created: string[] = [];
        for (const dueDate of dues)
          created.push(await w.prerequisite({ dueDate }));
        return created;
      });
      const now = new Date();
      const expected = ids.filter((_, i) =>
        isPastDue(dues[i] as Date, now, timezone ?? "UTC"),
      );
      expect(expected.length).toBeGreaterThan(0);
      expect(expected.length).toBeLessThan(ids.length);
      expect(await seededIds()).toEqual(expected.sort());
    },
  );

  it("does not backfill non-blocking, completed, undated or dormant-project rows", async () => {
    const w = await world();
    await upgrade(async () => {
      await w.prerequisite({ isBlocking: false });
      await w.prerequisite({ completedAt: new Date() });
      await w.prerequisite({ dueDate: null });
      for (const state of [
        { archivedAt: new Date() },
        { deletedAt: new Date() },
      ]) {
        const { project } = await createProjectFixture({
          workspaceId: w.workspace.id,
        });
        await w.prerequisite({ projectId: project.id });
        await db
          .update(schema.projectTable)
          .set(state)
          .where(eq(schema.projectTable.id, project.id));
      }
    });
    expect(await seededIds()).toEqual([]);
  });

  it("keeps the published v1 inbox free of the new kind, in data, count and paging", async () => {
    const seed = await seedIntake("prerequisite-inbox-versions");
    const user = seed.customer.user;
    const submission = await submissionRow(await submitAs(seed, seed.customer));
    const prerequisites: string[] = [];
    for (let i = 0; i < 3; i++)
      prerequisites.push(
        requireRow(
          await db
            .insert(schema.prerequisiteTable)
            .values({
              projectId: seed.t.project.id,
              title: "Sign the contract",
              ownerSide: "customer",
              dueDate: daysAgo(3),
              isBlocking: true,
            })
            .returning(),
          "prerequisite",
        ).id,
      );
    await scanOverduePrerequisites();
    // Newest first: prerequisite, reply, prerequisite, reply, prerequisite.
    const at = (minute: number) =>
      new Date(Date.UTC(2026, 11, 1, 10, minute, 0));
    const notices: string[] = [];
    for (const [i, id] of prerequisites.entries())
      notices.push(
        requireRow(
          await db
            .update(schema.notificationTable)
            .set({ createdAt: at(5 - 2 * i) })
            .where(eq(schema.notificationTable.resourceId, id))
            .returning(),
          "prerequisite notification",
        ).id,
      );
    const replies: string[] = [];
    for (const minute of [4, 2])
      replies.push(
        requireRow(
          await db
            .insert(schema.notificationTable)
            .values({
              userId: user.id,
              personId: seed.customer.person.id,
              type: "task_comment",
              kind: "submission.replied",
              title: "Reply",
              content: "Reply",
              resourceType: "submission",
              resourceId: submission.id,
              createdAt: at(minute),
            })
            .returning(),
          "reply notification",
        ).id,
      );

    const response = await portal(user, "/inbox?limit=1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Deprecation")).toBe("@1798243200");
    expect(response.headers.get("Sunset")).toBe(
      "Wed, 30 Jun 2027 00:00:00 GMT",
    );
    expect(response.headers.get("Link")).toBe(
      '</api/portal/notification/v2/inbox>; rel="successor-version"',
    );
    const first = await portalInbox(user, "/inbox?limit=1");
    expect(first).toMatchObject({ unreadCount: 2, hasMore: true });
    expect(first.data.map((row) => row.id)).toEqual([replies[0]]);
    const second = await portalInbox(
      user,
      `/inbox?limit=1&cursor=${first.nextCursor}`,
    );
    expect(second).toMatchObject({
      unreadCount: 2,
      hasMore: false,
      nextCursor: null,
    });
    expect(second.data.map((row) => row.id)).toEqual([replies[1]]);

    expect(
      (await portal(user, "/v2/inbox")).headers.get("Deprecation"),
    ).toBeNull();
    const all = await portalInbox(user);
    expect(all.unreadCount).toBe(5);
    expect(all.data.map((row) => row.id)).toEqual([
      notices[0],
      replies[0],
      notices[1],
      replies[1],
      notices[2],
    ]);
    expect(all.data[0]).toMatchObject({
      kind: "prerequisite.overdue",
      targetKind: "project",
      requestRef: seed.t.project.slug,
    });
    mockAuthenticatedSession(user, { portal: "customer" });
    expect(
      (await createApp().app.request("/api/portal/notification/v2/inbox"))
        .status,
    ).toBe(404);

    // The unversioned single-row mutations serve both kinds of row.
    for (const action of ["read", "unread"])
      expect(
        (await portal(user, `/${notices[0]}/${action}`, "PATCH")).status,
      ).toBe(200);

    // A v1 client never saw the reminders, so its mark-all leaves them unread.
    const legacy = await portal(user, "/read-all", "PATCH");
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ success: true });
    expect(legacy.headers.get("Deprecation")).toBe("@1798243200");
    expect(legacy.headers.get("Sunset")).toBe("Wed, 30 Jun 2027 00:00:00 GMT");
    expect(legacy.headers.get("Link")).toBe(
      '</api/portal/notification/v2/read-all>; rel="successor-version"',
    );
    expect((await portalInbox(user, "/inbox")).unreadCount).toBe(0);
    expect((await portalInbox(user, "/v2/inbox?filter=unread")).data).toEqual(
      notices.map((id) => expect.objectContaining({ id })),
    );

    const current = await portal(user, "/v2/read-all", "PATCH");
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ success: true });
    expect(current.headers.get("Deprecation")).toBeNull();
    expect((await portalInbox(user)).unreadCount).toBe(0);
    mockAuthenticatedSession(user, { portal: "customer" });
    expect(
      (
        await createApp().app.request("/api/portal/notification/v2/read-all", {
          method: "PATCH",
        })
      ).status,
    ).toBe(404);
  });

  it("emits once under concurrent scans and reaches the manager, the customer and webhooks", async () => {
    const w = await world();
    const id = await w.prerequisite();
    await db.insert(webhookTable).values({
      workspaceId: w.workspace.id,
      name: "Ops hook",
      url: "https://hooks.example.com/in",
      secret: encryptSecret("whsec_prerequisite_integration") as string,
      events: ["prerequisite.overdue"],
      createdBy: w.manager.id,
    });

    await Promise.all([
      scanOverduePrerequisites(),
      scanOverduePrerequisites(),
      scanOverduePrerequisites(),
    ]);
    expect((await runReminderScanSteps()).prerequisiteReminders).toEqual({
      degraded: false,
    });

    const [event, ...more] = await events();
    expect(more).toHaveLength(0);
    expect(event?.payload).toMatchObject({
      scope: {
        workspaceId: w.workspace.id,
        projectId: w.project.id,
        organisationId: w.orgId,
      },
      payload: { prerequisiteId: id, dueDate: daysAgo(3).toISOString() },
    });
    expect(await markers(id)).toHaveLength(1);
    expect(await recipients(id)).toEqual(
      [w.manager.id, w.customer.person.id].sort(),
    );

    const staff = await staffInbox(w.managerUser);
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({
      kind: "prerequisite.overdue",
      resourceId: id,
      eventData: {
        projectKey: w.project.slug,
        prerequisiteTitle: "Sign the contract",
      },
    });
    const customer = await portalInbox(w.customer.user);
    expect(customer.unreadCount).toBe(1);
    expect(customer.data).toEqual([
      expect.objectContaining({
        kind: "prerequisite.overdue",
        targetKind: "project",
        requestRef: w.project.slug,
      }),
    ]);
    expect(JSON.stringify(customer)).not.toContain("Sign the contract");

    while ((await processNextParentEvent()).kind !== "idle");
    const sent: string[] = [];
    const delivered = await processNextWebhookDelivery({
      send: (async (input: { rawBody: string }) => {
        sent.push(input.rawBody);
        return {
          statusCode: 200,
          durationMs: 1,
          responseBody: "ok",
          error: null,
          success: true,
        };
      }) as never,
      now: () => new Date(),
    });
    expect(delivered.kind).toBe("delivered");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("prerequisite.overdue");
    expect(sent[0]).toContain(id);
    expect(sent[0]).toContain(daysAgo(3).toISOString());
  });

  it("re-arms on a new due date and on reopen, and on nothing else", async () => {
    const w = await world();
    const id = await w.prerequisite();
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(1);

    await w.patch(id, { title: "Sign the new contract" });
    await w.patch(id, { dueDate: daysAgo(3).toISOString() });
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(1);

    await w.patch(id, { dueDate: daysAgo(2).toISOString() });
    expect(await markers(id)).toHaveLength(0);
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(2);

    await w.patch(id, { completed: true });
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(2);
    await w.patch(id, { completed: false });
    expect(await markers(id)).toHaveLength(0);
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(3);

    const later = daysAgo(-5);
    await w.patch(id, { dueDate: later.toISOString() });
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(3);
    await scanOverduePrerequisites(new Date(later.getTime() + 2 * DAY));
    expect(await events()).toHaveLength(4);
  });

  it("ignores non-blocking, completed, undated, future and archived or deleted projects", async () => {
    const w = await world();
    const ids = [
      await w.prerequisite({ isBlocking: false }),
      await w.prerequisite({ completedAt: new Date() }),
      await w.prerequisite({ dueDate: null }),
      await w.prerequisite({ dueDate: daysAgo(-2) }),
    ];
    for (const state of [
      { archivedAt: new Date() },
      { deletedAt: new Date() },
    ]) {
      const { project } = await createProjectFixture({
        workspaceId: w.workspace.id,
      });
      ids.push(await w.prerequisite({ projectId: project.id }));
      await db
        .update(schema.projectTable)
        .set(state)
        .where(eq(schema.projectTable.id, project.id));
    }
    await scanOverduePrerequisites();
    expect(await events()).toHaveLength(0);
    for (const id of ids) expect(await markers(id)).toHaveLength(0);
  });

  it.each([
    [null, "2026-12-02T00:00:00.000Z"],
    ["Asia/Yangon", "2026-12-01T17:30:00.000Z"],
    ["Etc/GMT+12", "2026-12-02T12:00:00.000Z"],
  ])(
    "becomes overdue at the end of the due date in instance timezone %s",
    async (timezone, threshold) => {
      const w = await world();
      if (timezone)
        await db.update(schema.instanceSettingTable).set({ timezone });
      else await db.delete(schema.instanceSettingTable);
      const id = await w.prerequisite({
        dueDate: new Date("2026-12-01T00:00:00.000Z"),
      });
      await scanOverduePrerequisites(new Date(Date.parse(threshold) - 1000));
      expect(await markers(id)).toHaveLength(0);
      await scanOverduePrerequisites(new Date(threshold));
      expect(await markers(id)).toHaveLength(1);
    },
  );

  it("tells only the current project manager on the staff side, with no fallback", async () => {
    const w = await world();
    const other = await createWorkspaceMember({ role: "member" });
    await grantProjectRole(other.user.id, w.project.id, ["project:read"]);

    const managed = await w.prerequisite({ ownerSide: "us" });
    await scanOverduePrerequisites();
    expect(await recipients(managed)).toEqual([w.manager.id]);

    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, w.manager.id),
          eq(schema.membershipTable.scope, "project"),
        ),
      );
    const revoked = await w.prerequisite({ ownerSide: "us" });
    await scanOverduePrerequisites();
    expect(await recipients(revoked)).toEqual([]);

    await db
      .update(schema.projectTable)
      .set({ managerId: null })
      .where(eq(schema.projectTable.id, w.project.id));
    const unmanaged = await w.prerequisite({ ownerSide: "us" });
    await scanOverduePrerequisites();
    expect(await recipients(unmanaged)).toEqual([]);
    // The domain event still goes out once, for webhooks.
    expect(await events()).toHaveLength(3);
  });

  it("tells only admitted customers with access to the project", async () => {
    const w = await world();
    const projectId = w.project.id;
    const second = await addCustomer(w.orgId, { projectId });
    await addCustomer(w.orgId);
    await addCustomer(w.orgId, { projectId, membership: false });
    await addCustomer(w.orgId, { projectId, banned: true });
    await addCustomer(w.orgId, { projectId, active: false });

    const id = await w.prerequisite({ ownerSide: "customer" });
    await scanOverduePrerequisites();
    expect(await recipients(id)).toEqual(
      [w.customer.person.id, second.person.id].sort(),
    );
  });

  it.each(["portal flag off", "portal access off", "organisation inactive"])(
    "tells no customer when the %s",
    async (reason) => {
      const w = await world();
      if (reason === "portal flag off")
        await setPortalFlag(w.project.id, false);
      else
        await db
          .update(schema.organisationTable)
          .set(
            reason === "portal access off"
              ? { portalAccess: false }
              : { active: false },
          )
          .where(eq(schema.organisationTable.id, w.orgId));
      const id = await w.prerequisite({ ownerSide: "customer" });
      await scanOverduePrerequisites();
      expect(await markers(id)).toHaveLength(1);
      expect(await recipients(id)).toEqual([]);
    },
  );

  it("never shows a customer a staff-owned prerequisite, even from a stored row", async () => {
    const w = await world();
    const id = await w.prerequisite({ ownerSide: "us" });
    await scanOverduePrerequisites();
    expect(await recipients(id)).toEqual([w.manager.id]);

    const [event] = await events();
    const forged = requireRow(
      await db
        .insert(schema.notificationTable)
        .values({
          userId: w.customer.user.id,
          personId: w.customer.person.id,
          type: "prerequisite.overdue",
          kind: "prerequisite.overdue",
          eventId: event?.eventId,
          title: "Prerequisite overdue",
          content: "Sign the contract is overdue.",
          resourceType: "prerequisite",
          resourceId: id,
        })
        .returning(),
      "forged notification",
    );
    expect(await portalInbox(w.customer.user)).toMatchObject({
      unreadCount: 0,
      data: [],
    });
    expect(
      (await portal(w.customer.user, `/${forged.id}/read`, "PATCH")).status,
    ).toBe(404);
  });

  it("hides the notification as soon as a reader loses sight of it", async () => {
    const w = await world();
    const id = await w.prerequisite();
    await scanOverduePrerequisites();
    const [row] = (await portalInbox(w.customer.user)).data;
    const customerSees = async () => {
      const page = await portalInbox(w.customer.user);
      expect(page.unreadCount).toBe(page.data.length);
      return page.data.length;
    };
    const staffSees = async () => (await staffInbox(w.managerUser)).length;
    const hidden = async () => {
      expect(await customerSees()).toBe(0);
      expect(
        (await portal(w.customer.user, `/${row?.id}/read`, "PATCH")).status,
      ).toBe(404);
    };
    expect(await customerSees()).toBe(1);

    await w.patch(id, { ownerSide: "us" });
    await hidden();
    expect(await staffSees()).toBe(1);
    await w.patch(id, { ownerSide: "customer" });
    expect(await customerSees()).toBe(1);
    const [managerRow] = await staffInbox(w.managerUser);
    const staffMutation = async (action: "read" | "unread") => {
      mockAuthenticatedSession(w.managerUser);
      return (
        await createApp().app.request(
          `/api/notification/${managerRow?.id}/${action}`,
          { method: "PATCH" },
        )
      ).status;
    };
    const staffUnread = async () => {
      mockAuthenticatedSession(w.managerUser);
      const response = await createApp().app.request("/api/notification/inbox");
      expect(response.status).toBe(200);
      return ((await response.json()) as { unreadCount: number }).unreadCount;
    };
    expect(await staffUnread()).toBe(1);
    await w.patch(id, { isBlocking: false });
    await hidden();
    expect(await staffSees()).toBe(0);
    expect(await staffUnread()).toBe(0);
    expect(await staffMutation("read")).toBe(404);
    expect(await staffMutation("unread")).toBe(404);
    await w.patch(id, { isBlocking: true });
    expect(await customerSees()).toBe(1);
    expect(await staffUnread()).toBe(1);
    expect(await staffMutation("read")).toBe(200);
    expect(await staffMutation("unread")).toBe(200);
    await setPortalFlag(w.project.id, false);
    await hidden();
    await setPortalFlag(w.project.id, true);
    expect(await customerSees()).toBe(1);
    await db
      .delete(schema.customerProjectAccessTable)
      .where(
        eq(schema.customerProjectAccessTable.personId, w.customer.person.id),
      );
    await hidden();
    await db
      .insert(schema.customerProjectAccessTable)
      .values({ personId: w.customer.person.id, projectId: w.project.id });
    expect(await customerSees()).toBe(1);

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, w.project.id));
    await hidden();
    expect(await staffSees()).toBe(0);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: null })
      .where(eq(schema.projectTable.id, w.project.id));
    expect(await staffSees()).toBe(1);

    const [staffRow] = await staffInbox(w.managerUser);
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, w.manager.id),
          eq(schema.membershipTable.scope, "project"),
        ),
      );
    expect(await staffSees()).toBe(0);
    mockAuthenticatedSession(w.managerUser);
    expect(
      (
        await createApp().app.request(
          `/api/notification/${staffRow?.id}/read`,
          { method: "PATCH" },
        )
      ).status,
    ).toBe(404);
  });

  it("reads a page of one project with the same statements for 1 row as for 21", async () => {
    const w = await world();
    const staffPage = async () => {
      mockAuthenticatedSession(w.managerUser);
      const response = await createApp().app.request("/api/notification/inbox");
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: unknown[] }).data.length;
    };
    const measure = async (rows: number) => ({
      customer: await statementsFor(async () =>
        expect((await portalInbox(w.customer.user)).data).toHaveLength(rows),
      ),
      staff: await statementsFor(async () =>
        expect(await staffPage()).toBe(rows),
      ),
    });

    await w.prerequisite();
    await scanOverduePrerequisites();
    const one = await measure(1);
    for (let i = 0; i < 20; i++) await w.prerequisite();
    await scanOverduePrerequisites();
    expect(await measure(21)).toEqual(one);
  });

  it("admits a portal page on the read's own connection", async () => {
    const seed = await seedIntake("prerequisite-inbox-pool");
    const { user, person } = seed.customer;
    const submission = await submissionRow(await submitAs(seed, seed.customer));
    // A request staff raised for the customer, so the direct-case lookup runs too.
    const item = seed.t.workItem;
    await db
      .update(schema.workItemTable)
      .set({ requesterId: person.id })
      .where(eq(schema.workItemTable.id, item.id));
    await db.insert(schema.notificationTable).values(
      [
        ["submission.replied", "submission", submission.id],
        ["work_item.transitioned", "work_item", item.id],
      ].map(([kind, resourceType, resourceId]) => ({
        userId: user.id,
        personId: person.id,
        type: "info",
        kind: kind as string,
        title: "Update",
        content: "Update",
        resourceType: resourceType as string,
        resourceId: resourceId as string,
      })),
    );
    await db.insert(schema.prerequisiteTable).values({
      projectId: seed.t.project.id,
      title: "Sign the contract",
      ownerSide: "customer",
      dueDate: daysAgo(3),
      isBlocking: true,
    });
    await scanOverduePrerequisites();

    // Every connection but one is busy: a second one for the same read would time out.
    const pool = getDatabasePool();
    const held = await Promise.all(
      Array.from({ length: (pool.options.max ?? 10) - 1 }, () =>
        pool.connect(),
      ),
    );
    try {
      invalidateFeatureFlagCache();
      const page = await portalInbox(user);
      expect(page.data.map((row) => row.targetKind).sort()).toEqual([
        "project",
        "request",
        "submission",
      ]);
      expect(page.unreadCount).toBe(3);
    } finally {
      for (const client of held) client.release();
    }
  });

  it("uses the captured portal flag for direct requests in both inbox passes", async () => {
    const seed = await seedIntake("portal-inbox-flag-snapshot");
    const { user, person } = seed.customer;
    const item = seed.t.workItem;
    await db
      .update(schema.workItemTable)
      .set({ requesterId: person.id })
      .where(eq(schema.workItemTable.id, item.id));
    const notification = requireRow(
      await db
        .insert(schema.notificationTable)
        .values({
          userId: user.id,
          personId: person.id,
          type: "info",
          kind: "work_item.transitioned",
          title: "Update",
          content: "Update",
          resourceType: "work_item",
          resourceId: item.id,
        })
        .returning(),
      "direct request notification",
    );
    await setPortalFlag(seed.t.project.id, true);
    const original = portalInboxRepository.admitPortalNotifications;
    let calls = 0;
    vi.spyOn(
      portalInboxRepository,
      "admitPortalNotifications",
    ).mockImplementation(async (...args) => {
      if (++calls === 2) {
        await setPortalFlag(seed.t.project.id, false);
        expect(
          (await customerPortalScope())?.projects.get(seed.t.project.id),
        ).toBe(false);
      }
      const admitted = await original(...args);
      if (calls === 1) expect(admitted.has(notification.id)).toBe(true);
      return admitted;
    });

    const page = await portalInbox(user);
    expect(calls).toBe(2);
    expect(page.unreadCount).toBe(1);
    expect(page.data).toEqual([
      expect.objectContaining({
        id: notification.id,
        targetKind: "request",
        requestRef: item.key,
      }),
    ]);
  });

  it("retains only page targets across a multi-batch unread backlog", async () => {
    const seed = await seedIntake("portal-inbox-bounded-targets");
    const { user, person } = seed.customer;
    const submission = await submissionRow(await submitAs(seed, seed.customer));
    const notifications = await db
      .insert(schema.notificationTable)
      .values(
        Array.from({ length: 230 }, (_, index) => ({
          userId: user.id,
          personId: person.id,
          type: "info",
          kind: index < 99 ? "test.not_listable" : "submission.replied",
          title: "Update",
          content: "Update",
          resourceType: "submission",
          resourceId: submission.id,
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 230 - index)),
        })),
      )
      .returning({ id: schema.notificationTable.id });
    const ids = new Set(notifications.map(({ id }) => id));
    const originalResolve =
      portalInboxRepository.resolvePortalNotificationTargets;
    const originalSet = Map.prototype.set;
    const seenTargets = new WeakSet<object>();
    const retained: Array<{ size: number; call: number }> = [];
    let calls = 0;
    vi.spyOn(
      portalInboxRepository,
      "resolvePortalNotificationTargets",
    ).mockImplementation(async (...args) => {
      calls++;
      const found = await originalResolve(...args);
      for (const target of found.values()) seenTargets.add(target);
      return found;
    });
    Map.prototype.set = function (key, value) {
      const result = Reflect.apply(originalSet, this, [
        key,
        value,
      ]) as typeof this;
      if (
        typeof key === "string" &&
        ids.has(key) &&
        typeof value === "object" &&
        value !== null &&
        seenTargets.has(value)
      )
        retained.push({ size: this.size, call: calls });
      return result;
    };
    try {
      for (const limit of [1, 2]) {
        calls = 0;
        retained.length = 0;
        const page = await portalInbox(user, `/inbox?limit=${limit}`);
        expect(page.unreadCount).toBe(131);
        expect(page.hasMore).toBe(true);
        expect(page.data.map((row) => row.id)).toEqual(
          notifications.slice(99, 99 + limit).map(({ id }) => id),
        );
        expect(page.data.every((row) => row.targetKind === "submission")).toBe(
          true,
        );
        expect(calls).toBe(5);
        expect(retained).toHaveLength(limit);
        expect(
          retained.every(({ size, call }) => size <= limit && call > 3),
        ).toBe(true);
      }
    } finally {
      Map.prototype.set = originalSet;
    }
  });

  it("serializes the target it admitted, even if the row is deleted during the read", async () => {
    const w = await world();
    const id = await w.prerequisite();
    await scanOverduePrerequisites();

    const prototype = await connectionPrototype();
    const original = prototype.query;
    const readers = new Set<unknown>();
    let deleted = false;
    vi.spyOn(prototype, "query").mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const text =
        typeof args[0] === "string"
          ? args[0]
          : (args[0] as { text?: string }).text;
      const run = () => Reflect.apply(original, this, args);
      if (text === "SET LOCAL jit = off") readers.add(this);
      if (text === "commit" && readers.has(this) && !deleted) {
        deleted = true;
        // Admission has run; delete the row before the response is built.
        return db
          .delete(schema.prerequisiteTable)
          .where(eq(schema.prerequisiteTable.id, id))
          .then(run);
      }
      return run();
    });

    const page = await portalInbox(w.customer.user);
    expect(deleted).toBe(true);
    expect(page.unreadCount).toBe(1);
    expect(page.data).toEqual([
      expect.objectContaining({
        targetKind: "project",
        requestRef: w.project.slug,
      }),
    ]);
  });
});
