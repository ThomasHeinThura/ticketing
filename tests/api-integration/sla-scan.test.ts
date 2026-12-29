import { randomUUID } from "node:crypto";
import { eq, inArray, like, sql } from "drizzle-orm";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabase, schema } from "../../apps/api/src/database";
import { slaPauseTable } from "../../apps/api/src/database/migration-schema";
import { projectsWithFeatureEnabled } from "../../apps/api/src/feature-flag/enforce";
import { runScheduledJobWithHistory } from "../../apps/api/src/instance/jobs/runtime";
import { resolveRequestIdentity } from "../../apps/api/src/permissions/resolve-request-identity";
import {
  scanSla,
  scanWorkItemSla,
} from "../../apps/api/src/scheduler/sla-scan";
import type { SlaEvaluationPolicyCache } from "../../apps/api/src/sla-policy/evaluation";
import { getWorkItemSla } from "../../apps/api/src/work-item/controllers/get-work-item-sla";
import { transitionWorkItem } from "../../apps/api/src/work-item/controllers/transition-work-item";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";

vi.mock("../../apps/api/src/feature-flag/enforce", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../apps/api/src/feature-flag/enforce")
    >();
  return {
    ...actual,
    projectsWithFeatureEnabled: vi.fn(actual.projectsWithFeatureEnabled),
  };
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
async function fixture(elapsed = 85) {
  const owner = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  await grantWorkItemProjectAccess(owner.user.id, project.id);
  const state = async (group: string) => {
    const template = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: owner.workspace.id,
          key: randomUUID(),
          name: group,
          group,
        })
        .returning(),
      "template",
    );
    const adopted = requireRow(
      await db
        .insert(schema.stateTable)
        .values({
          projectId: project.id,
          stateTemplateId: template.id,
          isDefault: group === "started",
        })
        .returning(),
      "state",
    );
    return { template, adopted };
  };
  const open = await state("started");
  const done = await state("completed");
  const workflow = requireRow(
    await db
      .insert(schema.workflowTable)
      .values({
        workspaceId: owner.workspace.id,
        key: randomUUID(),
        name: "SLA lifecycle",
      })
      .returning(),
    "workflow",
  );
  const workflowVersion = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({ workflowId: workflow.id, number: 1, publishedAt: new Date() })
      .returning(),
    "workflow version",
  );
  await db.insert(schema.workflowTransitionTable).values({
    versionId: workflowVersion.id,
    fromStateTemplateId: open.template.id,
    toStateTemplateId: done.template.id,
    guards: [],
    effects: [],
  });
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: workflowVersion.id })
    .where(eq(schema.workflowTable.id, workflow.id));
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: owner.workspace.id,
        key: randomUUID(),
        name: "Incident",
        category: "service",
        workflowId: workflow.id,
      })
      .returning(),
    "type",
  );
  const calendar = requireRow(
    await db
      .insert(schema.serviceCalendarTable)
      .values({
        workspaceId: owner.workspace.id,
        name: "Always",
        timezone: "UTC",
        windows: Object.fromEntries(
          ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [
            day,
            [{ from: 0, to: 1440 }],
          ]),
        ),
        holidays: [],
      })
      .returning(),
    "calendar",
  );
  const policy = requireRow(
    await db
      .insert(schema.slaPolicyTable)
      .values({ workspaceId: owner.workspace.id, name: "100 minutes" })
      .returning(),
    "policy",
  );
  const version = requireRow(
    await db
      .insert(schema.slaPolicyVersionTable)
      .values({
        workspaceId: owner.workspace.id,
        policyId: policy.id,
        calendarId: calendar.id,
        number: 1,
        atRiskThresholdPct: 75,
      })
      .returning(),
    "version",
  );
  await db.insert(schema.slaGoalTable).values(
    (["first_response", "resolution"] as const).flatMap((metric) =>
      (["low", "medium", "high", "urgent"] as const).map((priority) => ({
        workspaceId: owner.workspace.id,
        versionId: version.id,
        metric,
        priority,
        workItemTypeId: type.id,
        targetMinutes: 100,
      })),
    ),
  );
  await db
    .update(schema.slaPolicyVersionTable)
    .set({ effectiveFrom: ago(24 * 60) })
    .where(eq(schema.slaPolicyVersionTable.id, version.id));
  await db
    .update(schema.slaPolicyTable)
    .set({ activeVersionId: version.id })
    .where(eq(schema.slaPolicyTable.id, policy.id));
  const item = requireRow(
    await db
      .insert(schema.workItemTable)
      .values({
        workspaceId: owner.workspace.id,
        projectId: project.id,
        typeId: type.id,
        stateId: open.adopted.id,
        number: 1,
        key: `${project.slug}-1`,
        title: "Persisted SLA",
        priority: "high",
        slaPolicyVersionId: version.id,
        slaStartedAt: ago(elapsed),
      })
      .returning(),
    "item",
  );
  const identity = await resolveRequestIdentity({ userId: owner.user.id });
  if (!identity) throw new Error("Fixture identity missing");
  return { owner, project, type, item, done, identity };
}
async function events() {
  return db
    .select()
    .from(schema.outboxTable)
    .where(like(schema.outboxTable.kind, "sla.%"));
}
async function complete(f: Awaited<ReturnType<typeof fixture>>) {
  return transitionWorkItem(
    f.item.id,
    f.identity,
    f.identity.personId,
    f.owner.user.id,
    "person",
    { toStateTemplateId: f.done.template.id },
  );
}

