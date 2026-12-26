import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { loadWorkItemRowSla } from "../../apps/api/src/work-item/row-sla";
import { mockAuthenticatedSession } from "./helpers/auth";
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
import { addMember } from "./helpers/reach-world";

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
