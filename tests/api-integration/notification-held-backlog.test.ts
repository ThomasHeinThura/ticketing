import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import {
  dismissHeldEmailBacklog,
  readBacklogManifest,
  reviewHeldEmailBacklog,
} from "../../apps/api/scripts/held-email-backlog";
import db, { schema } from "../../apps/api/src/database";
import { claimNextNotificationDelivery } from "../../apps/api/src/database/repositories/notification-delivery.repository";
import { notificationDeliveryTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { createOperatorAnomalyStore } from "../../apps/api/src/instance/observability/operator-monitor.repository";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createItem, setupWorld, TITLE } from "./helpers/reach-world";

beforeEach(resetTestDatabase);

const HOUR = 3_600_000;

async function arrange() {
  const world = await setupWorld();
  const { app } = createApp();
  const item = await createItem(app, world, TITLE);
  await db.delete(notificationDeliveryTable);
  const queue = async (
    id: string,
    createdAt: Date,
    kind = "work_item.assigned",
  ) => {
    await db.insert(schema.outboxTable).values({
      eventId: id,
      kind,
      workspaceId: world.workspaceId,
      payload: {},
      state: "delivered",
    });
    await db.insert(schema.notificationTable).values({
      userId: world.projectMember.user.id,
      personId: world.projectMember.personId,
      eventId: id,
      kind: "work_item.assigned",
      type: "work_item_assigned",
      title: "Assigned",
      resourceType: "work_item",
      resourceId: item.id,
      isRead: true,
      createdAt,
    });
    await db.insert(notificationDeliveryTable).values({
      id,
      eventId: id,
      recipientPersonId: world.projectMember.personId,
      channel: "notify.email",
      workspaceId: world.workspaceId,
      dedupeKey: id,
      createdAt,
      nextAttemptAt: createdAt,
    });
  };
  return { world, app, queue };
}

async function stateOf(id: string) {
  const [row] = await db
    .select({ state: notificationDeliveryTable.state })
    .from(notificationDeliveryTable)
    .where(eq(notificationDeliveryTable.id, id));
  return row?.state;
}

it("neither claims nor reports mail held by the upgrade cutoff", async () => {
  const { queue } = await arrange();
  const now = Date.now();
  await queue("held", new Date(now - 3 * HOUR));
  await queue("fresh", new Date(now - HOUR));
  const cutoff = { immediateEmailParityCutoffAt: new Date(now - 2 * HOUR) };
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", ...cutoff })
    .onConflictDoUpdate({
      target: schema.instanceSettingTable.id,
      set: cutoff,
    });

  const claimed = await db.transaction((tx) =>
    claimNextNotificationDelivery(tx),
  );
  expect(claimed?.id).toBe("fresh");
  const signals =
    await createOperatorAnomalyStore().readImmediateDeliverySignals(
      new Date(now),
    );
  expect(signals.pendingCount).toBe(1);
  expect(await stateOf("held")).toBe("pending");
});

it("reviews and dismisses only an approved pre-cutoff parity manifest", async () => {
  const { world, queue } = await arrange();
  const now = Date.now();
  const cutoff = new Date(now - 2 * HOUR);
  await queue("held-parity", new Date(now - 3 * HOUR), "sla.breached");
  await queue("fresh-parity", new Date(now - HOUR), "sla.breached");
  await queue("other-kind", new Date(now - 3 * HOUR), "work_item.commented");
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", immediateEmailParityCutoffAt: cutoff })
    .onConflictDoUpdate({
      target: schema.instanceSettingTable.id,
      set: { immediateEmailParityCutoffAt: cutoff },
    });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, world.admin.user.id));
  const review = await reviewHeldEmailBacklog();
  expect(review).toMatchObject({
    cutoff: cutoff.toISOString().replace("Z", "000Z"),
    total: 1,
    breakdown: { "sla.breached": 1 },
    deliveryIds: ["held-parity"],
  });
  expect(await stateOf("held-parity")).toBe("pending");
  const manifest = {
    cutoff: review.cutoff,
    deliveryIds: [...review.deliveryIds, "fresh-parity", "other-kind"],
  };
  await expect(
    dismissHeldEmailBacklog(
      manifest,
      world.projectMember.user.email,
      "reviewed",
    ),
  ).rejects.toThrow();
  await expect(
    dismissHeldEmailBacklog(
      { ...manifest, cutoff: new Date(now).toISOString() },
      world.admin.user.email,
      "reviewed",
    ),
  ).rejects.toThrow();
  const result = await dismissHeldEmailBacklog(
    manifest,
    world.admin.user.email,
    "reviewed",
  );
  expect(result).toMatchObject({ suppressed: 1, auditId: expect.any(String) });
  expect(await stateOf("held-parity")).toBe("suppressed");
  expect(await stateOf("fresh-parity")).toBe("pending");
  expect(await stateOf("other-kind")).toBe("pending");
  expect(
    (
      await dismissHeldEmailBacklog(
        manifest,
        world.admin.user.email,
        "reviewed",
      )
    ).suppressed,
  ).toBe(0);
  const [audit] = await db
    .select({ action: schema.auditLogTable.action })
    .from(schema.auditLogTable)
    .where(eq(schema.auditLogTable.id, result.auditId as string));
  expect(audit?.action).toBe("bulk.performed");
});

