import { randomUUID } from "node:crypto";
import { isPastDue } from "@taskdesk/domain";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorkspaceAuditRows } from "../../apps/api/src/audit/repository";
import db, { getDatabase, schema } from "../../apps/api/src/database";
import type {
  Executor,
  Transaction,
} from "../../apps/api/src/database/executor";
import { reportExportTable } from "../../apps/api/src/database/schema-p5-reports";
import { acquireFlagWriteLock } from "../../apps/api/src/feature-flag/repository";
import * as instanceSettings from "../../apps/api/src/instance/settings/repository";
import { resolveRequestIdentity } from "../../apps/api/src/permissions/resolve-request-identity";
import { overdueDueDateSql } from "../../apps/api/src/report/context-sql.repository";
import { validateCustomQuery } from "../../apps/api/src/report/custom.repository";
import { resolveWindow } from "../../apps/api/src/report/logic";
import { reportByKey } from "../../apps/api/src/report/registry";
import { runReport } from "../../apps/api/src/report/run";
import { dayKey } from "../../apps/api/src/report/snapshot.logic";
import { writeWorkspaceDays } from "../../apps/api/src/report/snapshot.repository";
import { runReportExport } from "../../apps/api/src/scheduler/report-jobs";
import { removeMember } from "../../apps/api/src/team/repository";
import { getWorkItemSla } from "../../apps/api/src/work-item/controllers/get-work-item-sla";
import { loadWorkItemRowSla } from "../../apps/api/src/work-item/row-sla";
import { lockWorkspaceRoleAssignment } from "../../apps/api/src/workspace/workspace-role-assignment.repository";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  assignProjectLimitedRole,
  grantWorkItemProjectAccess,
} from "./helpers/fixtures";
import {
  daysAgo,
  type ReportsWorld,
  reportsWorld,
  setFeature,
} from "./helpers/p5-reports";
import { personIdOf } from "./helpers/p5-time";
import {
  addMember,
  json,
  makeApiKey,
  setAmbientHeaders,
} from "./helpers/reach-world";

let w: ReportsWorld;
beforeEach(async () => {
  await resetTestDatabase();
  w = await reportsWorld();
  await setFeature(w.workspaceId, "feature.sla", true);
});

