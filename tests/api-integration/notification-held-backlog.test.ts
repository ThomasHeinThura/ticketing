import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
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
  const queue = async (id: string, createdAt: Date) => {
    await db.insert(schema.outboxTable).values({
      eventId: id,
      kind: "work_item.assigned",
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

it("ends unsent mail when its inbox row is cleared", async () => {
  const { world, app, queue } = await arrange();
  await queue("cleared", new Date(Date.now() - HOUR));
  mockAuthenticatedSession(world.projectMember.user);
  const response = await app.request("/api/notification/clear-read", {
    method: "POST",
  });
  expect(response.status).toBe(200);
  expect(await db.select().from(schema.notificationTable)).toHaveLength(0);
  expect(await stateOf("cleared")).toBe("suppressed");
});
