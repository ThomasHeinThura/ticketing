import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import {
  dismissHeldEmailBacklog,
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
    cutoff: cutoff.toISOString(),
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