describe("historical reports and SLA activation", () => {
  it("uses imported creation and excludes inverted durations", async () => {
    const imported = await w.addItem({
      createdDaysAgo: 1,
      resolvedDaysAgo: 5,
      title: "Historical",
    });
    await db.insert(schema.activityTable).values({
      workspaceId: w.workspaceId,
      workItemId: imported.id,
      actorType: "system",
      verb: "created",
      origin: "imported",
      importedAt: new Date(),
      createdAt: daysAgo(10),
    });
    const invalid = await w.addItem({
      createdDaysAgo: 1,
      resolvedDaysAgo: 4,
      title: "Inverted",
    });
    const skew = await w.addItem({
      createdDaysAgo: 1,
      resolvedDaysAgo: 1,
      title: "Clock skew",
    });
    const created = daysAgo(1);
    await db
      .update(schema.workItemTable)
      .set({
        createdAt: created,
        resolvedAt: new Date(created.getTime() - 500),
      })
      .where(eq(schema.workItemTable.id, skew.id));
    const report = await w.report(w.owner.user, "cycle_time", "&window=30");
    expect(report.response.status).toBe(200);
    const excluded = report.body as unknown as {
      excluded: { reason: string; count: number };
    };
    expect(excluded.excluded.reason).toBe("invalid_duration_order");
    expect(excluded.excluded.count).toBeGreaterThanOrEqual(1);
    const drill = await w.get(
      w.owner.user,
      `/api/reports/cycle_time/items?workspaceId=${w.workspaceId}&window=30&handle=d3_7`,
    );
    const data = (await drill.json()) as { data: Array<{ key: string }> };
    expect(data.data.some((item) => item.key === imported.key)).toBe(true);
    expect(data.data.some((item) => item.key === invalid.key)).toBe(false);
    const short = await w.get(
      w.owner.user,
      `/api/reports/cycle_time/items?workspaceId=${w.workspaceId}&window=30&handle=lt1`,
    );
    expect(
      ((await short.json()) as { data: Array<{ key: string }> }).data.some(
        (row) => row.key === skew.key,
      ),
    ).toBe(true);
  });

  it("uses imported creation for ageing, stale work, customer trend and custom windows", async () => {
    const item = await w.addItem({ createdDaysAgo: 1, title: "Old import" });
    await db
      .update(schema.workItemTable)
      .set({ updatedAt: item.createdAt })
      .where(eq(schema.workItemTable.id, item.id));
    await db.insert(schema.activityTable).values({
      workspaceId: w.workspaceId,
      workItemId: item.id,
      actorType: "system",
      verb: "created",
      origin: "imported",
      importedAt: new Date(),
      createdAt: daysAgo(80),
    });
    const drill = async (key: string, handle: string, extra = "") => {
      const response = await w.get(
        w.owner.user,
        `/api/reports/${key}/items?workspaceId=${w.workspaceId}&window=90&handle=${handle}${extra}`,
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: Array<{ key: string }> }).data;
    };
    expect(
      (await drill("ageing", "d61_90")).some((row) => row.key === item.key),
    ).toBe(true);
    expect(
      (await drill("stale_work", "none", "&days=30")).some(
        (row) => row.key === item.key,
      ),
    ).toBe(true);
    const mix = await w.get(
      w.owner.user,
      `/api/reports/work_mix/items?workspaceId=${w.workspaceId}&window=7`,
    );
    expect(
      ((await mix.json()) as { data: Array<{ key: string }> }).data.some(
        (row) => row.key === item.key,
      ),
    ).toBe(false);
    const custom = await w.get(w.owner.user, "/api/reports/custom/preview", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        query: {
          entity: "work_item",
          filter: { window: "7" },
          groupBy: "week",
          aggregate: { fn: "count" },
        },
      },
    });
    expect(custom.status).toBe(200);
    const drillCustom = await w.get(w.owner.user, "/api/reports/custom/items", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        query: {
          entity: "work_item",
          filter: { window: "7" },
          groupBy: "week",
          aggregate: { fn: "count" },
        },
      },
    });
    expect(
      (
        (await drillCustom.json()) as { data: Array<{ key: string }> }
      ).data.some((row) => row.key === item.key),
    ).toBe(false);
    const trend = await w.get(
      w.owner.user,
      `/api/reports/customer_volume_trend/items?workspaceId=${w.workspaceId}&window=7`,
    );
    expect(
      ((await trend.json()) as { data: Array<{ key: string }> }).data.some(
        (row) => row.key === item.key,
      ),
    ).toBe(false);
    await db
      .update(schema.workItemTable)
      .set({ updatedAt: new Date() })
      .where(eq(schema.workItemTable.id, item.id));
    expect(
      (await drill("stale_work", "none", "&days=30")).some(
        (row) => row.key === item.key,
      ),
    ).toBe(false);
  });

  it("counts first-response outcomes outside the window by the response clock", async () => {
    const item = await w.addItem({ createdDaysAgo: 1, priority: "high" });
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: daysAgo(10) })
      .where(eq(schema.workItemTable.id, item.id));
    await db.insert(schema.workItemSlaCacheTable).values({
      workItemId: item.id,
      metric: "first_response",
      state: "met",
      computedAt: new Date(),
    });
    const result = await w.report(
      w.owner.user,
      "sla_trend",
      "&window=7&metric=first_response",
    );
    expect(result.response.status).toBe(200);
    expect(result.body.empty?.outsideWindow).toBe(1);
  });

  it("previews and atomically applies to unpinned open items and seeds cache", async () => {
    const [calendar] = await db
      .insert(schema.serviceCalendarTable)
      .values({
        workspaceId: w.workspaceId,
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
      .returning();
    const [policy] = await db
      .insert(schema.slaPolicyTable)
      .values({ workspaceId: w.workspaceId, name: "Test" })
      .returning();
    if (!calendar || !policy) throw new Error("Missing SLA fixtures");
    const [version] = await db
      .insert(schema.slaPolicyVersionTable)
      .values({
        workspaceId: w.workspaceId,
        policyId: policy.id,
        calendarId: calendar.id,
        number: 1,
        atRiskThresholdPct: 75,
      })
      .returning();
    if (!version) throw new Error("Missing version");
    await db.insert(schema.slaGoalTable).values(
      (["first_response", "resolution"] as const).flatMap((metric) =>
        (["low", "medium", "high", "urgent"] as const).map((priority) => ({
          workspaceId: w.workspaceId,
          versionId: version.id,
          metric,
          priority,
          workItemTypeId: w.itemA.typeId,
          targetMinutes: 100,
        })),
      ),
    );
    await db
      .update(schema.slaPolicyVersionTable)
      .set({ effectiveFrom: daysAgo(1) })
      .where(eq(schema.slaPolicyVersionTable.id, version.id));
    await db
      .update(schema.slaPolicyTable)
      .set({ activeVersionId: version.id })
      .where(eq(schema.slaPolicyTable.id, policy.id));
    await db
      .update(schema.workspaceTable)
      .set({ defaultSlaPolicyId: policy.id })
      .where(eq(schema.workspaceTable.id, w.workspaceId));
    const item = await w.addItem({ createdDaysAgo: 3, priority: "high" });
    const completed = await w.addItem({
      createdDaysAgo: 5,
      resolvedDaysAgo: 1,
      priority: "high",
    });
    const pinned = await w.addItem({ createdDaysAgo: 3, priority: "high" });
    await db
      .update(schema.workItemTable)
      .set({ slaPolicyVersionId: version.id, slaStartedAt: new Date() })
      .where(eq(schema.workItemTable.id, pinned.id));
    const cancelled = await w.addItem({ createdDaysAgo: 3, priority: "high" });
    const [template] = await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId: w.workspaceId,
        key: `cancelled-${randomUUID()}`,
        name: "Cancelled",
        group: "cancelled",
      })
      .returning();
    if (!template) throw new Error("Missing cancelled template");
    const [state] = await db
      .insert(schema.stateTable)
      .values({ projectId: w.projectA.id, stateTemplateId: template.id })
      .returning();
    if (!state) throw new Error("Missing cancelled state");
    await db
      .update(schema.workItemTable)
      .set({ stateId: state.id })
      .where(eq(schema.workItemTable.id, cancelled.id));
    const manager = await addMember(w.workspaceId, "manager");
    await assignProjectLimitedRole(manager.user.id, w.workspaceId, "manager");
    const inaccessible = {
      workspaceId: w.workspaceId,
      projectId: w.projectA.id,
      dryRun: true,
    };
    expect(
      (
        await w.get(manager.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body: inaccessible,
        })
      ).status,
    ).toBe(404);
    await grantWorkItemProjectAccess(manager.user.id, w.projectA.id);
    expect(
      (
        await w.get(manager.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body: inaccessible,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await w.get(manager.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body: { ...inaccessible, projectId: w.projectB.id },
        })
      ).status,
    ).toBe(404);
    const limited = await w.get(w.owner.user, "/api/sla-policies/apply-open", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        projectId: w.projectA.id,
        dryRun: true,
        limit: 1,
      },
    });
    const limitedBody = (await limited.json()) as {
      eligibleCount: number;
      remainingCount: number;
      hasMore: boolean;
    };
    expect(limitedBody.eligibleCount).toBe(1);
    expect(limitedBody.remainingCount).toBeGreaterThan(0);
    expect(limitedBody.hasMore).toBe(true);
    const body = {
      workspaceId: w.workspaceId,
      projectId: w.projectA.id,
      dryRun: true,
    };
    const beforeReport = await w.report(
      w.owner.user,
      "sla_attainment",
      "&window=30",
    );
    const diagnostics = (
      beforeReport.body as unknown as {
        diagnostics: Array<{ code: string; count: number }>;
      }
    ).diagnostics;
    expect(
      diagnostics.some(
        (d) => d.code === "sla_open_items_unpinned" && d.count > 0,
      ),
    ).toBe(true);
    expect(
      beforeReport.body.metrics.find((m) => m.key === "attainment"),
    ).toMatchObject({ value: null, n: 0, needed: 10 });
    const preview = await w.get(w.owner.user, "/api/sla-policies/apply-open", {
      method: "POST",
      body,
    });
    expect(preview.status).toBe(200);
    expect(
      ((await preview.json()) as { eligibleCount: number }).eligibleCount,
    ).toBeGreaterThan(0);
    const auditBefore = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        eq(schema.auditLogTable.action, "sla_policy.applied_to_open_items"),
      );
    expect(auditBefore).toHaveLength(0);
    await db.execute(sql`CREATE FUNCTION v22_reject_sla_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.action = 'sla_policy.applied_to_open_items' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
      RETURN NEW; END $$`);
    await db.execute(
      sql`CREATE TRIGGER v22_reject_sla_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION v22_reject_sla_audit()`,
    );
    try {
      const rejected = await w.get(
        w.owner.user,
        "/api/sla-policies/apply-open",
        { method: "POST", body: { ...body, dryRun: false } },
      );
      expect(rejected.status).toBe(500);
      const [unchanged] = await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(unchanged?.slaPolicyVersionId).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER v22_reject_sla_audit ON audit_log`);
      await db.execute(sql`DROP FUNCTION v22_reject_sla_audit()`);
    }
    expect(
      (
        await w.get(w.owner.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body: { ...body, projectId: "missing" },
        })
      ).status,
    ).toBe(404);
    mockAuthenticatedSession(w.owner.user);
    const call = () =>
      w.app.request("/api/sla-policies/apply-open", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "activation-replay-test",
        },
        body: JSON.stringify({ ...body, dryRun: false }),
      });
    const apply = await call();
    expect(apply.status).toBe(200);
    const appliedBody = (await apply.json()) as { appliedCount: number };
    expect(appliedBody.appliedCount).toBeGreaterThan(0);
    const replay = await call();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(appliedBody);
    const auditAfter = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        eq(schema.auditLogTable.action, "sla_policy.applied_to_open_items"),
      );
    expect(auditAfter).toHaveLength(1);
    const active = await w.report(w.owner.user, "sla_attainment", "&window=30");
    expect(
      active.body.metrics.find((m) => m.key === "on_track")?.value,
    ).toBeGreaterThan(0);
    expect(
      active.body.metrics.find((m) => m.key === "attainment"),
    ).toMatchObject({ value: null, n: 0, needed: 10 });
    const [updated] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, item.id));
    expect(updated?.slaPolicyVersionId).toBe(version.id);
    const [completedAfter] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, completed.id));
    expect(completedAfter?.slaPolicyVersionId).toBeNull();
    const [cancelledAfter] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, cancelled.id));
    const [pinnedAfter] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, pinned.id));
    expect(cancelledAfter?.slaPolicyVersionId).toBeNull();
    expect(pinnedAfter?.slaPolicyVersionId).toBe(version.id);
    expect(pinnedAfter?.version).toBe(pinned.version);
    expect(updated?.slaStartedAt).toBeInstanceOf(Date);
    if (!updated) throw new Error("Applied item not found");
    expect((await loadWorkItemRowSla(db, [updated])).has(item.id)).toBe(true);
    const again = await w.get(w.owner.user, "/api/sla-policies/apply-open", {
      method: "POST",
      body: { ...body, dryRun: false },
    });
    expect(
      ((await again.json()) as { appliedCount: number }).appliedCount,
    ).toBe(0);
    await db
      .update(schema.workItemSlaCacheTable)
      .set({ dueAt: daysAgo(0.1) })
      .where(eq(schema.workItemSlaCacheTable.workItemId, item.id));
    const slaQuery = {
      entity: "sla_event",
      filter: { window: "30", stateGroup: "started" },
      groupBy: "metric",
      aggregate: { fn: "count" },
    };
    const states = await w.get(w.owner.user, "/api/reports/custom/preview", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        query: { ...slaQuery, groupBy: "state" },
      },
    });
    expect(
      ((await states.json()) as { rows: Array<{ group: string }> }).rows.some(
        (row) => row.group === "ok",
      ),
    ).toBe(true);
    const custom = await w.get(w.owner.user, "/api/reports/custom/preview", {
      method: "POST",
      body: { workspaceId: w.workspaceId, query: slaQuery },
    });
    expect(custom.status).toBe(200);
    const customBody = (await custom.json()) as {
      rows: Array<{ group: string }>;
    };
    expect(customBody.rows.some((row) => row.group === "resolution")).toBe(
      true,
    );
    const drilled = await w.get(w.owner.user, "/api/reports/custom/items", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        query: slaQuery,
        handle: "resolution",
      },
    });
    expect(drilled.status).toBe(200);
    expect(
      (
        (await drilled.json()) as { data: Array<{ kind: string; key: string }> }
      ).data.some((row) => row.kind === "work_item" && row.key === item.key),
    ).toBe(true);
    const exported = await w.get(w.owner.user, "/api/reports/custom/export", {
      method: "POST",
      body: { workspaceId: w.workspaceId, name: "SLA clocks", query: slaQuery },
    });
    expect(exported.status).toBe(200);
    expect(await exported.text()).toContain("resolution");
    expect(
      (
        await w.get(w.customer.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await w.get(w.customer.user, "/api/reports/custom/preview", {
          method: "POST",
          body: { workspaceId: w.workspaceId, query: slaQuery },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await w.get(w.viewer.user, "/api/sla-policies/apply-open", {
          method: "POST",
          body,
        })
      ).status,
    ).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
// Round 2: concurrency, audit reach, pre-start first response, stale baseline, overdue, exports.
// ---------------------------------------------------------------------------------------------

type User = Parameters<ReportsWorld["get"]>[0];

const ALWAYS = Object.fromEntries(
  ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => [
    day,
    [{ from: 0, to: 1440 }],
  ]),
);

async function addGoals(versionId: string, targetMinutes = 100) {
  await db.insert(schema.slaGoalTable).values(
    (["first_response", "resolution"] as const).flatMap((metric) =>
      (["low", "medium", "high", "urgent"] as const).map((priority) => ({
        workspaceId: w.workspaceId,
        versionId,
        metric,
        priority,
        workItemTypeId: w.itemA.typeId,
        targetMinutes,
      })),
    ),
  );
}

/** A published 24x7 policy bound as the workspace default. */
async function seedPolicy(targetMinutes = 100) {
  const [calendar] = await db
    .insert(schema.serviceCalendarTable)
    .values({
      workspaceId: w.workspaceId,
      name: "Always",
      timezone: "UTC",
      windows: ALWAYS,
      holidays: [],
    })
    .returning();
  const [policy] = await db
    .insert(schema.slaPolicyTable)
    .values({ workspaceId: w.workspaceId, name: "Round 2" })
    .returning();
  if (!calendar || !policy) throw new Error("Missing SLA fixtures");
  const [version] = await db
    .insert(schema.slaPolicyVersionTable)
    .values({
      workspaceId: w.workspaceId,
      policyId: policy.id,
      calendarId: calendar.id,
      number: 1,
      atRiskThresholdPct: 75,
    })
    .returning();
  if (!version) throw new Error("Missing version");
  await addGoals(version.id, targetMinutes);
  await db
    .update(schema.slaPolicyVersionTable)
    .set({ effectiveFrom: daysAgo(1) })
    .where(eq(schema.slaPolicyVersionTable.id, version.id));
  await db
    .update(schema.slaPolicyTable)
    .set({ activeVersionId: version.id })
    .where(eq(schema.slaPolicyTable.id, policy.id));
  await db
    .update(schema.workspaceTable)
    .set({ defaultSlaPolicyId: policy.id })
    .where(eq(schema.workspaceTable.id, w.workspaceId));
  return { calendar, policy, version };
}

const apply = (body: Record<string, unknown> = {}, user: User = w.owner.user) =>
  w.get(user, "/api/sla-policies/apply-open", {
    method: "POST",
    body: { workspaceId: w.workspaceId, dryRun: false, ...body },
  });

type Applied = {
  dryRun: boolean;
  eligibleCount: number;
  appliedCount: number;
  projectCount: number;
  remainingCount: number;
  hasMore: boolean;
};
const appliedOf = async (response: Response) =>
  (await response.json()) as Applied;

const holders: Array<{ release: () => void; done: Promise<void> }> = [];
const spies: Array<{ mockRestore: () => void }> = [];
afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  // A failed assertion must not leave a lock held over the next test's reset.
  for (const holder of holders.splice(0)) {
    holder.release();
    await holder.done.catch(() => undefined);
  }
});

/** Holds a transaction open (after `run`) until released, then runs `after` and commits. */
function hold(
  run: (tx: Transaction) => Promise<void>,
  after?: (tx: Transaction) => Promise<void>,
) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired!: () => void;
  const acquiredPromise = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const done = db.transaction(async (tx) => {
    await run(tx);
    acquired();
    await gate;
    await after?.(tx);
  });
  holders.push({ release, done });
  return {
    ready: Promise.race([acquiredPromise, done]),
    release,
    done,
  };
}

async function blockedOn(pattern: string) {
  await expect
    .poll(
      async () => {
        const result = await db.execute<{
          n: number;
        }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${pattern}`);
        return result.rows[0]?.n ?? 0;
      },
      { timeout: 10_000, interval: 50 },
    )
    .toBeGreaterThan(0);
}

