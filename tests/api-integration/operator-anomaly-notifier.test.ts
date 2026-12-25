import { eq, inArray, sql } from "drizzle-orm";
import { beforeEach, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { notificationDeliveryTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  clearOperatorAnomaly,
  notifyOperatorAnomaly,
} from "../../apps/api/src/instance/observability/operator-anomaly-notifier";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { setupWorld } from "./helpers/reach-world";

beforeEach(resetTestDatabase);

it("deduplicates openings, isolates instance alerts, and reopens after resolution without delivery rows", async () => {
  const world = await setupWorld();
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(
      inArray(schema.userTable.id, [
        world.admin.user.id,
        world.readerLead.user.id,
        world.outsiderMember.user.id,
      ]),
    );
  await db
    .update(schema.personTable)
    .set({ active: false })
    .where(eq(schema.personTable.userId, world.outsiderMember.user.id));
  const counts = async () => {
    const [outbox] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.outboxTable);
    const [delivery] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(notificationDeliveryTable);
    return [outbox?.count, delivery?.count];
  };
  const before = await counts();
  const event = {
    rule: "stale_import",
    event: "opened",
    count: 1,
    oldestAgeSeconds: 60,
  } as const;
  vi.resetModules();
  const replica = await import(
    "../../apps/api/src/instance/observability/operator-anomaly-notifier"
  );
  const replicaDatabase = await import("../../apps/api/src/database");
  await Promise.all([
    notifyOperatorAnomaly(event),
    replica.notifyOperatorAnomaly(event),
    notifyOperatorAnomaly({ ...event, event: "escalated" }),
  ]);
  await replica.notifyOperatorAnomaly(event);
  await vi.waitFor(async () => {
    const rows = await db
      .select()
      .from(schema.notificationTable)
      .where(eq(schema.notificationTable.type, "operator_anomaly"));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.userId).sort()).toEqual(
      [world.admin.user.id, world.readerLead.user.id].sort(),
    );
  });
  const { app } = createApp();
  mockAuthenticatedSession({ ...world.admin.user, role: "admin" });
  const adminResponse = await app.request("/api/notification/inbox?filter=all");
  expect(adminResponse.status).toBe(200);
  const adminBody = (await adminResponse.json()) as {
    data: Array<{ type: string }>;
  };
  expect(adminBody.data.some((row) => row.type === "operator_anomaly")).toBe(
    true,
  );
  for (const user of [world.projectMember.user, world.customerNoRole.user]) {
    mockAuthenticatedSession(user);
    const response = await app.request("/api/notification/inbox?filter=all");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ type: string }> };
    expect(body.data.some((row) => row.type === "operator_anomaly")).toBe(
      false,
    );
  }
  await clearOperatorAnomaly(event.rule);
  await notifyOperatorAnomaly(event);
  await vi.waitFor(async () =>
    expect(
      await db
        .select()
        .from(schema.notificationTable)
        .where(eq(schema.notificationTable.type, "operator_anomaly")),
    ).toHaveLength(4),
  );
  expect(await counts()).toEqual(before);
  await replicaDatabase.getDatabasePool().end();
});
