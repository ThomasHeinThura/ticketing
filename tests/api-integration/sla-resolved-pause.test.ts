/**
 * Prospective `resolved` SLA pause continuity (SLA-9, SLA-11, WF-17, WF-18) through the real
 * transition transaction on PostgreSQL.
 */
import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { slaPauseTable } from "../../apps/api/src/database/migration-schema";
import { loadPortalSla } from "../../apps/api/src/intake/portal-sla";
import { runReminderScanSteps } from "../../apps/api/src/scheduler/reminder-scan";
import { scanWorkItemSla } from "../../apps/api/src/scheduler/sla-scan";
import { getWorkItemSla } from "../../apps/api/src/work-item/controllers/get-work-item-sla";
import {
  SlaPauseConflictError,
  transitionWorkItem,
} from "../../apps/api/src/work-item/controllers/transition-work-item";
import { loadWorkItemRowSla } from "../../apps/api/src/work-item/row-sla";
import { resetTestDatabase } from "./helpers/database";
import { requireRow } from "./helpers/fixtures";
import { ago, slaFixture } from "./helpers/sla-fixture";

type State = "open" | "waiting" | "done" | "closed";

/** The shared SLA fixture plus reopen, waiting-customer and `pause_sla` completion edges. */
async function fixture(elapsed: number) {
  const f = await slaFixture(elapsed);
  const [workflow] = await db
    .select({ versionId: schema.workflowTable.activeVersionId })
    .from(schema.workflowTable)
    .where(eq(schema.workflowTable.id, f.type.workflowId as string));
  const addState = async (group: string) => {
    const template = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: f.owner.workspace.id,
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
        .values({ projectId: f.project.id, stateTemplateId: template.id })
        .returning(),
      "state",
    );
    return { template, adopted };
  };
  const [openState] = await db
    .select()
    .from(schema.stateTable)
    .where(eq(schema.stateTable.id, f.item.stateId));
  const templates: Record<State, string> = {
    open: openState?.stateTemplateId as string,
    waiting: (await addState("started")).template.id,
    done: f.done.template.id,
    closed: (await addState("completed")).template.id,
  };
  const pause = [{ kind: "pause_sla" }];
  await db.insert(schema.workflowTransitionTable).values(
    (
      [
        ["done", "open", []],
        ["done", "waiting", pause],
        ["done", "closed", pause],
        ["closed", "done", pause],
        ["open", "waiting", pause],
        ["open", "closed", pause],
        ["waiting", "done", []],
        ["waiting", "closed", pause],
      ] as const
    ).map(([from, to, effects]) => ({
      versionId: workflow?.versionId as string,
      fromStateTemplateId: templates[from],
      toStateTemplateId: templates[to],
      guards: [],
      effects: [...effects],
    })),
  );

  const move = (to: State) =>
    transitionWorkItem(
      f.item.id,
      f.identity,
      f.identity.personId,
      f.owner.user.id,
      "person",
      { toStateTemplateId: templates[to] },
    );
  const row = async () =>
    requireRow(
      await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, f.item.id)),
      "item",
    );
  const pauses = (metric = "resolution") =>
    db
      .select()
      .from(slaPauseTable)
      .where(
        sql`${slaPauseTable.workItemId} = ${f.item.id} AND ${slaPauseTable.metric} = ${metric}`,
      )
      .orderBy(asc(slaPauseTable.startedAt));
  const sla = async (metric = "resolution") => {
    const result = await getWorkItemSla(f.item.key, f.owner.workspace.id);
    return requireRow(
      result.metrics.filter((row) => row.metric === metric),
      "metric",
    );
  };
  const cache = async () =>
    Object.fromEntries(
      (
        await db
          .select()
          .from(schema.workItemSlaCacheTable)
          .where(eq(schema.workItemSlaCacheTable.workItemId, f.item.id))
      ).map((row) => [row.metric, row]),
    );
  return { ...f, move, row, pauses, sla, cache };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Lets `minutes` pass for one item by moving every stored instant of it into the past. */
async function elapse(f: Fixture, minutes: number) {
  const by = sql.raw(`interval '${minutes} minutes'`);
  await db.execute(sql`UPDATE work_item SET
    sla_started_at = sla_started_at - ${by},
    resolved_at = resolved_at - ${by},
    first_response_at = first_response_at - ${by}
    WHERE id = ${f.item.id}`);
  await db.execute(sql`UPDATE sla_pause SET
    started_at = started_at - ${by}, ended_at = ended_at - ${by}
    WHERE work_item_id = ${f.item.id}`);
}

const minutesBetween = (from: Date, to: Date | null) =>
  ((to?.getTime() ?? Number.NaN) - from.getTime()) / 60_000;

const slaEvents = async () =>
  (await db.select().from(schema.outboxTable))
    .map((row) => row.payload as { kind: string; payload: { metric: string } })
    .filter((event) => event.kind.startsWith("sla."))
    .map((event) => `${event.kind}:${event.payload.metric}`)
    .sort();