/** Runs `between` once, inside the activation's transaction, right after it selected versions. */
function afterSelection(between: () => Promise<void>) {
  const database = getDatabase();
  const transaction = database.transaction.bind(database);
  let ran = false;
  spies.push(
    vi.spyOn(database, "transaction").mockImplementation((run, config) =>
      transaction((tx) => {
        const execute = tx.execute.bind(tx);
        vi.spyOn(tx, "execute").mockImplementation((async (query: SQL) => {
          const result = await execute(query);
          if (
            !ran &&
            new PgDialect().sqlToQuery(query).sql.includes("AS version_id")
          ) {
            ran = true;
            await between();
          }
          return result;
        }) as unknown as typeof tx.execute);
        return run(tx);
      }, config),
    ),
  );
}

/** A `sla_policy:manage` holder whose only path to project A is its owning team. */
async function teamManager() {
  const manager = await addMember(w.workspaceId, "manager");
  await assignProjectLimitedRole(manager.user.id, w.workspaceId, "manager");
  const teamId = `team-${randomUUID()}`;
  await db.insert(schema.teamTable).values({
    id: teamId,
    workspaceId: w.workspaceId,
    name: "Owners",
    createdAt: new Date(),
  });
  await db.insert(schema.teamMemberTable).values({
    id: `tm-${randomUUID()}`,
    teamId,
    userId: manager.user.id,
  });
  await db
    .update(schema.projectTable)
    .set({ ownerTeamId: teamId })
    .where(eq(schema.projectTable.id, w.projectA.id));
  return { ...manager, teamId };
}