/** Another project of the same workspace, able to hold copies of the fixture item. */
async function siblingProject(f: Awaited<ReturnType<typeof fixture>>) {
  const { project } = await createProjectFixture({
    workspaceId: f.owner.workspace.id,
  });
  const open = requireRow(
    await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, f.item.stateId)),
    "fixture state",
  );
  const state = requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId: project.id,
        stateTemplateId: open.stateTemplateId,
        isDefault: true,
      })
      .returning(),
    "sibling state",
  );
  return { projectId: project.id, slug: project.slug, stateId: state.id };
}
async function copyItem(
  f: Awaited<ReturnType<typeof fixture>>,
  values: Partial<typeof schema.workItemTable.$inferInsert>,
) {
  return requireRow(
    await db
      .insert(schema.workItemTable)
      .values({
        workspaceId: f.item.workspaceId,
        projectId: f.item.projectId,
        typeId: f.item.typeId,
        stateId: f.item.stateId,
        number: 2,
        key: `${f.project.slug}-2`,
        title: "Copied SLA",
        priority: f.item.priority,
        slaPolicyVersionId: f.item.slaPolicyVersionId,
        slaStartedAt: f.item.slaStartedAt,
        ...values,
      })
      .returning(),
    "item copy",
  );
}
/** Sorts after every generated id, so the scan reaches it after the fixture item. */
const LATER_ID = `${"z".repeat(24)}-later`;
async function waitForLocks(raw: Client, count: number) {
  for (let attempt = 0; attempt < 200; attempt++) {
    await raw.query("SELECT pg_stat_clear_snapshot()");
    const status = await raw.query(
      "SELECT count(*)::integer AS blocked FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'",
    );
    if (status.rows[0].blocked >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected PostgreSQL lock wait did not occur");
}
/** Runs `scanSla()` while another session holds `itemId`, calling `meanwhile` during the wait. */
async function scanDuringLockWait(
  itemId: string,
  meanwhile: (raw: Client) => Promise<void>,
) {
  const raw = new Client({
    connectionString: process.env.TASKDESK_DATABASE_URL,
  });
  await raw.connect();
  let scan: ReturnType<typeof scanSla> | undefined;
  try {
    await raw.query("BEGIN");
    await raw.query("SELECT id FROM work_item WHERE id = $1 FOR UPDATE", [
      itemId,
    ]);
    scan = scanSla();
    await waitForLocks(raw, 1);
    await meanwhile(raw);
    await raw.query("COMMIT");
    return await scan;
  } finally {
    await raw.query("ROLLBACK");
    await Promise.allSettled(scan ? [scan] : []);
    await raw.end();
  }
}
async function eventsFor(itemId: string) {
  return (await events()).filter(
    (event) =>
      (event.payload as { payload: { workItemId: string } }).payload
        .workItemId === itemId,
  );
}

describe("persisted SLA scan and completion", () => {
  beforeEach(async () => resetTestDatabase());
  // A 2,001-item smoke of the scheduled path over 10 projects. The retained load target
  // (100,000 items in 60 s on suitable hardware) is a separate benchmark, not run here.
  it("skips locks for unchanged items and handles a realistic batch within the schedule", async () => {
    const f = await fixture(20);
    await scanWorkItemSla(f.item.id);
    const template = await db
      .select()
      .from(schema.workItemSlaCacheTable)
      .where(eq(schema.workItemSlaCacheTable.workItemId, f.item.id));
    const transitioning: string[] = [];
    const projects = [
      {
        projectId: f.item.projectId,
        slug: f.project.slug,
        stateId: f.item.stateId,
      },
    ];
    while (projects.length < 10) projects.push(await siblingProject(f));
    for (let offset = 0; offset < 2000; offset += 250) {
      const items = await db
        .insert(schema.workItemTable)
        .values(
          Array.from({ length: 250 }, (_, i) => {
            const { projectId, slug, stateId } = projects[
              i % projects.length
            ] as (typeof projects)[number];
            return {
              workspaceId: f.item.workspaceId,
              projectId,
              typeId: f.item.typeId,
              stateId,
              number: offset + i + 2,
              key: `${slug}-${offset + i + 2}`,
              title: "Batch SLA",
              priority: f.item.priority,
              slaPolicyVersionId: f.item.slaPolicyVersionId,
              slaStartedAt: f.item.slaStartedAt,
            };
          }),
        )
        .returning({ id: schema.workItemTable.id });
      if (offset === 0)
        transitioning.push(...items.slice(0, 5).map((item) => item.id));
      await db.insert(schema.workItemSlaCacheTable).values(
        items.flatMap((item) =>
          template.map((cache) => ({
            workItemId: item.id,
            metric: cache.metric,
            state: cache.state,
            dueAt: cache.dueAt,
            computedAt: cache.computedAt,
          })),
        ),
      );
    }
    const transaction = vi.spyOn(getDatabase(), "transaction");
    try {
      const started = performance.now();
      const result = await runScheduledJobWithHistory("sla-scan", scanSla);
      const elapsedMs = performance.now() - started;
      process.stdout.write(
        `SLA cadence: 2001 unchanged items in ${elapsedMs.toFixed(2)} ms\n`,
      );
      expect(result).toMatchObject({
        scanned: 2001,
        emitted: 0,
        degraded: false,
      });
      expect(transaction).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(300_000);
      await db
        .update(schema.workItemTable)
        .set({ slaStartedAt: ago(130) })
        .where(inArray(schema.workItemTable.id, transitioning));
      const transitionStarted = performance.now();
      const changed = await runScheduledJobWithHistory("sla-scan", scanSla);
      const transitionElapsedMs = performance.now() - transitionStarted;
      process.stdout.write(
        `SLA cadence: 1996 unchanged and 5 transitioning items in ${transitionElapsedMs.toFixed(2)} ms\n`,
      );
      expect(changed).toMatchObject({
        scanned: 2001,
        emitted: 10,
        degraded: false,
      });
      expect(transaction).toHaveBeenCalledTimes(5);
      expect(transitionElapsedMs).toBeLessThan(300_000);
    } finally {
      transaction.mockRestore();
    }
  });
  it("registers real edge cache and emits exactly once across duplicate/concurrent scans", async () => {
    const f = await fixture();
    expect(
      (
        await Promise.all([
          scanWorkItemSla(f.item.id),
          scanWorkItemSla(f.item.id),
        ])
      ).sort(),
    ).toEqual([0, 2]);
    expect(await scanWorkItemSla(f.item.id)).toBe(0);
    expect((await events()).map((event) => event.kind)).toEqual([
      "sla.at_risk",
      "sla.at_risk",
    ]);
    const cached = await db.select().from(schema.workItemSlaCacheTable);
    expect(cached).toHaveLength(2);
    expect(
      cached.every(
        (row) => row.state === "at_risk" && row.computedAt instanceof Date,
      ),
    ).toBe(true);
  });
  it("paused time freezes alerts; resume emits only the genuine later edge", async () => {
    const f = await fixture(130);
    const pauses = await db
      .insert(slaPauseTable)
      .values(
        (["first_response", "resolution"] as const).map((metric) => ({
          workItemId: f.item.id,
          metric,
          startedAt: ago(80),
          reason: "manual",
        })),
      )
      .returning();
    expect(await scanWorkItemSla(f.item.id)).toBe(0);
    expect(
      (await db.select().from(schema.workItemSlaCacheTable)).every(
        (row) => row.state === "ok" && row.dueAt === null,
      ),
    ).toBe(true);
    await db
      .update(slaPauseTable)
      .set({ endedAt: ago(40) })
      .where(eq(slaPauseTable.workItemId, f.item.id));
    expect(await scanWorkItemSla(f.item.id)).toBe(2);
    expect(
      (await events()).every((event) => event.kind === "sla.at_risk"),
    ).toBe(true);
    expect(pauses).toHaveLength(2);
    await db
      .update(schema.workItemTable)
      .set({ slaStartedAt: ago(180) })
      .where(eq(schema.workItemTable.id, f.item.id));
    expect(await scanWorkItemSla(f.item.id)).toBe(2);
    expect(
      (await events()).filter((event) => event.kind === "sla.breached"),
    ).toHaveLength(2);
  });
  it("uses each tenant's pinned policy and skips deleted, archived and resolved items", async () => {
    const a = await fixture(85);
    const b = await fixture(120);
    const c = await fixture(120);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, b.project.id));
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + 86_400_000),
      })
      .where(eq(schema.projectTable.id, c.project.id));
    expect(await scanSla()).toMatchObject({
      scanned: 1,
      emitted: 2,
      degraded: false,
    });
    expect(
      (await events()).every(
        (event) => event.workspaceId === a.owner.workspace.id,
      ),
    ).toBe(true);
    await db
      .update(schema.workItemTable)
      .set({ resolvedAt: new Date() })
      .where(eq(schema.workItemTable.id, a.item.id));
    expect(await scanWorkItemSla(a.item.id)).toBe(0);
    expect(await scanWorkItemSla(b.item.id)).toBe(0);
    expect(await scanWorkItemSla(c.item.id)).toBe(0);
  });
  it("completion emits met/missed in the actual transition transaction and scanner never settles outcomes", async () => {
    const met = await fixture(20);
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: ago(10) })
      .where(eq(schema.workItemTable.id, met.item.id));
    await complete(met);
    const missed = await fixture(130);
    await complete(missed);
    expect((await events()).map((event) => event.kind).sort()).toEqual([
      "sla.met",
      "sla.met",
      "sla.missed",
    ]);
    expect(await scanWorkItemSla(met.item.id)).toBe(0);
    expect(await scanWorkItemSla(missed.item.id)).toBe(0);
    const detail = await getWorkItemSla(
      missed.item.key,
      missed.owner.workspace.id,
    );
    expect(
      detail.metrics.find((metric) => metric.metric === "resolution")?.state,
    ).toBe("missed");
  });
  it("settles nothing for a first response given before the clock started", async () => {
    const f = await fixture(20);
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: ago(30) })
      .where(eq(schema.workItemTable.id, f.item.id));
    await complete(f);
    const stored = await events();
    expect(stored.map((event) => event.kind)).toEqual(["sla.met"]);
    expect(stored[0]?.payload).toMatchObject({
      payload: { metric: "resolution" },
    });
    const cache = await db.select().from(schema.workItemSlaCacheTable);
    expect(cache.find((row) => row.metric === "first_response")?.state).toBe(
      "none",
    );
  });
  it("rolls back cache with outbox failure instead of swallowing or consuming an edge", async () => {
    const f = await fixture();
    await db.execute(
      sql`CREATE FUNCTION sla_outbox_probe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind LIKE 'sla.%' THEN RAISE EXCEPTION 'probe'; END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      sql`CREATE TRIGGER sla_outbox_probe BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION sla_outbox_probe()`,
    );
    try {
      await expect(scanWorkItemSla(f.item.id)).rejects.toThrow();
      expect(await db.select().from(schema.workItemSlaCacheTable)).toHaveLength(
        0,
      );
      expect(await events()).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER sla_outbox_probe ON outbox`);
      await db.execute(sql`DROP FUNCTION sla_outbox_probe()`);
    }
    expect(await scanWorkItemSla(f.item.id)).toBe(2);
  });
  it("honours another replica's live lease and leaves work available after release", async () => {
    await fixture();
    await db.insert(schema.jobLeaseTable).values({
      name: "sla-scan",
      owner: "another-replica",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await scanSla()).toEqual({
      scanned: 0,
      emitted: 0,
      degraded: false,
    });
    expect(await events()).toHaveLength(0);
    await db
      .delete(schema.jobLeaseTable)
      .where(eq(schema.jobLeaseTable.name, "sla-scan"));
    expect(await scanSla()).toMatchObject({
      scanned: 1,
      emitted: 2,
      degraded: false,
    });
  });
  it("detail recomputes instead of trusting cache, and binding edits do not repin an item", async () => {
    const f = await fixture();
    await db
      .update(schema.workItemTypeTable)
      .set({ slaPolicyId: null })
      .where(eq(schema.workItemTypeTable.id, f.type.id));
    expect(await scanWorkItemSla(f.item.id)).toBe(2);
    await db
      .update(schema.workItemSlaCacheTable)
      .set({ state: "ok" })
      .where(eq(schema.workItemSlaCacheTable.workItemId, f.item.id));
    const detail = await getWorkItemSla(f.item.key, f.owner.workspace.id);
    expect(detail.metrics.every((metric) => metric.state === "at_risk")).toBe(
      true,
    );
    await expect(
      db
        .update(schema.workItemSlaCacheTable)
        .set({ state: "invented" })
        .where(eq(schema.workItemSlaCacheTable.workItemId, f.item.id)),
    ).rejects.toThrow();
  });
  it("rolls back the actual completed transition when its SLA outcome cannot persist", async () => {
    const f = await fixture(130);
    await db.execute(
      sql`CREATE FUNCTION sla_outcome_probe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'sla.missed' THEN RAISE EXCEPTION 'probe'; END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      sql`CREATE TRIGGER sla_outcome_probe BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION sla_outcome_probe()`,
    );
    try {
      await expect(complete(f)).rejects.toThrow();
      const [item] = await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, f.item.id));
      expect(item?.stateId).toBe(f.item.stateId);
      expect(item?.resolvedAt).toBeNull();
      expect(await db.select().from(schema.workItemSlaCacheTable)).toHaveLength(
        0,
      );
      expect(await events()).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER sla_outcome_probe ON outbox`);
      await db.execute(sql`DROP FUNCTION sla_outcome_probe()`);
    }
    await complete(f);
    expect((await events()).map((event) => event.kind)).toEqual(["sla.missed"]);
  });
  it("waits for the actual completing transition and emits no posthumous alerts", async () => {
    const f = await fixture(130);
    const raw = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await raw.connect();
    await raw.query("BEGIN");
    await raw.query("SELECT pg_advisory_xact_lock(782021, 1)");
    await db.execute(
      sql`CREATE FUNCTION sla_completion_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'sla.missed' THEN PERFORM pg_advisory_xact_lock(782021, 1); END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      sql`CREATE TRIGGER sla_completion_gate BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION sla_completion_gate()`,
    );
    const completion = complete(f);
    let scan: Promise<number> | undefined;
    try {
      // The real transition owns the item and waits inside its outcome write.
      await waitForLocks(raw, 1);
      scan = scanWorkItemSla(f.item.id);
      await waitForLocks(raw, 2);
      await raw.query("COMMIT");
      await completion;
      expect(await scan).toBe(0);
      expect((await events()).map((event) => event.kind)).toEqual([
        "sla.missed",
      ]);
    } finally {
      await raw.query("ROLLBACK");
      await Promise.allSettled([completion, ...(scan ? [scan] : [])]);
      await db.execute(sql`DROP TRIGGER sla_completion_gate ON outbox`);
      await db.execute(sql`DROP FUNCTION sla_completion_gate()`);
      await raw.end();
    }
  });

  it("judges a skipped item again when its calendar changes during a lock wait", async () => {
    const f = await fixture(85);
    const windows = requireRow(
      await db.select().from(schema.serviceCalendarTable),
      "calendar",
    ).windows;
    await db.update(schema.serviceCalendarTable).set({ windows: {} });
    const later = await copyItem(f, { id: LATER_ID });
    expect(await scanWorkItemSla(later.id)).toBe(0);

    const result = await scanDuringLockWait(f.item.id, async () => {
      await db.update(schema.serviceCalendarTable).set({ windows });
    });

    expect(result).toEqual({ scanned: 2, emitted: 4, degraded: false });
    expect((await eventsFor(later.id)).map((event) => event.kind)).toEqual([
      "sla.at_risk",
      "sla.at_risk",
    ]);
  });
  it("judges a skipped item again when its deadline passes during a lock wait", async () => {
    const f = await fixture(10);
    // The at-risk boundary (75 of 100 minutes) is a few seconds ahead on the database clock.
    const clock = await db.execute<{ now: string }>(
      sql`SELECT clock_timestamp()::text AS now`,
    );
    const databaseNow = new Date(clock.rows[0]?.now ?? "").getTime();
    const later = await copyItem(f, {
      id: LATER_ID,
      slaStartedAt: new Date(databaseNow - 75 * 60_000 + 5_000),
    });
    expect(await scanWorkItemSla(later.id)).toBe(0);
    const boundaryPassed = async (raw: Client) =>
      (
        await raw.query(
          "SELECT clock_timestamp() AT TIME ZONE 'UTC' > sla_started_at + interval '75 minutes 1 second' AS passed FROM work_item WHERE id = $1",
          [later.id],
        )
      ).rows[0].passed as boolean;

    const result = await scanDuringLockWait(f.item.id, async (raw) => {
      expect(await boundaryPassed(raw)).toBe(false);
      while (!(await boundaryPassed(raw)))
        await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(result).toEqual({ scanned: 2, emitted: 2, degraded: false });
    expect((await eventsFor(later.id)).map((event) => event.kind)).toEqual([
      "sla.at_risk",
      "sla.at_risk",
    ]);
  });
  it("resolves feature.sla once for all the projects in a page", async () => {
    const f = await fixture(85);
    const on = await siblingProject(f);
    const off = await siblingProject(f);
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: off.projectId,
      featureKey: "feature.sla",
      enabled: false,
    });
    const enabledItem = await copyItem(f, {
      projectId: on.projectId,
      stateId: on.stateId,
      key: `${on.slug}-2`,
    });
    const disabledItem = await copyItem(f, {
      projectId: off.projectId,
      stateId: off.stateId,
      key: `${off.slug}-2`,
    });
    vi.mocked(projectsWithFeatureEnabled).mockClear();

    expect(await scanSla()).toEqual({
      scanned: 3,
      emitted: 4,
      degraded: false,
    });

    expect(projectsWithFeatureEnabled).toHaveBeenCalledOnce();
    expect(
      [
        ...(vi.mocked(projectsWithFeatureEnabled).mock.calls[0]?.[1] ?? []),
      ].sort(),
    ).toEqual([f.item.projectId, on.projectId, off.projectId].sort());
    expect(await eventsFor(enabledItem.id)).toHaveLength(2);
    expect(await eventsFor(disabledItem.id)).toHaveLength(0);
  });
  it("reloads live calendar updates even when policyCache is shared across items", async () => {
    const f = await fixture(85);
    const policyCache: SlaEvaluationPolicyCache = new Map();

    // First item evaluates with 24x7 windows -> emits sla.at_risk for response & resolution and populates policyCache.
    expect(await scanWorkItemSla(f.item.id, policyCache)).toBe(2);
    expect(policyCache.size).toBe(1);

    // Admin updates the calendar to have no working windows; second item shares the same cache.
    await db
      .update(schema.serviceCalendarTable)
      .set({ windows: {} })
      .where(eq(schema.serviceCalendarTable.workspaceId, f.owner.workspace.id));

    const item2 = requireRow(
      await db
        .insert(schema.workItemTable)
        .values({
          workspaceId: f.owner.workspace.id,
          projectId: f.project.id,
          number: 2,
          key: `${f.project.slug}-2`,
          title: "Live calendar check",
          stateId: f.item.stateId,
          typeId: f.item.typeId,
          priority: "high",
          slaPolicyVersionId: f.item.slaPolicyVersionId,
          slaStartedAt: ago(85),
        })
        .returning(),
      "item2",
    );

    expect(await scanWorkItemSla(item2.id, policyCache)).toBe(0);
    expect(await events()).toHaveLength(2);
  });
});