async function setCutoff(cutoff: Date | ReturnType<typeof sql>) {
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", immediateEmailParityCutoffAt: cutoff as Date })
    .onConflictDoUpdate({
      target: schema.instanceSettingTable.id,
      set: { immediateEmailParityCutoffAt: cutoff as Date },
    });
}

async function arrangeHeld() {
  const arranged = await arrange();
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, arranged.world.admin.user.id));
  return arranged;
}

it("refuses a suspended instance administrator as the dismissal actor", async () => {
  const { world, queue } = await arrangeHeld();
  await queue("held", new Date(Date.now() - 3 * HOUR), "sla.breached");
  await setCutoff(new Date(Date.now() - 2 * HOUR));
  const manifest = await reviewHeldEmailBacklog();
  const suspend = (banned: boolean) =>
    db
      .update(schema.userTable)
      .set({ banned })
      .where(eq(schema.userTable.id, world.admin.user.id));
  const dismiss = () =>
    dismissHeldEmailBacklog(manifest, world.admin.user.email, "reviewed");
  await suspend(true);
  await expect(dismiss()).rejects.toThrow(/unsuspended/u);
  expect(await stateOf("held")).toBe("pending");
  await suspend(false);
  expect(await dismiss()).toMatchObject({ suppressed: 1 });
});

it("keeps the cutoff's microseconds from review to dismissal", async () => {
  const { world, queue } = await arrangeHeld();
  await queue("held", new Date("2026-01-01T00:00:00Z"), "sla.breached");
  await db.execute(sql`UPDATE notification_delivery
    SET created_at = '2026-01-01 00:00:00.123500' WHERE id = 'held'`);
  await setCutoff(sql`'2026-01-01 00:00:00.123900+00'::timestamptz`);
  const review = await reviewHeldEmailBacklog();
  expect(review).toMatchObject({
    cutoff: "2026-01-01T00:00:00.123900Z",
    deliveryIds: ["held"],
  });
  expect(
    await dismissHeldEmailBacklog(review, world.admin.user.email, "reviewed"),
  ).toMatchObject({ suppressed: 1 });
});

it("reviews an unset cutoff as empty and refuses to dismiss against it", async () => {
  const { world } = await arrangeHeld();
  const review = await reviewHeldEmailBacklog();
  expect(review).toEqual({
    cutoff: null,
    total: 0,
    breakdown: {},
    deliveryIds: [],
  });
  await expect(
    dismissHeldEmailBacklog(review, world.admin.user.email, "reviewed"),
  ).rejects.toThrow(/No historical backlog cutoff is set/u);
});

it("keeps every delivery ID and the reason in the audit rows of a large dismissal", async () => {
  const { world } = await arrangeHeld();
  // As long as a generated delivery ID.
  const ids = Array.from(
    { length: 3_000 },
    (_, index) => `held-${String(index).padStart(19, "0")}`,
  );
  const createdAt = new Date(Date.now() - 3 * HOUR);
  for (let offset = 0; offset < ids.length; offset += 1_000) {
    const batch = ids.slice(offset, offset + 1_000);
    await db.insert(schema.outboxTable).values(
      batch.map((id) => ({
        eventId: id,
        kind: "sla.breached",
        workspaceId: world.workspaceId,
        payload: {},
        state: "delivered" as const,
      })),
    );
    await db.insert(notificationDeliveryTable).values(
      batch.map((id) => ({
        id,
        eventId: id,
        recipientPersonId: world.projectMember.personId,
        channel: "notify.email",
        workspaceId: world.workspaceId,
        dedupeKey: id,
        createdAt,
        nextAttemptAt: createdAt,
      })),
    );
  }
  await setCutoff(new Date(Date.now() - 2 * HOUR));
  const review = await reviewHeldEmailBacklog();
  const reason = "reviewed large backlog";
  const result = await dismissHeldEmailBacklog(
    review,
    world.admin.user.email,
    reason,
  );
  expect(result.suppressed).toBe(3_000);
  const records = await db
    .select({
      id: schema.auditLogTable.id,
      before: schema.auditLogTable.before,
      after: schema.auditLogTable.after,
    })
    .from(schema.auditLogTable)
    .where(eq(schema.auditLogTable.entityType, "notification_delivery"))
    .orderBy(asc(schema.auditLogTable.seq));
  expect(records.map((record) => record.id)).toEqual(result.auditIds);
  expect(records.length).toBeGreaterThan(1);
  const requested: string[] = [];
  const suppressed: string[] = [];
  for (const record of records) {
    const before = record.before as { manifestDeliveryIds: string[] };
    const after = record.after as { suppressedDeliveryIds: string[] };
    for (const payload of [before, after]) {
      expect(payload).not.toHaveProperty("__truncated");
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(65_536);
    }
    expect(after).toMatchObject({
      cutoff: review.cutoff,
      reason,
      suppressedTotal: 3_000,
      batches: records.length,
    });
    requested.push(...before.manifestDeliveryIds);
    suppressed.push(...after.suppressedDeliveryIds);
  }
  expect([requested.sort(), suppressed.sort()]).toEqual([
    [...ids].sort(),
    [...ids].sort(),
  ]);
});