const slaVersionOf = async (id: string) =>
  (
    await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id))
  )[0];

/** The shared world seeds three open items; tests that count activations start without them. */
async function clearSeededItems() {
  await db
    .update(schema.workItemTable)
    .set({ deletedAt: new Date() })
    .where(eq(schema.workItemTable.workspaceId, w.workspaceId));
}

describe("SLA activation: authority, order and counts under concurrency", () => {
  beforeEach(clearSeededItems);
  it("refuses a batch whose manage authority was revoked while it waited, despite direct project reach", async () => {
    await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 3, priority: "high" });
    const manager = await addMember(w.workspaceId, "manager");
    await assignProjectLimitedRole(manager.user.id, w.workspaceId, "manager");
    await grantWorkItemProjectAccess(manager.user.id, w.projectA.id);
    const holder = hold(
      (tx) => lockWorkspaceRoleAssignment(tx, w.workspaceId),
      async (tx) => {
        await tx
          .update(schema.workspaceUserTable)
          .set({ role: "viewer" })
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
              eq(schema.workspaceUserTable.userId, manager.user.id),
            ),
          );
      },
    );
    await holder.ready;
    const pending = apply({ projectId: w.projectA.id }, manager.user);
    await blockedOn("%pg_advisory_xact_lock%");
    holder.release();
    await holder.done;
    expect((await pending).status).toBe(403);
    expect((await slaVersionOf(item.id))?.slaPolicyVersionId).toBeNull();
  });

  it("applies only to projects that still have SLA on after a concurrent flag write", async () => {
    const { version } = await seedPolicy();
    const inA = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const inB = await w.addItem({
      createdDaysAgo: 2,
      priority: "high",
      projectId: w.projectB.id,
    });
    const holder = hold(
      (tx) => acquireFlagWriteLock(tx),
      async (tx) => {
        await tx.insert(schema.projectFeatureFlagTable).values({
          projectId: w.projectA.id,
          featureKey: "feature.sla",
          enabled: false,
        });
      },
    );
    await holder.ready;
    const pending = apply();
    await blockedOn("%pg_advisory_xact_lock%");
    holder.release();
    await holder.done;
    const body = await appliedOf(await pending);
    expect(body).toMatchObject({ appliedCount: 1, projectCount: 1 });
    expect((await slaVersionOf(inA.id))?.slaPolicyVersionId).toBeNull();
    expect((await slaVersionOf(inB.id))?.slaPolicyVersionId).toBe(version.id);
  });

  it("answers like a disabled route when the workspace SLA flag is switched off mid-batch", async () => {
    await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const holder = hold(
      (tx) => acquireFlagWriteLock(tx),
      async (tx) => {
        await tx
          .update(schema.workspaceFeatureFlagTable)
          .set({ enabled: false })
          .where(
            and(
              eq(schema.workspaceFeatureFlagTable.workspaceId, w.workspaceId),
              eq(schema.workspaceFeatureFlagTable.featureKey, "feature.sla"),
            ),
          );
      },
    );
    await holder.ready;
    const pending = apply();
    await blockedOn("%pg_advisory_xact_lock%");
    holder.release();
    await holder.done;
    expect((await pending).status).toBe(404);
    expect((await slaVersionOf(item.id))?.slaPolicyVersionId).toBeNull();
  });

  it("takes projects before items, so a project writer holding a project then an item never deadlocks it", async () => {
    await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const holder = hold(
      async (tx) => {
        await tx.execute(
          sql`SELECT id FROM project WHERE id = ${w.projectA.id} FOR UPDATE`,
        );
      },
      async (tx) => {
        await tx.execute(
          sql`SELECT id FROM work_item WHERE id = ${item.id} FOR UPDATE`,
        );
      },
    );
    await holder.ready;
    const pending = apply();
    await blockedOn("SELECT p.id FROM project p WHERE p.workspace_id%");
    holder.release();
    await holder.done;
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await appliedOf(response)).toMatchObject({
      appliedCount: 1,
      remainingCount: 0,
      hasMore: false,
    });
  });

  it("reports the live remaining scope when two batches overlap", async () => {
    await seedPolicy();
    for (let i = 0; i < 3; i += 1)
      await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const [first, second] = await Promise.all([
      apply({ limit: 2 }),
      apply({ limit: 2 }),
    ]);
    const bodies = [await appliedOf(first), await appliedOf(second)];
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(bodies.map((body) => body.appliedCount).sort()).toEqual([1, 2]);
    const last = bodies.find((body) => body.appliedCount === 1);
    expect(last).toMatchObject({ remainingCount: 0, hasMore: false });
    expect(bodies.find((body) => body.appliedCount === 2)).toMatchObject({
      remainingCount: 1,
      hasMore: true,
    });
  });

  it("holds team-derived reach until the batch commits, so a member removal waits for it", async () => {
    const { version } = await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const manager = await teamManager();
    let removal: Promise<true | undefined> | undefined;
    afterSelection(async () => {
      removal = removeMember(manager.teamId, w.workspaceId, manager.personId, {
        userId: w.owner.user.id,
        actorType: "person",
      });
      await blockedOn('%from "team"%for update%');
    });
    const response = await apply({ projectId: w.projectA.id }, manager.user);
    expect(response.status).toBe(200);
    expect((await appliedOf(response)).appliedCount).toBe(1);
    expect((await slaVersionOf(item.id))?.slaPolicyVersionId).toBe(version.id);
    expect(await removal).toBe(true);
    const later = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    expect(
      (await apply({ projectId: w.projectA.id }, manager.user)).status,
    ).toBe(404);
    expect((await slaVersionOf(later.id))?.slaPolicyVersionId).toBeNull();
  });

  it("pins and records nothing when team reach is gone after the items were selected", async () => {
    await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const manager = await teamManager();
    // A writer that takes no team lock: only the pinning UPDATE can still refuse.
    afterSelection(async () => {
      await db
        .delete(schema.teamMemberTable)
        .where(eq(schema.teamMemberTable.teamId, manager.teamId));
    });
    const response = await apply({ projectId: w.projectA.id }, manager.user);
    expect(response.status).toBe(200);
    expect(await appliedOf(response)).toMatchObject({
      eligibleCount: 0,
      appliedCount: 0,
      projectCount: 0,
      remainingCount: 0,
    });
    expect((await slaVersionOf(item.id))?.slaPolicyVersionId).toBeNull();
    const audit = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        eq(schema.auditLogTable.action, "sla_policy.applied_to_open_items"),
      );
    expect(audit).toHaveLength(0);
  });

  it("previews one snapshot when another activation pins an item mid-preview", async () => {
    await seedPolicy();
    for (let i = 0; i < 3; i += 1)
      await w.addItem({ createdDaysAgo: 2, priority: "high" });
    let concurrent: Applied | undefined;
    afterSelection(async () => {
      concurrent = await appliedOf(await apply({ limit: 1 }));
    });
    const preview = await appliedOf(await apply({ dryRun: true, limit: 2 }));
    expect(concurrent?.appliedCount).toBe(1);
    expect(preview).toMatchObject({
      dryRun: true,
      eligibleCount: 2,
      remainingCount: 1,
      hasMore: true,
    });
  });

  it("pins the version effective at the batch instant when a publication lands at the boundary", async () => {
    const { policy, version, calendar } = await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    const [draft] = await db
      .insert(schema.slaPolicyVersionTable)
      .values({
        workspaceId: w.workspaceId,
        policyId: policy.id,
        calendarId: calendar.id,
        number: 2,
        atRiskThresholdPct: 75,
      })
      .returning();
    if (!draft) throw new Error("Missing draft");
    await addGoals(draft.id);
    const holder = hold(
      async (tx) => {
        await tx.execute(
          sql`SELECT id FROM sla_policy WHERE id = ${policy.id} FOR UPDATE`,
        );
      },
      async (tx) => {
        await tx.execute(
          sql`UPDATE sla_policy_version SET effective_from = date_trunc('milliseconds', clock_timestamp())
            WHERE id = ${draft.id}`,
        );
        await tx.execute(
          sql`UPDATE sla_policy SET active_version_id = ${draft.id} WHERE id = ${policy.id}`,
        );
      },
    );
    await holder.ready;
    const pending = apply();
    await blockedOn("%FROM sla_policy WHERE workspace_id%FOR SHARE%");
    holder.release();
    await holder.done;
    expect((await pending).status).toBe(200);
    const pinned = await slaVersionOf(item.id);
    expect(pinned?.slaPolicyVersionId).toBe(draft.id);
    expect(pinned?.slaPolicyVersionId).not.toBe(version.id);
    const [published] = await db
      .select()
      .from(schema.slaPolicyVersionTable)
      .where(eq(schema.slaPolicyVersionTable.id, draft.id));
    expect(pinned?.slaStartedAt?.getTime()).toBeGreaterThanOrEqual(
      published?.effectiveFrom?.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  it("does not replay for an explicit project that is no longer live, even when no project had SLA on", async () => {
    await seedPolicy();
    await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: w.projectA.id,
      featureKey: "feature.sla",
      enabled: false,
    });
    mockAuthenticatedSession(w.owner.user);
    const call = () =>
      w.app.request("/api/sla-policies/apply-open", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "explicit-project-replay",
        },
        body: JSON.stringify({
          workspaceId: w.workspaceId,
          projectId: w.projectA.id,
          dryRun: false,
        }),
      });
    const first = await call();
    expect(first.status).toBe(200);
    expect((await appliedOf(first)).appliedCount).toBe(0);
    const replay = await call();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, w.projectA.id));
    const refused = await call();
    expect(refused.status).toBe(409);
    expect(refused.headers.get("idempotent-replayed")).not.toBe("true");
  });

  it("keeps updated_at and Stale Work unchanged and bumps only the version", async () => {
    const { version } = await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 60, priority: "high" });
    const stale = daysAgo(40);
    await db
      .update(schema.workItemTable)
      .set({ updatedAt: stale })
      .where(eq(schema.workItemTable.id, item.id));
    const [before] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, item.id));
    const drill = async () =>
      (
        (await (
          await w.get(
            w.owner.user,
            `/api/reports/stale_work/items?workspaceId=${w.workspaceId}&window=90&handle=none&days=30`,
          )
        ).json()) as { data: Array<{ key: string }> }
      ).data.some((row) => row.key === item.key);
    expect(await drill()).toBe(true);
    expect((await appliedOf(await apply())).appliedCount).toBe(1);
    const after = await slaVersionOf(item.id);
    expect(after?.slaPolicyVersionId).toBe(version.id);
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    expect(after?.version).toBe((before?.version ?? 0) + 1);
    expect(await drill()).toBe(true);
  });

  it("records the item ids and project count, and scopes a single-project batch to its project", async () => {
    await seedPolicy();
    const a = await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await apply({ projectId: w.projectA.id });
    const [row] = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        eq(schema.auditLogTable.action, "sla_policy.applied_to_open_items"),
      );
    expect(row?.projectId).toBe(w.projectA.id);
    expect(row?.after).toMatchObject({
      appliedCount: 1,
      projectCount: 1,
      projectIds: [w.projectA.id],
      workItemIds: [a.id],
    });
  });
});

