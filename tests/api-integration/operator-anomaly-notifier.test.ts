import { eq, inArray, sql } from "drizzle-orm";
import { beforeEach, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { notificationDeliveryTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  clearOperatorAnomaly,
  notifyOperatorAnomaly,
  renewOperatorAnomaly,
} from "../../apps/api/src/instance/observability/operator-anomaly-notifier";
import { renewOperatorIncident } from "../../apps/api/src/instance/observability/operator-anomaly-notifier.repository";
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

async function arrangeAdmin() {
  const world = await setupWorld();
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, world.admin.user.id));
}

async function withReplica(
  run: (
    replica: typeof import("../../apps/api/src/instance/observability/operator-anomaly-notifier"),
  ) => Promise<void>,
) {
  vi.resetModules();
  const replica = await import(
    "../../apps/api/src/instance/observability/operator-anomaly-notifier"
  );
  const replicaDatabase = await import("../../apps/api/src/database");
  try {
    await run(replica);
  } finally {
    await replicaDatabase.getDatabasePool().end();
  }
}

const alerts = async () =>
  (
    await db
      .select({ eventId: schema.notificationTable.eventId })
      .from(schema.notificationTable)
      .where(eq(schema.notificationTable.type, "operator_anomaly"))
  ).map((row) => row.eventId);

const incidentOwner = async (rule: string) =>
  (
    await db
      .select({ owner: schema.jobLeaseTable.owner })
      .from(schema.jobLeaseTable)
      .where(eq(schema.jobLeaseTable.name, `operator-anomaly-incident:${rule}`))
  )[0]?.owner;

const open = (rule: "stale_import" | "exception_fingerprint" | "monitor_gc") =>
  ({ rule, event: "opened", count: 1, oldestAgeSeconds: 60 }) as const;
const sample = (availability: "healthy" | "unhealthy") => ({
  availability,
  count: 1,
  oldestAgeSeconds: 60,
});

it.each(["stale_import", "exception_fingerprint"] as const)(
  "never lets a delayed %s transition touch a successor incident",
  async (rule) => {
    await arrangeAdmin();
    await withReplica(async (replica) => {
      await notifyOperatorAnomaly(open(rule));
      const first = await incidentOwner(rule);
      await replica.notifyOperatorAnomaly(open(rule));
      await clearOperatorAnomaly(rule);
      expect(await incidentOwner(rule)).toBeUndefined();
      await notifyOperatorAnomaly(open(rule));
      const successor = await incidentOwner(rule);
      expect(successor).not.toBe(first);
      expect(await renewOperatorIncident(rule, first as string)).toBe(false);
      await replica.clearOperatorAnomaly(rule);
      expect(await incidentOwner(rule)).toBe(successor);
      expect(await alerts()).toHaveLength(2);
      await clearOperatorAnomaly(rule);
      expect(await incidentOwner(rule)).toBeUndefined();
    });
  },
);

it("lets a restarted replica resolve the process-local incident it adopted", async () => {
  await arrangeAdmin();
  await notifyOperatorAnomaly(open("exception_fingerprint"));
  await withReplica(async (restarted) => {
    await restarted.notifyOperatorAnomaly(open("exception_fingerprint"));
    await restarted.clearOperatorAnomaly("exception_fingerprint");
    expect(await incidentOwner("exception_fingerprint")).toBeUndefined();
    expect(await alerts()).toHaveLength(1);
  });
});

it("does not alert again from a healthy tick after another replica resolved", async () => {
  await arrangeAdmin();
  await withReplica(async (replica) => {
    await notifyOperatorAnomaly(open("monitor_gc"));
    await replica.notifyOperatorAnomaly(open("monitor_gc"));
    await clearOperatorAnomaly("monitor_gc");
    await replica.renewOperatorAnomaly("monitor_gc", sample("healthy"));
    expect(await incidentOwner("monitor_gc")).toBeUndefined();
    expect(await alerts()).toHaveLength(1);
  });
});

it("raises exactly one alert once the database recovers from a failed opening", async () => {
  await arrangeAdmin();
  const rule = "http_ws_burst";
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await db.execute(
    sql.raw(`CREATE FUNCTION fail_operator_alert() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected outage'; END $$`),
  );
  await db.execute(
    sql.raw(`CREATE TRIGGER fail_operator_alert BEFORE INSERT ON notification
      FOR EACH ROW EXECUTE FUNCTION fail_operator_alert()`),
  );
  try {
    await notifyOperatorAnomaly({
      rule,
      event: "opened",
      count: 5,
      oldestAgeSeconds: null,
    });
    await renewOperatorAnomaly(rule, sample("unhealthy"));
    expect(await alerts()).toHaveLength(0);
    expect(await incidentOwner(rule)).toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(2);
  } finally {
    await db.execute(sql.raw("DROP FUNCTION fail_operator_alert() CASCADE"));
    logged.mockRestore();
  }
  await renewOperatorAnomaly(rule, sample("healthy"));
  await renewOperatorAnomaly(rule, sample("unhealthy"));
  await renewOperatorAnomaly(rule, sample("unhealthy"));
  expect(await alerts()).toEqual([
    `operator-anomaly:${rule}:${await incidentOwner(rule)}`,
  ]);
});
