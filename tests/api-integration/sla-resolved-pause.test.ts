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
import { liveFactRows } from "../../apps/api/src/report/snapshot-facts";
import { runReminderScanSteps } from "../../apps/api/src/scheduler/reminder-scan";
import {
  scanSla,
  scanWorkItemSla,
} from "../../apps/api/src/scheduler/sla-scan";
import { evaluateStoredWorkItemSla } from "../../apps/api/src/sla-policy/evaluation";
import { getWorkItemSla } from "../../apps/api/src/work-item/controllers/get-work-item-sla";
import {
  SlaPauseConflictError,
  transitionWorkItem,
} from "../../apps/api/src/work-item/controllers/transition-work-item";
import { loadWorkItemRowSla } from "../../apps/api/src/work-item/row-sla";
import { readStaffSlaFacts } from "../../apps/api/src/work-item/sla-facts.repository";
import { openResolvedSlaPauses } from "../../apps/api/src/work-item/sla-resolved-pause.repository";
import { resetTestDatabase } from "./helpers/database";
import { requireRow } from "./helpers/fixtures";
import { ago, slaFixture } from "./helpers/sla-fixture";

type State = "open" | "waiting" | "done" | "closed";

/** The shared SLA fixture plus reopen, waiting-customer and `pause_sla` completion edges. */
async function fixture(elapsed: number, reopen = ["pause_sla"]) {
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
        ["done", "waiting", reopen.map((kind) => ({ kind }))],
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
    const events = await db.select().from(schema.outboxTable);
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
    expect(await db.select().from(schema.outboxTable)).toEqual(events);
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
      expect(rows[0]?.endedAt).toEqual(rows[1]?.startedAt);
    }
    const exact = await db.execute<{ touching: boolean }>(sql`
      SELECT bool_and(r.ended_at = w.started_at) AS touching
      FROM sla_pause r JOIN sla_pause w
        ON w.work_item_id = r.work_item_id AND w.metric = r.metric
      WHERE r.work_item_id = ${f.item.id} AND r.reason = 'resolved'
        AND w.reason = 'waiting_customer'
    `);
    expect(exact.rows[0]?.touching).toBe(true);
    expect((await f.sla()).consumedMinutes).toBeCloseTo(20, 0);
  });

  it.each([["pause_sla"], ["resume_sla", "pause_sla"]].map((k) => [`${k}`, k]))(
    "reopening on %s leaves no gap and stays at exactly the target through sla-scan",
    async (_, reopen) => {
      const f = await fixture(100, reopen as string[]);
      await f.move("done");
      await db.execute(sql`UPDATE work_item
        SET sla_started_at = resolved_at - interval '100 minutes' WHERE id = ${f.item.id}`);
      await elapse(f, 180);
      await f.move("waiting");
      const exact = await db.execute<{ rows: number; touching: boolean }>(sql`
        SELECT count(*)::int AS rows, bool_and(r.ended_at = w.started_at) AS touching
        FROM sla_pause r JOIN sla_pause w
          ON w.work_item_id = r.work_item_id AND w.metric = r.metric
        WHERE r.work_item_id = ${f.item.id} AND r.reason = 'resolved'
          AND w.reason = 'waiting_customer' AND w.ended_at IS NULL
      `);
      expect(exact.rows[0]).toEqual({ rows: 2, touching: true });
      const atTarget = { state: "at_risk", consumedMinutes: 100 };
      expect(await f.sla()).toMatchObject(atTarget);

      // The same union, split 45 ms past a minute: the shape that used to drift over 100.
      await db.execute(sql`UPDATE sla_pause SET ended_at =
        started_at + interval '120 minutes 45 milliseconds'
        WHERE work_item_id = ${f.item.id} AND reason = 'resolved'`);
      await db.execute(sql`UPDATE sla_pause w SET started_at = r.ended_at FROM sla_pause r
        WHERE w.work_item_id = ${f.item.id} AND w.reason = 'waiting_customer'
          AND r.work_item_id = w.work_item_id AND r.metric = w.metric
          AND r.reason = 'resolved'`);
      // The first pass writes the cache; the second takes the lockless pre-check against it.
      for (let pass = 0; pass < 2; pass++) {
        expect((await scanSla()).degraded).toBe(false);
      }
      for (const metric of ["first_response", "resolution"]) {
        expect(await f.sla(metric)).toMatchObject(atTarget);
        expect((await f.cache())[metric]?.state).toBe("at_risk");
      }
      expect(
        (await slaEvents()).filter((kind) => kind.startsWith("sla.breached")),
      ).toEqual([]);
    },
  );

  it("resumes a waiting pause that the key guard started ahead of the clock", async () => {
    const f = await fixture(20, ["pause_sla", "resume_sla"]);
    await f.move("done");
    await db.execute(sql`UPDATE sla_pause SET started_at = started_at + interval '1 hour'
      WHERE work_item_id = ${f.item.id}`);
    await f.move("waiting");
    expect((await f.row()).resolvedAt).toBeNull();
    const exact = await db.execute<{ rows: number; exact: boolean }>(sql`
      SELECT count(*)::int AS rows, bool_and(r.ended_at = w.started_at
        AND w.started_at = r.started_at + interval '1 microsecond'
        AND w.ended_at = w.started_at) AS exact
      FROM sla_pause r JOIN sla_pause w
        ON w.work_item_id = r.work_item_id AND w.metric = r.metric
      WHERE r.work_item_id = ${f.item.id} AND r.reason = 'resolved'
        AND w.reason = 'waiting_customer'
    `);
    expect(exact.rows[0]).toEqual({ rows: 2, exact: true });
  });

  it("hands off a same-instant waiting pause without charging the completed interval", async () => {
    const f = await fixture(100);
    const stop = ago(10);
    await db.transaction(async (tx) => {
      await tx
        .update(schema.workItemTable)
        .set({
          resolvedAt: stop,
          slaStartedAt: new Date(stop.getTime() - 100 * 60_000),
        })
        .where(eq(schema.workItemTable.id, f.item.id));
      await tx.insert(slaPauseTable).values(
        (["first_response", "resolution"] as const).map((metric) => ({
          workItemId: f.item.id,
          metric,
          startedAt: stop,
          reason: "waiting_customer",
        })),
      );
      await openResolvedSlaPauses(tx, f.item.id);
      const rows = await tx
        .select()
        .from(slaPauseTable)
        .where(eq(slaPauseTable.workItemId, f.item.id))
        .orderBy(asc(slaPauseTable.startedAt));
      for (const metric of ["first_response", "resolution"]) {
        const pauses = rows.filter((row) => row.metric === metric);
        expect(pauses[0]?.endedAt).toEqual(pauses[1]?.startedAt);
        expect(pauses[0]?.endedAt?.getTime()).toBe(stop.getTime());
      }
      const exact = await tx.execute<{ touching: boolean }>(sql`
        SELECT bool_and(w.ended_at = r.started_at
          AND r.started_at = w.started_at + interval '1 microsecond') AS touching
        FROM sla_pause w JOIN sla_pause r
          ON r.work_item_id = w.work_item_id AND r.metric = w.metric
        WHERE w.work_item_id = ${f.item.id} AND w.reason = 'waiting_customer'
          AND r.reason = 'resolved'
      `);
      expect(exact.rows[0]?.touching).toBe(true);
      const { metrics } = await evaluateStoredWorkItemSla(tx, f.item.id, stop);
      expect(
        metrics.find((metric) => metric.metric === "resolution"),
      ).toMatchObject({ state: "met", consumedMinutes: 100 });
    });
  });

  it.each(["an open", "a closed"])(
    "completes an exact-target item colliding with %s pause without a gap",
    async (kind) => {
      const f = await fixture(100);
      await f.move("waiting");
      await db.execute(sql`
      WITH instant AS MATERIALIZED (
        SELECT date_trunc('milliseconds', clock_timestamp()) - interval '10 minutes'
          + interval '123 microseconds' AS at
      )
      UPDATE sla_pause SET started_at = instant.at FROM instant
      WHERE work_item_id = ${f.item.id}
    `);
      await db.execute(sql`
      UPDATE work_item SET sla_started_at = (
        SELECT started_at - interval '100 minutes' FROM sla_pause
        WHERE work_item_id = ${f.item.id} AND metric = 'resolution'
      ) WHERE id = ${f.item.id}
    `);
      if (kind === "a closed")
        await db.execute(sql`UPDATE sla_pause SET ended_at = started_at
        WHERE work_item_id = ${f.item.id}`);
      await db.execute(sql`
      CREATE FUNCTION item6_test_completion_clock() RETURNS trigger AS $$
      BEGIN
        SELECT started_at INTO NEW.resolved_at FROM sla_pause
          WHERE work_item_id = NEW.id AND metric = 'resolution'
            AND reason = 'waiting_customer';
        RETURN NEW;
      END
      $$ LANGUAGE plpgsql
    `);
      try {
        await db.execute(sql`
        CREATE TRIGGER item6_test_completion_clock BEFORE UPDATE OF resolved_at ON work_item
        FOR EACH ROW WHEN (OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL)
        EXECUTE FUNCTION item6_test_completion_clock()
      `);
        const result = await f.move("done");
        expect(result.resolvedAt).toEqual((await f.row()).resolvedAt);
        // The completion cutoff stays fixed for both open and closed predecessors.
        const covered =
          kind === "an open"
            ? sql`i.resolved_at = w.started_at AND w.ended_at = r.started_at`
            : sql`i.resolved_at = w.started_at AND w.ended_at = w.started_at`;
        const boundary = await db.execute<{ exact: boolean }>(sql`
        SELECT bool_and(${covered}
          AND r.started_at = w.started_at + interval '1 microsecond') AS exact
        FROM sla_pause w JOIN sla_pause r
          ON r.work_item_id = w.work_item_id AND r.metric = w.metric
        JOIN work_item i ON i.id = w.work_item_id
        WHERE w.work_item_id = ${f.item.id} AND w.reason = 'waiting_customer'
          AND r.reason = 'resolved'
      `);
        expect(boundary.rows[0]?.exact).toBe(true);
        expect((await f.cache()).resolution?.state).toBe("met");
        expect((await f.sla()).consumedMinutes).toBe(100);
        await elapse(f, 30);
        await f.move("waiting");
        expect(await f.sla()).toMatchObject({
          state: "at_risk",
          consumedMinutes: 100,
        });
      } finally {
        await db.execute(
          sql`DROP TRIGGER IF EXISTS item6_test_completion_clock ON work_item`,
        );
        await db.execute(sql`DROP FUNCTION item6_test_completion_clock()`);
      }
    },
  );

  it.each(["later open", "later closed", "last microsecond"])(
    "preserves the completion cutoff with %s resolution history",
    async (scenario) => {
      const f = await fixture(100);
      const micros = scenario === "last microsecond" ? 999 : 123;
      await db.execute(sql`UPDATE work_item SET sla_started_at =
        date_trunc('milliseconds', clock_timestamp()) - interval '110 minutes'
          + ${micros} * interval '1 microsecond' WHERE id = ${f.item.id}`);
      await db.execute(sql`INSERT INTO sla_pause (work_item_id, metric, started_at, ended_at, reason)
        SELECT id, 'resolution', sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes'
          + CASE WHEN ${scenario} = 'later open' THEN interval '1 minute' ELSE interval '0' END,
          CASE WHEN ${scenario} = 'later open' THEN NULL ELSE
            sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes' END, 'waiting_customer'
        FROM work_item WHERE id = ${f.item.id}`);
      if (scenario === "later closed")
        await db.execute(sql`INSERT INTO sla_pause (work_item_id, metric, started_at, ended_at, reason)
          SELECT id, 'resolution', sla_started_at AT TIME ZONE 'UTC' + interval '160 minutes 45 milliseconds',
            sla_started_at AT TIME ZONE 'UTC' + interval '160 minutes 45 milliseconds', 'waiting_customer'
          FROM work_item WHERE id = ${f.item.id}`);
      await db.execute(sql`CREATE FUNCTION item6_test_completion_clock() RETURNS trigger AS $$
        BEGIN NEW.resolved_at := NEW.sla_started_at + interval '100 minutes'; RETURN NEW; END
        $$ LANGUAGE plpgsql`);
      try {
        await db.execute(sql`CREATE TRIGGER item6_test_completion_clock BEFORE UPDATE OF resolved_at ON work_item
          FOR EACH ROW WHEN (OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL)
          EXECUTE FUNCTION item6_test_completion_clock()`);
        await f.move("done");
        const exact = await db.execute<{
          cutoff: boolean;
          boundary: boolean;
        }>(sql`
          SELECT i.resolved_at = i.sla_started_at + interval '100 minutes' AS cutoff,
            r.started_at = (i.resolved_at AT TIME ZONE 'UTC') +
              CASE WHEN ${scenario} = 'last microsecond' THEN interval '-1 microsecond'
                WHEN ${scenario} = 'later closed' THEN interval '1 microsecond'
                ELSE interval '0' END AS boundary
          FROM work_item i JOIN sla_pause r ON r.work_item_id = i.id
          WHERE i.id = ${f.item.id} AND r.metric = 'resolution' AND r.reason = 'resolved'`);
        expect(exact.rows[0]).toEqual({ cutoff: true, boundary: true });
        if (scenario === "later open") {
          const closedWait = await db.execute<{ zero: boolean }>(sql`
            SELECT bool_and(ended_at = started_at) AS zero FROM sla_pause
            WHERE work_item_id = ${f.item.id} AND metric = 'resolution'
              AND reason = 'waiting_customer'`);
          expect(closedWait.rows[0]?.zero).toBe(true);
        }
        expect(await f.sla()).toMatchObject({
          state: "met",
          consumedMinutes: 100,
        });
        await elapse(f, 30);
        await f.move("waiting");
        for (const metric of ["first_response", "resolution"]) {
          expect(await f.sla(metric)).toMatchObject({
            state: "at_risk",
            consumedMinutes: 100,
          });
        }
      } finally {
        await db.execute(
          sql`DROP TRIGGER IF EXISTS item6_test_completion_clock ON work_item`,
        );
        await db.execute(sql`DROP FUNCTION item6_test_completion_clock()`);
      }
    },
  );

  it("keeps a finite closed collision inside the cutoff millisecond with no false breach on reopen", async () => {
    const f = await fixture(100);
    await db.execute(sql`UPDATE work_item SET sla_started_at =
      date_trunc('milliseconds', clock_timestamp()) - interval '110 minutes'
        + 998 * interval '1 microsecond' WHERE id = ${f.item.id}`);
    await db.execute(sql`INSERT INTO sla_pause (work_item_id, metric, started_at, ended_at, reason)
      SELECT id, 'resolution', sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes',
        sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes 1 microsecond', 'resolved'
      FROM work_item WHERE id = ${f.item.id}`);
    await db.execute(sql`INSERT INTO sla_pause (work_item_id, metric, started_at, ended_at, reason)
      SELECT id, 'resolution', sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes 1 microsecond',
        sla_started_at AT TIME ZONE 'UTC' + interval '100 minutes 1 microsecond', 'waiting_customer'
      FROM work_item WHERE id = ${f.item.id}`);
    await db.execute(sql`CREATE FUNCTION item6_test_completion_clock() RETURNS trigger AS $$
      BEGIN NEW.resolved_at := NEW.sla_started_at + interval '100 minutes'; RETURN NEW; END
      $$ LANGUAGE plpgsql`);
    try {
      await db.execute(sql`CREATE TRIGGER item6_test_completion_clock BEFORE UPDATE OF resolved_at ON work_item
        FOR EACH ROW WHEN (OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL)
        EXECUTE FUNCTION item6_test_completion_clock()`);
      await f.move("done");
      const exact = await db.execute<{ cutoff: boolean; boundary: boolean }>(
        sql`
        SELECT i.resolved_at = i.sla_started_at + interval '100 minutes' AS cutoff,
          r.started_at = (i.resolved_at AT TIME ZONE 'UTC') - interval '1 microsecond' AS boundary
        FROM work_item i JOIN sla_pause r ON r.work_item_id = i.id
        WHERE i.id = ${f.item.id} AND r.metric = 'resolution' AND r.reason = 'resolved'
          AND r.ended_at IS NULL`,
      );
      expect(exact.rows[0]).toEqual({ cutoff: true, boundary: true });
      expect(await f.sla()).toMatchObject({
        state: "met",
        consumedMinutes: 100,
      });
      await elapse(f, 30);
      await f.move("waiting");
      expect((await scanSla()).degraded).toBe(false);
      for (const metric of ["first_response", "resolution"]) {
        expect(await f.sla(metric)).toMatchObject({
          state: "at_risk",
          consumedMinutes: 100,
        });
      }
      expect(
        (await slaEvents()).filter((kind) => kind.startsWith("sla.breached")),
      ).toEqual([]);
    } finally {
      await db.execute(
        sql`DROP TRIGGER IF EXISTS item6_test_completion_clock ON work_item`,
      );
      await db.execute(sql`DROP FUNCTION item6_test_completion_clock()`);
    }
  });

  it("retains a breached first-response deadline in the breach analysis facts after completion", async () => {
    const f = await fixture(130);
    await f.move("done");
    const dueAt = (await f.cache()).first_response?.dueAt;
    expect((await f.cache()).first_response).toMatchObject({
      state: "breached",
      dueAt: expect.any(Date),
    });
    const facts = await liveFactRows(
      "sla_due_outcome",
      f.owner.workspace.id,
      new Date((dueAt as Date).getTime() - 1),
      new Date((dueAt as Date).getTime() + 1),
    );
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dimensions: expect.objectContaining({
            metric: "first_response",
            state: "breached",
          }),
          measures: expect.objectContaining({ count: 1 }),
        }),
      ]),
    );
  });

  it("reads item facts and pauses from the same snapshot even across completion", async () => {
    const f = await fixture(20);
    await db
      .update(schema.workItemTable)
      .set({ firstResponseAt: ago(10) })
      .where(eq(schema.workItemTable.id, f.item.id));
    const stale = await f.row();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      const before = await readStaffSlaFacts(
        tx,
        f.item.key,
        f.owner.workspace.id,
      );
      await f.move("done");
      const stillBefore = await readStaffSlaFacts(
        tx,
        f.item.key,
        f.owner.workspace.id,
      );
      expect(before?.resolvedAt).toBeNull();
      expect(stillBefore?.resolvedAt).toBeNull();
      expect(stillBefore?.pauses).toEqual([]);
    });
    const after = await readStaffSlaFacts(db, f.item.key, f.owner.workspace.id);
    expect(after?.resolvedAt).not.toBeNull();
    expect(
      after?.pauses.filter((pause) => pause.reason === "resolved"),
    ).toHaveLength(2);
    expect((await loadWorkItemRowSla(db, [stale])).get(f.item.id)?.state).toBe(
      "met",
    );
  });

  it("serializes reopening against an SLA scan without a stale settled cache", async () => {
    const f = await fixture(20);
    await f.move("done");
    await Promise.all([f.move("open"), scanWorkItemSla(f.item.id)]);
    expect((await f.row()).resolvedAt).toBeNull();
    expect(["ok", undefined]).toContain((await f.cache()).resolution?.state);
    await scanWorkItemSla(f.item.id);
    expect((await f.cache()).resolution?.state).toBe("ok");
  });

  it("starts the resolved pause at resolved_at when only a later row exists", async () => {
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
    const exact = await db.execute<{ rows: number; exact: boolean }>(sql`
      SELECT count(*)::int AS rows, bool_and(r.started_at = i.resolved_at) AS exact
      FROM sla_pause r JOIN work_item i ON i.id = r.work_item_id
      WHERE r.work_item_id = ${f.item.id} AND r.reason = 'resolved'
    `);
    expect(exact.rows[0]).toEqual({ rows: 2, exact: true });
    await f.move("open");
    const resolved = (await f.pauses()).find(
      (row) => row.reason === "resolved",
    );
    expect(resolved?.endedAt?.getTime()).toBeLessThan(later.getTime());
    expect((await f.sla()).consumedMinutes).toBeCloseTo(20, 0);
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