describe("SLA activation audit reach", () => {
  beforeEach(clearSeededItems);
  it("shows a project-limited administrator only the activations of projects they reach", async () => {
    await seedPolicy();
    await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await w.addItem({
      createdDaysAgo: 2,
      priority: "high",
      projectId: w.projectB.id,
    });
    await apply({ projectId: w.projectA.id });
    await apply({ projectId: w.projectB.id });
    await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await w.addItem({
      createdDaysAgo: 2,
      priority: "high",
      projectId: w.projectB.id,
    });
    const mixed = await appliedOf(await apply());
    expect(mixed).toMatchObject({ appliedCount: 2, projectCount: 2 });

    const admin = await addMember(w.workspaceId, "admin");
    await assignProjectLimitedRole(admin.user.id, w.workspaceId, "admin");
    await grantWorkItemProjectAccess(admin.user.id, w.projectA.id);
    const read = async (user: User) => {
      mockAuthenticatedSession(user);
      const response = await w.app.request(
        `/api/workspaces/${w.workspaceId}/audit?limit=100`,
      );
      expect(response.status).toBe(200);
      return (
        (await response.json()) as {
          rows: Array<{ action: string; after: Record<string, unknown> }>;
        }
      ).rows.filter((row) => row.action === "sla_policy.applied_to_open_items");
    };
    const limited = await read(admin.user);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.after.projectIds).toEqual([w.projectA.id]);
    const all = await read(w.owner.user);
    expect(all).toHaveLength(3);
    for (const row of all) {
      expect(row.after.projectCount).toBe(
        (row.after.projectIds as string[]).length,
      );
      expect((row.after.workItemIds as string[]).length).toBe(
        row.after.appliedCount,
      );
    }
    // The shared repository reader is the one gate: a direct call agrees with the route.
    const identity = await resolveRequestIdentity({ userId: admin.user.id });
    if (!identity) throw new Error("identity");
    const direct = await listWorkspaceAuditRows(identity, w.workspaceId, {
      limit: 100,
    } as never);
    expect(
      direct.filter((row) => row.action === "sla_policy.applied_to_open_items"),
    ).toHaveLength(1);
  });
});