it("reads a manifest only when nobody else could have replaced it", async () => {
  // The runbook's location: a private directory under /tmp, which macOS links to /private/tmp.
  const directory = await mkdtemp("/tmp/held-email-");
  const directoryLink = `${directory}-link`;
  const loose = `${directory}.json`;
  try {
    const file = path.join(directory, "manifest.json");
    const manifest = { cutoff: null, deliveryIds: [] };
    await writeFile(file, JSON.stringify(manifest), { mode: 0o600 });
    expect(await readBacklogManifest(file)).toEqual(manifest);
    expect(await readBacklogManifest(await realpath(file))).toEqual(manifest);
    const link = path.join(directory, "link.json");
    await symlink(file, link);
    const refused = (target: string) =>
      expect(readBacklogManifest(target)).rejects.toThrow(/Refusing/u);
    await refused(link);
    await refused(directory);
    await symlink(directory, directoryLink);
    await refused(path.join(directoryLink, "manifest.json"));
    const inner = path.join(directory, "inner");
    await mkdir(inner, { mode: 0o700 });
    await writeFile(path.join(inner, "manifest.json"), "{}", { mode: 0o600 });
    await refused(path.join(directoryLink, "inner", "manifest.json"));
    await writeFile(loose, JSON.stringify(manifest), { mode: 0o600 });
    await refused(loose);
    await chmod(directory, 0o720);
    await refused(file);
    await chmod(directory, 0o700);
    await chmod(file, 0o620);
    await refused(file);
    await chmod(file, 0o600);
    await chmod(directory, 0o1777);
    await refused(file);
  } finally {
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
    await rm(directoryLink, { force: true });
    await rm(loose, { force: true });
  }
});

it("clears the inbox without losing mail that is held or still waiting", async () => {
  const { world, app, queue } = await arrange();
  const now = Date.now();
  await queue("held", new Date(now - 3 * HOUR));
  await queue("waiting", new Date(now - HOUR));
  await queue("sent", new Date(now - HOUR));
  await db
    .update(notificationDeliveryTable)
    .set({ state: "delivered" })
    .where(eq(notificationDeliveryTable.id, "sent"));
  const cutoff = { immediateEmailParityCutoffAt: new Date(now - 2 * HOUR) };
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", ...cutoff })
    .onConflictDoUpdate({
      target: schema.instanceSettingTable.id,
      set: cutoff,
    });
  mockAuthenticatedSession(world.projectMember.user);
  const inbox = async () => {
    const response = await app.request("/api/notification/inbox?filter=all");
    expect(response.status).toBe(200);
    return (await response.json()) as { data: unknown[]; unreadCount: number };
  };
  expect((await inbox()).data).toHaveLength(3);
  const response = await app.request("/api/notification/clear-read", {
    method: "POST",
  });
  expect(response.status).toBe(200);

  expect(await inbox()).toMatchObject({ data: [], unreadCount: 0 });
  const kept = await db
    .select({ eventId: schema.notificationTable.eventId })
    .from(schema.notificationTable);
  expect(kept.map((row) => row.eventId).sort()).toEqual(["held", "waiting"]);
  expect(await stateOf("held")).toBe("pending");
  const claimed = await db.transaction((tx) =>
    claimNextNotificationDelivery(tx),
  );
  expect(claimed?.id).toBe("waiting");
});

it("reports a fresh unresolved destination without calling it aged", async () => {
  const { queue } = await arrange();
  await queue("fresh", new Date(Date.now() - 5 * 60_000));
  await db
    .update(notificationDeliveryTable)
    .set({ lastError: "destination_unresolved" });
  expect(
    await createOperatorAnomalyStore().readImmediateDeliverySignals(new Date()),
  ).toMatchObject({ pendingCount: 0, destinationUnresolvedCount: 1 });
});
