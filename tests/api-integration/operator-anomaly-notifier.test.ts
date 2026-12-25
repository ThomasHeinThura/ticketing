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
const sample = (
  availability: "healthy" | "unhealthy" | "unknown",
  count: number | null = 1,
) => ({ availability, count, oldestAgeSeconds: count === null ? null : 60 });

/** A database-only rule drops its row on resolve; the others keep it for two sample intervals. */
async function expectResolved(rule: string) {
  const result = await db.execute(sql`SELECT
    extract(epoch FROM expires_at - (clock_timestamp() AT TIME ZONE 'UTC'))::float8 AS seconds
    FROM job_lease WHERE name = ${`operator-anomaly-incident:${rule}`}`);
  if (rule === "stale_import") expect(result.rows).toHaveLength(0);
  else {
    expect(result.rows[0]?.seconds).toBeGreaterThan(100);
    expect(result.rows[0]?.seconds).toBeLessThanOrEqual(120);
  }
}

const lapse = (rule: string) =>
  db.execute(sql`UPDATE job_lease
    SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 second'
    WHERE name = ${`operator-anomaly-incident:${rule}`}`);

it.each(["stale_import", "exception_fingerprint"] as const)(
  "never lets a delayed %s transition touch a successor incident",
  async (rule) => {
    await arrangeAdmin();
    await withReplica(async (replica) => {
      await notifyOperatorAnomaly(open(rule));
      const first = await incidentOwner(rule);
      await replica.notifyOperatorAnomaly(open(rule));
      await clearOperatorAnomaly(rule);
      await expectResolved(rule);
      await lapse(rule);
      await notifyOperatorAnomaly(open(rule));
      const successor = await incidentOwner(rule);
      expect(successor).not.toBe(first);
      expect(await renewOperatorIncident(rule, first as string)).toBe(false);
      await replica.clearOperatorAnomaly(rule);
      expect(await incidentOwner(rule)).toBe(successor);
      expect(await alerts()).toHaveLength(2);
      await clearOperatorAnomaly(rule);
      await expectResolved(rule);
    });
  },
);

it("lets a restarted replica resolve the process-local incident it adopted", async () => {
  await arrangeAdmin();
  await notifyOperatorAnomaly(open("exception_fingerprint"));
  await withReplica(async (restarted) => {
    await restarted.notifyOperatorAnomaly(open("exception_fingerprint"));
    await restarted.clearOperatorAnomaly("exception_fingerprint");
    await expectResolved("exception_fingerprint");
    expect(await alerts()).toHaveLength(1);
  });
});

it("alerts once while one replica keeps resolving and another stays unhealthy", async () => {
  await arrangeAdmin();
  const rule = "exception_fingerprint";
  await withReplica(async (steady) => {
    await steady.notifyOperatorAnomaly(open(rule));
    const first = await incidentOwner(rule);
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await notifyOperatorAnomaly(open(rule));
      await clearOperatorAnomaly(rule);
      await expectResolved(rule);
      await steady.renewOperatorAnomaly(rule, sample("unhealthy"));
    }
    expect(await incidentOwner(rule)).toBe(first);
    expect(await alerts()).toHaveLength(1);
  });
});

it.each(["healthy", "unknown"] as const)(
  "never claims a successor from a %s tick after another replica resolved",
  async (availability) => {
    await arrangeAdmin();
    await withReplica(async (replica) => {
      await notifyOperatorAnomaly(open("stale_import"));
      await replica.notifyOperatorAnomaly(open("stale_import"));
      await clearOperatorAnomaly("stale_import");
      await replica.renewOperatorAnomaly("stale_import", sample(availability));
      expect(await incidentOwner("stale_import")).toBeUndefined();
      expect(await alerts()).toHaveLength(1);
    });
  },
);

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
    await renewOperatorAnomaly(rule, sample("unhealthy", 9));
    expect(await alerts()).toHaveLength(0);
    expect(await incidentOwner(rule)).toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(2);
  } finally {
    await db.execute(sql.raw("DROP FUNCTION fail_operator_alert() CASCADE"));
    logged.mockRestore();
  }
  const recoveredAt = new Date();
  await renewOperatorAnomaly(rule, sample("healthy", 0));
  await renewOperatorAnomaly(rule, sample("unknown", null));
  expect(await alerts()).toHaveLength(0);
  await renewOperatorAnomaly(rule, sample("unhealthy", 7));
  await renewOperatorAnomaly(rule, sample("unhealthy", 8));
  expect(await alerts()).toEqual([
    `operator-anomaly:${rule}:${await incidentOwner(rule)}`,
  ]);
  const [stored] = await db
    .select({ data: schema.notificationTable.eventData })
    .from(schema.notificationTable)
    .where(eq(schema.notificationTable.type, "operator_anomaly"));
  const data = stored?.data as { occurredAt: string };
  expect(data).toMatchObject({ count: 5, oldestAgeSeconds: null });
  expect(new Date(data.occurredAt).getTime()).toBeLessThanOrEqual(
    recoveredAt.getTime(),
  );
});