describe("prospective activation and answers given before the start", () => {
  beforeEach(clearSeededItems);
  it("evaluates a response given before activation as none and settles nothing for it", async () => {
    await seedPolicy();
    const item = await w.addItem({ createdDaysAgo: 3, priority: "high" });
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: daysAgo(2) })
      .where(eq(schema.workItemTable.id, item.id));
    expect((await appliedOf(await apply())).appliedCount).toBe(1);
    const cache = await db
      .select()
      .from(schema.workItemSlaCacheTable)
      .where(eq(schema.workItemSlaCacheTable.workItemId, item.id));
    expect(cache.find((row) => row.metric === "first_response")?.state).toBe(
      "none",
    );
    expect(cache.find((row) => row.metric === "resolution")?.state).toBe("ok");
    const detail = await getWorkItemSla(item.key, w.workspaceId);
    expect(
      detail.metrics.find((metric) => metric.metric === "first_response")
        ?.state,
    ).toBe("none");
    const attainment = await w.report(
      w.owner.user,
      "sla_attainment",
      "&window=30&metric=first_response",
    );
    expect(attainment.body.metrics.find((m) => m.key === "met")?.value).toBe(0);
    expect(attainment.body.metrics.find((m) => m.key === "missed")?.value).toBe(
      0,
    );
    const outbox = await db
      .select()
      .from(schema.outboxTable)
      .where(sql`${schema.outboxTable.kind} LIKE 'sla.%'`);
    expect(outbox).toHaveLength(0);
    // The custom SLA-events report counts the running clock, never the one that did not run.
    await db
      .update(schema.workItemSlaCacheTable)
      .set({ dueAt: daysAgo(0.1) })
      .where(
        and(
          eq(schema.workItemSlaCacheTable.workItemId, item.id),
          eq(schema.workItemSlaCacheTable.metric, "resolution"),
        ),
      );
    const body = {
      workspaceId: w.workspaceId,
      name: "SLA events",
      query: {
        entity: "sla_event",
        filter: { window: "30" },
        groupBy: "metric",
        aggregate: { fn: "count" },
      },
    };
    const post = (path: string, extra = {}) =>
      w.get(w.owner.user, `/api/reports/custom/${path}`, {
        method: "POST",
        body: { ...body, ...extra },
      });
    const preview = (await (await post("preview")).json()) as {
      rows: Array<{ group: string; value: number }>;
    };
    expect(preview.rows.map((row) => [row.group, row.value])).toEqual([
      ["resolution", 1],
    ]);
    const csv = await (await post("export")).text();
    expect(csv).toContain("resolution");
    expect(csv).not.toContain("first_response");
    const drill = async (handle: string) =>
      (
        (await (await post("items", { handle })).json()) as {
          data: Array<{ key: string }>;
        }
      ).data.map((row) => row.key);
    expect(await drill("resolution")).toContain(item.key);
    expect(await drill("first_response")).toEqual([]);
  });
});

describe("Stale Work after an import", () => {
  const importedItem = async () => {
    const item = await w.addItem({ createdDaysAgo: 1, title: "Imported" });
    await db
      .update(schema.workItemTable)
      .set({ updatedAt: item.createdAt })
      .where(eq(schema.workItemTable.id, item.id));
    const imported = (createdAt: Date, verb: string) =>
      db.insert(schema.activityTable).values({
        workspaceId: w.workspaceId,
        workItemId: item.id,
        actorType: "system",
        verb,
        origin: "imported",
        importedAt: new Date(),
        createdAt,
      });
    await imported(daysAgo(80), "created");
    await imported(daysAgo(60), "updated");
    return item;
  };
  const staleKeys = async (days: number) =>
    (
      (await (
        await w.get(
          w.owner.user,
          `/api/reports/stale_work/items?workspaceId=${w.workspaceId}&window=90&handle=none&days=${days}`,
        )
      ).json()) as { data: Array<{ key: string }> }
    ).data.map((row) => row.key);

  it("ignores native activity the import itself stamped now", async () => {
    const item = await importedItem();
    await db.insert(schema.activityTable).values({
      workspaceId: w.workspaceId,
      workItemId: item.id,
      actorType: "system",
      verb: "assigned",
      createdAt: new Date(),
    });
    expect(await staleKeys(30)).toContain(item.key);
    // Its last source change was 60 days ago, so a 90-day threshold does not list it.
    expect(await staleKeys(90)).not.toContain(item.key);
  });

  it("ignores a source update time that could not have preceded the import", async () => {
    const item = await importedItem();
    await db.insert(schema.externalLinkTable).values({
      resourceType: "import",
      externalId: `plane:${item.id}`,
      workspaceId: w.workspaceId,
      workItemId: item.id,
      entityType: "work_item",
      entityId: item.id,
      system: "plane",
      pluginId: "plane",
      origin: "imported",
      sourceUpdatedAt: new Date("2035-01-01T00:00:00.000Z"),
      lastSeenAt: new Date(),
    });
    expect(await staleKeys(30)).toContain(item.key);
  });

  it("honors a refreshed source update time from a repeat import", async () => {
    const item = await importedItem();
    const sixtyDaysAgo = daysAgo(60);
    await db
      .update(schema.workItemTable)
      .set({ createdAt: sixtyDaysAgo, updatedAt: sixtyDaysAgo })
      .where(eq(schema.workItemTable.id, item.id));
    await db.insert(schema.externalLinkTable).values({
      resourceType: "import",
      externalId: `plane:${item.id}`,
      workspaceId: w.workspaceId,
      workItemId: item.id,
      entityType: "work_item",
      entityId: item.id,
      system: "plane",
      pluginId: "plane",
      origin: "imported",
      sourceUpdatedAt: daysAgo(1),
      lastSeenAt: new Date(),
    });
    expect(await staleKeys(30)).not.toContain(item.key);
  });

  it("stops listing an imported item the moment it is ranked after the import", async () => {
    const item = await importedItem();
    const neighbour = await w.addItem({ createdDaysAgo: 1, title: "Next" });
    expect(await staleKeys(30)).toContain(item.key);
    const response = await w.get(
      w.owner.user,
      `/api/work-items/${item.key}/rank`,
      { method: "POST", body: { beforeId: neighbour.id } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await staleKeys(30)).not.toContain(item.key);
  });
});

describe("overdue follows the instance timezone", () => {
  it("matches isPastDue for date-only and timed due dates across zones", async () => {
    const zones = [
      "UTC",
      "Asia/Yangon",
      "America/New_York",
      "Atlantic/Azores",
      "Pacific/Kiritimati",
    ];
    const dues = [
      "2026-03-10T00:00:00.000Z",
      "2026-03-10T15:00:00.000Z",
      "2026-03-08T00:00:00.000Z",
      "2026-10-24T00:00:00.000Z",
      "2026-11-01T00:00:00.000Z",
      "2026-03-09T23:30:00.000Z",
    ];
    const hours = [-30, -6, -1, 0, 1, 3, 5, 12, 17, 18, 24, 29, 30, 48, 50];
    let checked = 0;
    for (const zone of zones)
      for (const due of dues)
        for (const base of [
          "2026-03-11T00:00:00.000Z",
          "2026-10-25T00:00:00.000Z",
          "2026-11-02T00:00:00.000Z",
          "2026-03-09T12:00:00.000Z",
        ])
          for (const offset of hours)
            for (const nudge of [-1, 0, 1]) {
              const now = new Date(
                new Date(base).getTime() + offset * 3_600_000 + nudge,
              );
              const result = await db.execute<{ o: boolean }>(
                sql`SELECT ${overdueDueDateSql(now, zone, "t")} AS o
                  FROM (SELECT ${due}::timestamp AS due_date) t`,
              );
              expect(
                result.rows[0]?.o,
                `${zone} due ${due} at ${now.toISOString()}`,
              ).toBe(isPastDue(new Date(due), now, zone));
              checked += 1;
            }
    expect(checked).toBeGreaterThan(1000);
  });

  it("does not count a date-only item due today as overdue before the next local midnight", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    const dueToday = await w.addItem({ createdDaysAgo: 5 });
    const dueYesterday = await w.addItem({ createdDaysAgo: 5 });
    for (const [item, day] of [
      [dueToday, today],
      [dueYesterday, yesterday],
    ] as const)
      await db
        .update(schema.workItemTable)
        .set({ dueDate: new Date(`${day}T00:00:00.000Z`) })
        .where(eq(schema.workItemTable.id, item.id));
    const open = (body: Awaited<ReturnType<ReportsWorld["report"]>>["body"]) =>
      body.metrics.find((metric) => metric.key === "overdue")?.value;
    expect(open((await w.report(w.owner.user, "workload")).body)).toBe(1);
    const portfolio = await w.report(w.owner.user, "portfolio_health");
    expect(
      portfolio.body.metrics.find((metric) => metric.key === "total_overdue")
        ?.value,
    ).toBe(1);
    const rows = (await w.report(w.owner.user, "workload")).body.rows;
    expect(rows.reduce((sum, row) => sum + Number(row.overdue), 0)).toBe(1);
  });
});