describe("resolved SLA pause continuity", () => {
  beforeEach(async () => resetTestDatabase());

  it.each([
    ["met", 20],
    ["missed", 130],
  ] as const)(
    "completion writes resolved pauses for both metrics and settles %s with a due instant",
    async (state, elapsed) => {
      const f = await fixture(elapsed);
      await db
        .update(schema.workItemTable)
        .set({
          firstResponseAt: ago(1),
          requesterId: f.identity.personId,
        })
        .where(eq(schema.workItemTable.id, f.item.id));
      const result = await f.move("done");
      const item = await f.row();
      expect(item.resolvedAt).toEqual(result.resolvedAt);
      for (const metric of ["first_response", "resolution"]) {
        expect(await f.pauses(metric)).toEqual([
          expect.objectContaining({
            reason: "resolved",
            startedAt: item.resolvedAt,
            endedAt: null,
          }),
        ]);
      }
      const due = new Date(
        (item.slaStartedAt as Date).getTime() + 100 * 60_000,
      );
      for (const metric of ["first_response", "resolution"]) {
        expect((await f.cache())[metric]).toMatchObject({ state, dueAt: due });
        expect(await f.sla(metric)).toMatchObject({ state, dueAt: due });
      }
      expect(await slaEvents()).toEqual([
        `sla.${state}:first_response`,
        `sla.${state}:resolution`,
      ]);
      expect((await loadWorkItemRowSla(db, [item])).get(item.id)).toMatchObject(
        { state, dueAt: due },
      );
      expect(await loadPortalSla(item.id, f.identity.personId)).toEqual({
        state,
        dueAt: due.toISOString(),
        metric: "resolution",
      });
    },
  );

  it("reopen excludes every completed interval across cycles instead of restarting", async () => {
    const f = await fixture(20);
    await db
      .update(schema.workItemTable)
      .set({ requesterId: f.identity.personId })
      .where(eq(schema.workItemTable.id, f.item.id));
    await f.move("done");
    await elapse(f, 200);
    for (const metric of ["first_response", "resolution"]) {
      expect((await f.sla(metric)).consumedMinutes).toBeCloseTo(20, 0);
    }
    await f.move("open");
    for (const metric of ["first_response", "resolution"]) {
      const [closed] = await f.pauses(metric);
      expect(
        minutesBetween(closed?.startedAt as Date, closed?.endedAt ?? null),
      ).toBeCloseTo(200, 0);
      const open = await f.sla(metric);
      expect(open.consumedMinutes).toBeCloseTo(20, 0);
      expect(open.state).toBe("ok");
      const item = await f.row();
      expect(minutesBetween(item.slaStartedAt as Date, open.dueAt)).toBeCloseTo(
        300,
        0,
      );
    }
    expect(
      (await getWorkItemSla(f.item.key, f.owner.workspace.id)).pauses,
    ).toEqual([]);
    expect(
      (await loadWorkItemRowSla(db, [await f.row()])).get(f.item.id),
    ).toMatchObject({ state: "ok" });
    expect(await loadPortalSla(f.item.id, f.identity.personId)).toMatchObject({
      state: "on_track",
      metric: "first_response",
    });

    await elapse(f, 30);
    await f.move("done");
    await elapse(f, 300);
    await f.move("open");
    await elapse(f, 10);
    for (const metric of ["first_response", "resolution"]) {
      const rows = await f.pauses(metric);
      expect(rows.map((row) => row.reason)).toEqual(["resolved", "resolved"]);
      expect(rows.every((row) => row.endedAt !== null)).toBe(true);
      expect((await f.sla(metric)).consumedMinutes).toBeCloseTo(60, 0);
    }
  });

  it.each(["done", "closed"] as const)(
    "completing to %s from waiting_customer ends that pause and opens resolved",
    async (target) => {
      const f = await fixture(20);
      await f.move("waiting");
      await elapse(f, 40);
      await f.move(target);
      const item = await f.row();
      for (const metric of ["first_response", "resolution"]) {
        expect(await f.pauses(metric)).toEqual([
          expect.objectContaining({
            reason: "waiting_customer",
            endedAt: item.resolvedAt,
          }),
          expect.objectContaining({
            reason: "resolved",
            startedAt: item.resolvedAt,
            endedAt: null,
          }),
        ]);
      }
      const resolution = await f.sla();
      expect(resolution.state).toBe("met");
      expect(resolution.consumedMinutes).toBeCloseTo(20, 0);
      expect(resolution.dueAt).not.toBeNull();
    },
  );

  it("an authored pause_sla into or between completed states opens no waiting pause", async () => {
    const f = await fixture(20);
    await f.move("closed");
    await f.move("done");
    await f.move("closed");
    expect((await f.pauses()).map((row) => row.reason)).toEqual(["resolved"]);
  });

  it("an open manual pause still refuses completion and rolls everything back", async () => {
    const f = await fixture(20);
    await db.insert(slaPauseTable).values([
      {
        workItemId: f.item.id,
        metric: "first_response",
        startedAt: ago(10),
        reason: "waiting_customer",
      },
      {
        workItemId: f.item.id,
        metric: "resolution",
        startedAt: ago(10),
        reason: "manual",
      },
    ]);
    await expect(f.move("done")).rejects.toBeInstanceOf(SlaPauseConflictError);
    expect(await f.row()).toMatchObject({
      stateId: f.item.stateId,
      resolvedAt: null,
    });
    for (const metric of ["first_response", "resolution"]) {
      expect(await f.pauses(metric)).toEqual([
        expect.objectContaining({ endedAt: null }),
      ]);
    }
    expect(await f.cache()).toEqual({});
  });

  it("reopening an item closed without resolved pauses writes nothing to sla_pause", async () => {
    const f = await fixture(130);
    const [done] = await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.stateTemplateId, f.done.template.id));
    await db
      .update(schema.workItemTable)
      .set({ stateId: done?.id as string, resolvedAt: ago(100) })
      .where(eq(schema.workItemTable.id, f.item.id));
    await f.move("open");
    expect((await f.row()).resolvedAt).toBeNull();
    expect(await db.select().from(slaPauseTable)).toEqual([]);
    // No backfill: the historical closed time still counts.
    expect((await f.sla()).consumedMinutes).toBeCloseTo(130, 0);
  });

  it("reopening into pause_sla closes resolved first and opens waiting_customer", async () => {
    const f = await fixture(20);
    await f.move("done");
    await elapse(f, 60);
    await f.move("waiting");
    for (const metric of ["first_response", "resolution"]) {
      const rows = await f.pauses(metric);
      expect(rows.map((row) => [row.reason, row.endedAt === null])).toEqual([
        ["resolved", false],
        ["waiting_customer", true],
      ]);
    }
    expect((await f.sla()).consumedMinutes).toBeCloseTo(20, 0);
  });

  it("starts the resolved pause past a row at a later start, keeping ended_at valid", async () => {
    const f = await fixture(20);
    const later = ago(-60);
    await db.insert(slaPauseTable).values({
      workItemId: f.item.id,
      metric: "resolution",
      startedAt: later,
      endedAt: later,
      reason: "waiting_customer",
    });
    await f.move("done");
    await f.move("open");
    const resolved = (await f.pauses()).find(
      (row) => row.reason === "resolved",
    );
    expect(resolved?.startedAt.getTime()).toBe(later.getTime() + 1);
    expect(resolved?.endedAt).toEqual(resolved?.startedAt);
  });

  it.each([
    ["sla.breached", "breached", 130],
    ["sla.at_risk", "at_risk", 85],
  ] as const)(
    "sla-scan raises %s again after a reopen",
    async (kind, state, elapsed) => {
      const f = await fixture(elapsed);
      expect(await scanWorkItemSla(f.item.id)).toBe(2);
      await f.move("done");
      expect(await scanWorkItemSla(f.item.id)).toBe(0);
      const before = await slaEvents();
      await elapse(f, 500);
      await f.move("open");
      // The stale settled row is gone; the first response still open keeps its alert state.
      expect(Object.keys(await f.cache())).toEqual(["first_response"]);
      expect(await scanWorkItemSla(f.item.id)).toBe(1);
      expect(await slaEvents()).toEqual(
        [...before, `${kind}:resolution`].sort(),
      );
      expect((await f.cache()).resolution).toMatchObject({ state });
      expect((await f.cache()).resolution?.dueAt).not.toBeNull();
    },
  );

  it("keeps a made first response stopped and settled across a reopen", async () => {
    const f = await fixture(85);
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: ago(75) })
      .where(eq(schema.workItemTable.id, f.item.id));
    await f.move("done");
    const settled = await f.sla("first_response");
    await elapse(f, 500);
    await f.move("open");
    expect((await f.cache()).first_response).toMatchObject({ state: "met" });
    const reopened = await f.sla("first_response");
    expect(reopened.state).toBe("met");
    expect(reopened.consumedMinutes).toBeCloseTo(settled.consumedMinutes, 0);
    expect(reopened.dueAt).not.toBeNull();
    expect(await scanWorkItemSla(f.item.id)).toBe(1);
  });

  it("reminder-scan leaves a resolved pause open for more than 30 days alone", async () => {
    const f = await fixture(20);
    await f.move("done");
    await elapse(f, 45 * 24 * 60);
    const before = await db.select().from(slaPauseTable);
    const outbox = await db.select().from(schema.outboxTable);
    expect((await runReminderScanSteps()).degraded).toBe(false);
    expect(await db.select().from(slaPauseTable)).toEqual(before);
    expect(await db.select().from(schema.outboxTable)).toHaveLength(
      outbox.length,
    );
  });
});