describe("overdue at local midnight changes and under one timezone read", () => {
  beforeEach(clearSeededItems);

  const setZone = (timezone: string) =>
    db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", timezone })
      .onConflictDoUpdate({
        target: schema.instanceSettingTable.id,
        set: { timezone },
      });
  const dueOn = async (day: string) => {
    const item = await w.addItem({ createdDaysAgo: 5 });
    await db
      .update(schema.workItemTable)
      .set({ dueDate: new Date(`${day}T00:00:00.000Z`) })
      .where(eq(schema.workItemTable.id, item.id));
  };
  const reportAt = async (key: string, now: Date, executor?: Executor) => {
    const identity = await resolveRequestIdentity({ userId: w.owner.user.id });
    const def = reportByKey(key);
    const window = resolveWindow({ window: "30" }, now);
    if (!identity || !def || !window.ok) throw new Error("report input");
    const envelope = await runReport({
      def,
      workspaceId: w.workspaceId,
      identity,
      caps: { readAll: true, showRates: false, readAnyTime: true },
      window: window.window,
      filters: {},
      now,
      ...(executor ? { executor } : {}),
    });
    const metric = key === "workload" ? "overdue" : "total_overdue";
    return {
      total: envelope.metrics.find((entry) => entry.key === metric)?.value,
      rows: envelope.rows.reduce((sum, row) => sum + Number(row.overdue), 0),
    };
  };

  it.each([
    [
      "Atlantic/Azores",
      "2026-10-24",
      [
        ["2026-10-24T23:59:59Z", 0],
        ["2026-10-25T00:00:00Z", 1],
        ["2026-10-25T00:30:00Z", 1],
        ["2026-10-25T01:00:00Z", 1],
      ],
    ],
    [
      "America/Havana",
      "2025-03-08",
      [
        ["2025-03-09T04:59:59Z", 0],
        ["2025-03-09T05:00:00Z", 1],
      ],
    ],
    [
      "America/Havana",
      "2025-11-01",
      [
        ["2025-11-02T03:59:59Z", 0],
        ["2025-11-02T04:00:00Z", 1],
        ["2025-11-02T04:30:00Z", 1],
        ["2025-11-02T05:00:00Z", 1],
      ],
    ],
  ] as const)(
    "matches isPastDue in %s for an item due %s in Workload and Portfolio Health",
    async (zone, due, instants) => {
      await setZone(zone);
      await dueOn(due);
      for (const [at, expected] of instants) {
        const now = new Date(at);
        expect(isPastDue(new Date(`${due}T00:00:00.000Z`), now, zone), at).toBe(
          expected === 1,
        );
        for (const key of ["workload", "portfolio_health"])
          expect(await reportAt(key, now), `${key} at ${at}`).toEqual({
            total: expected,
            rows: expected,
          });
      }
    },
  );

  const due = "2026-10-24";
  const now = new Date("2026-10-25T00:30:00Z"); // still 24 October in New York

  it("reads the timezone once, so Portfolio rows and totals agree", async () => {
    await dueOn(due);
    const read = vi
      .spyOn(instanceSettings, "findInstanceTimezone")
      .mockResolvedValue("America/New_York")
      .mockResolvedValueOnce("UTC");
    spies.push(read);
    expect(await reportAt("portfolio_health", now)).toEqual({
      total: 1,
      rows: 1,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads the timezone from the report's own repeatable-read snapshot", async () => {
    await setZone("UTC");
    await dueOn(due);
    await db.transaction(
      async (tx) => {
        for (const key of ["workload", "portfolio_health"])
          expect((await reportAt(key, now, tx)).total, key).toBe(1);
        await setZone("America/New_York"); // commits on another connection
        for (const key of ["workload", "portfolio_health"])
          expect((await reportAt(key, now, tx)).total, key).toBe(1);
      },
      { isolationLevel: "repeatable read" },
    );
    expect((await reportAt("workload", now)).total).toBe(0);
  });
});

describe("throughput raised column and drill", () => {
  it("shows raised work in the table, the CSV and the drill for a week without completions", async () => {
    const item = await w.addItem({ createdDaysAgo: 3, title: "Raised only" });
    const body = (await w.report(w.owner.user, "throughput", "&window=30"))
      .body;
    const row = body.rows.find((candidate) => Number(candidate.raised) > 0);
    expect(row).toBeDefined();
    expect(row?.completed).toBe(0);
    expect(body.columns.map((column) => column.key)).toContain("raised");
    const csv = await (
      await w.get(w.owner.user, "/api/reports/throughput/export", {
        method: "POST",
        body: { workspaceId: w.workspaceId, window: "30" },
      })
    ).text();
    expect(csv).toContain("Raised");
    const drill = async (handle: string) =>
      (
        (await (
          await w.get(
            w.owner.user,
            `/api/reports/throughput/items?workspaceId=${w.workspaceId}&window=30&handle=${encodeURIComponent(handle)}`,
          )
        ).json()) as { data: Array<{ key: string }> }
      ).data.map((entry) => entry.key);
    expect(await drill(`raised:${row?.week}`)).toContain(item.key);
    expect(await drill(`completed:${row?.week}`)).not.toContain(item.key);
    expect(await drill(String(row?.week))).not.toContain(item.key);
  });
});

describe("custom SLA exports", () => {
  const spec = {
    kind: "custom",
    name: "SLA events",
    query: {
      entity: "sla_event",
      filter: { window: "30" },
      groupBy: "metric",
      aggregate: { fn: "count" },
    },
    chartType: "table",
  };
  async function queue(filter: Record<string, string> = {}) {
    const personId = await personIdOf(w.owner.user.id);
    const [row] = await db
      .insert(reportExportTable)
      .values({
        workspaceId: w.workspaceId,
        personId,
        userId: w.owner.user.id,
        kind: "custom",
        title: "SLA events",
        spec: {
          ...spec,
          query: {
            ...spec.query,
            filter: { ...spec.query.filter, ...filter },
          },
        },
        caps: { readAll: false, showRates: false, readAnyTime: true },
        status: "queued",
      })
      .returning();
    if (!row) throw new Error("export row");
    return row.id;
  }
  const exportOf = async (id: string) =>
    (
      await db
        .select()
        .from(reportExportTable)
        .where(eq(reportExportTable.id, id))
    )[0];
  const download = (id: string) =>
    w.get(w.owner.user, `/api/report-exports/${id}/download`);

  it("fails a queued export with feature_disabled when SLA is off", async () => {
    await setFeature(w.workspaceId, "feature.sla", false);
    const id = await queue();
    await runReportExport();
    const row = await exportOf(id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("feature_disabled");
  });

  it("refuses a ready file once SLA is off for the workspace or a project it covered", async () => {
    await seedPolicy();
    await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await apply();
    const id = await queue();
    await runReportExport();
    const row = await exportOf(id);
    expect(row?.status).toBe("ready");
    expect(row?.caps).toMatchObject({ requiredFeature: "feature.sla" });
    expect(
      (row?.caps as { slaProjectIds: string[] } | undefined)?.slaProjectIds,
    ).toContain(w.projectA.id);
    expect((await download(id)).status).toBe(200);
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: w.projectA.id,
      featureKey: "feature.sla",
      enabled: false,
    });
    const refusedProject = await download(id);
    expect(refusedProject.status).toBe(409);
    expect(await refusedProject.text()).toContain("feature_disabled");
    await db
      .delete(schema.projectFeatureFlagTable)
      .where(eq(schema.projectFeatureFlagTable.projectId, w.projectA.id));
    expect((await download(id)).status).toBe(200);
    await setFeature(w.workspaceId, "feature.sla", false);
    expect((await download(id)).status).toBe(409);
  });

  it("requires SLA only in the projects the file was filtered to", async () => {
    await seedPolicy();
    await w.addItem({ createdDaysAgo: 2, priority: "high" });
    await w.addItem({
      createdDaysAgo: 2,
      priority: "high",
      projectId: w.projectB.id,
    });
    await apply();
    const id = await queue({ projectId: w.projectA.id });
    await runReportExport();
    expect((await exportOf(id))?.caps).toMatchObject({
      slaProjectIds: [w.projectA.id],
    });
    const disable = (projectId: string) =>
      db.insert(schema.projectFeatureFlagTable).values({
        projectId,
        featureKey: "feature.sla",
        enabled: false,
      });
    await disable(w.projectB.id);
    expect((await download(id)).status).toBe(200);
    await disable(w.projectA.id);
    const refused = await download(id);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("feature_disabled");
  });
});

describe("diagnostics key scope", () => {
  afterEach(() => setAmbientHeaders({}));
  const codesFor = async (permissions: Record<string, string[]>) => {
    mockAnonymousSession();
    setAmbientHeaders({
      "x-api-key": await makeApiKey(w.owner.user.id, permissions),
    });
    const response = await json(
      w.app,
      "GET",
      `/api/reports/sla_attainment?workspaceId=${w.workspaceId}&window=30`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return (
      (await response.json()) as { diagnostics: Array<{ code: string }> }
    ).diagnostics.map((entry) => entry.code);
  };

  it("lists unpublished policies only for a key with the exact sla_policy:read scope", async () => {
    await db
      .insert(schema.slaPolicyTable)
      .values({ workspaceId: w.workspaceId, name: "Unpublished" });
    expect(
      await codesFor({ report: ["read"], sla_policy: ["manage"] }),
    ).not.toContain("sla_policies_unpublished");
    expect(
      await codesFor({ report: ["read"], sla_policy: ["read", "manage"] }),
    ).toContain("sla_policies_unpublished");
  });
});

describe("attainment boundary and live drill", () => {
  it("labels a closed certified window with open clocks mixed and drills the live counts", async () => {
    const item = await w.addItem({
      createdDaysAgo: 4,
      open: true,
      priority: "high",
      sla: { state: "at_risk" },
    });
    await db
      .update(schema.workItemTable)
      .set({ slaPolicyVersionId: (await seedPolicy()).version.id })
      .where(eq(schema.workItemTable.id, item.id));
    const now = new Date();
    const from = daysAgo(20, now);
    const to = daysAgo(10, now);
    const days: string[] = [];
    for (let at = from.getTime(); at < to.getTime(); at += 86_400_000)
      days.push(dayKey(new Date(at)));
    await writeWorkspaceDays(w.workspaceId, days, now);
    const result = await w.get(
      w.owner.user,
      `/api/reports/sla_attainment?workspaceId=${w.workspaceId}&from=${dayKey(from)}&to=${dayKey(to)}`,
    );
    const body = (await result.json()) as {
      boundary: string;
      sources: { liveComponents: string[] };
    };
    expect(body.boundary).toBe("mixed");
    expect(body.sources.liveComponents).toContain("current_state");
    const drill = await w.get(
      w.owner.user,
      `/api/reports/sla_attainment/items?workspaceId=${w.workspaceId}&window=30&handle=live:at_risk`,
    );
    expect(
      ((await drill.json()) as { data: Array<{ key: string }> }).data.map(
        (row) => row.key,
      ),
    ).toContain(item.key);
  });
});

describe("custom report inputs", () => {
  it("rejects a NUL byte in stateId and records the state filters in the export audit", async () => {
    expect(
      validateCustomQuery({
        entity: "work_item",
        filter: { stateId: "a\0b" },
      } as never),
    ).toBe("unsupported_filter");
    const refused = await w.get(w.owner.user, "/api/reports/custom/preview", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        query: {
          entity: "work_item",
          filter: { stateId: "a\u0000b" },
          aggregate: { fn: "count" },
        },
      },
    });
    expect([400, 422]).toContain(refused.status);
    const exported = await w.get(w.owner.user, "/api/reports/custom/export", {
      method: "POST",
      body: {
        workspaceId: w.workspaceId,
        name: "Started work",
        query: {
          entity: "work_item",
          filter: { window: "30", stateGroup: "started" },
          groupBy: "priority",
          aggregate: { fn: "count" },
        },
      },
    });
    expect(exported.status).toBe(200);
    const [audit] = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.action, "report.exported"),
          eq(schema.auditLogTable.entityId, "custom"),
        ),
      );
    expect(
      (audit?.after as { filters: Record<string, string> } | undefined)
        ?.filters,
    ).toMatchObject({ stateGroup: "started" });
  });
});
