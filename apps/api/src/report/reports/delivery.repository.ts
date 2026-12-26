import { sql } from "drizzle-orm";
import {
  effectiveCreatedAtSql,
  itemFrom,
  OPEN,
  selectRows,
  tsn,
} from "../context";
import {
  AGE_BUCKETS,
  bucketCounts,
  bucketOf,
  classifyDurationMs,
  countValue,
  DAY_MS,
  DURATION_BUCKETS,
  ratePercent,
  trendOf,
  utc,
} from "../logic";
import { loadDaily, loadFactRows } from "../snapshot.repository";
import type { ReportDefinition, Row } from "../types";
import {
  col,
  countOutside,
  emptyBody,
  itemsOf,
  MIN,
  textArray,
  weekAxis,
  weekKey,
} from "./shared";

const DONE = sql`st."group" = 'completed'`;

function resolvedIn(from: Date, to: Date) {
  return sql`w.resolved_at >= ${tsn(from)} AND w.resolved_at < ${tsn(to)}`;
}

const throughput: ReportDefinition = {
  key: "throughput",
  category: "delivery",
  title: "Throughput",
  async compute(ctx) {
    // RP-9: closed days come from the stored snapshots, the current day is live.
    const [currentDaily, previousDaily, createdFacts] = await Promise.all([
      loadDaily(ctx, "throughput", ctx.window.from, ctx.window.to),
      loadDaily(ctx, "throughput", ctx.previous.from, ctx.window.from),
      loadFactRows(ctx, "item_created", ctx.window.from, ctx.window.to),
    ]);
    const weeks = weekAxis(ctx);
    const perWeek = new Map<string, number>();
    let current = 0;
    const before = previousDaily.reduce((sum, row) => sum + row.a, 0);
    for (const row of currentDaily) {
      const at = new Date(`${row.day}T00:00:00.000Z`);
      current += row.a;
      const key = weekKey(at);
      perWeek.set(key, (perWeek.get(key) ?? 0) + row.a);
    }
    const raisedPerWeek = new Map<string, number>();
    let raised = 0;
    for (const fact of createdFacts) {
      const count = fact.measures.count ?? 0;
      raised += count;
      const key = weekKey(new Date(`${fact.day}T00:00:00.000Z`));
      raisedPerWeek.set(key, (raisedPerWeek.get(key) ?? 0) + count);
    }
    return emptyBody({
      metrics: [
        {
          key: "completed",
          label: "Items completed",
          unit: "count",
          ...countValue(current),
          trend: trendOf(countValue(current), countValue(before), 1),
        },
        {
          key: "weekly_avg",
          label: "Weekly average",
          unit: "count",
          ...countValue(
            Math.round(((current * 7) / ctx.window.days) * 10) / 10,
          ),
        },
        {
          key: "raised",
          label: "Raised",
          unit: "count",
          ...countValue(raised),
        },
        {
          key: "net_flow",
          label: "Net flow",
          unit: "count",
          value: raised - current,
          n: raised + current,
          needed: 0,
        },
      ],
      chart:
        current > 0 || raised > 0
          ? {
              type: "bar",
              display: "grouped",
              unit: "count",
              categories: weeks,
              series: [
                {
                  key: "completed",
                  label: "Completed",
                  values: weeks.map((week) => perWeek.get(week) ?? 0),
                },
                {
                  key: "raised",
                  label: "Raised",
                  values: weeks.map((week) => raisedPerWeek.get(week) ?? 0),
                },
              ],
            }
          : null,
      columns: [
        col("week", "Week starting", "date"),
        col("completed", "Completed", "number"),
        col("raised", "Raised", "number"),
      ],
      rows: weeks.map((week) => ({
        week,
        completed: perWeek.get(week) ?? 0,
        raised: raisedPerWeek.get(week) ?? 0,
        _drill: week,
      })),
      population: current + raised,
      outsideWindow: await countOutside(ctx, "resolved_at", DONE),
      drill: true,
    });
  },
  drillItems: (ctx, handle, limit) => {
    // `raised[:week]` lists the items the Raised column counted (effective creation date);
    // `completed[:week]` or a bare week lists the completed ones.
    const [kind, week] = /^(raised|completed)(?::(.+))?$/.test(handle ?? "")
      ? (handle as string).split(":")
      : ["completed", handle];
    // The first and last week are partial: clamp the row's week to the window so the drill
    // lists exactly the items the row counted.
    const weekFrom = week ? new Date(`${week}T00:00:00.000Z`) : null;
    const from =
      weekFrom && weekFrom > ctx.window.from ? weekFrom : ctx.window.from;
    const weekTo = weekFrom ? new Date(weekFrom.getTime() + 7 * DAY_MS) : null;
    const to = weekTo && weekTo < ctx.window.to ? weekTo : ctx.window.to;
    if (kind === "raised")
      return itemsOf(
        ctx,
        sql`${effectiveCreatedAtSql()} >= ${tsn(from)} AND ${effectiveCreatedAtSql()} < ${tsn(to)}`,
        limit,
        sql`w.created_at DESC`,
      );
    return itemsOf(
      ctx,
      sql`${DONE} AND ${resolvedIn(from, to)}`,
      limit,
      sql`w.resolved_at DESC`,
    );
  },
};

const workMix: ReportDefinition = {
  key: "work_mix",
  category: "delivery",
  title: "Work mix",
  async compute(ctx) {
    const facts = await loadFactRows(
      ctx,
      "item_created",
      ctx.window.from,
      ctx.window.to,
    );
    const typeIds = [
      ...new Set(
        facts
          .map((fact) => fact.dimensions.typeId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const typeNames = typeIds.length
      ? await selectRows<{ id: string; name: string; key: string }>(
          sql`SELECT id,name,key FROM work_item_type WHERE id = ANY(${textArray(typeIds)})`,
        )
      : [];
    const nameCounts = new Map<string, number>();
    for (const row of typeNames)
      nameCounts.set(row.name, (nameCounts.get(row.name) ?? 0) + 1);
    const nameById = new Map(
      typeNames.map((row) => [
        row.id,
        (nameCounts.get(row.name) ?? 0) > 1
          ? `${row.name} (${row.key})`
          : row.name,
      ]),
    );
    const grouped = new Map<
      string,
      {
        type_id: string | null;
        type: string;
        priority: string | null;
        n: number;
      }
    >();
    for (const fact of facts) {
      const typeId = fact.dimensions.typeId;
      const type = typeId ? (nameById.get(typeId) ?? "(no type)") : "(no type)";
      const priority = fact.dimensions.priority;
      const key = `${typeId ?? ""}|${priority ?? ""}`;
      const row = grouped.get(key) ?? {
        type_id: typeId ?? null,
        type,
        priority: priority ?? null,
        n: 0,
      };
      row.n += fact.measures.count ?? 0;
      grouped.set(key, row);
    }
    const rows = [...grouped.values()];
    const priorities = ["urgent", "high", "medium", "low", "none"];
    const byType = new Map<
      string,
      { id: string | null; type: string; counts: Record<string, number> }
    >();
    for (const row of rows) {
      const entry = byType.get(row.type_id ?? "") ?? {
        id: row.type_id,
        type: row.type,
        counts: {},
      };
      const key = row.priority ?? "none";
      entry.counts[key] = (entry.counts[key] ?? 0) + row.n;
      byType.set(row.type_id ?? "", entry);
    }
    const table: Row[] = [...byType.entries()]
      .map(([, entry]) => {
        const total = Object.values(entry.counts).reduce((a, b) => a + b, 0);
        const row: Row = {
          type: entry.type,
          total,
          _drill: entry.id ?? "none",
        };
        for (const priority of priorities)
          row[priority] = entry.counts[priority] ?? 0;
        return row;
      })
      .sort(
        (a, b) =>
          Number(b.total) - Number(a.total) ||
          String(a.type).localeCompare(String(b.type)) ||
          String(a._drill).localeCompare(String(b._drill)),
      );
    const total = table.reduce((sum, row) => sum + Number(row.total), 0);
    return emptyBody({
      metrics: [
        {
          key: "created",
          label: "Items raised",
          unit: "count",
          ...countValue(total),
        },
      ],
      chart:
        total > 0
          ? {
              type: "bar",
              display: "stacked",
              unit: "count",
              categories: table.slice(0, 12).map((row) => String(row.type)),
              series: priorities.map((priority) => ({
                key: priority,
                label: priority,
                values: table
                  .slice(0, 12)
                  .map((row) => Number(row[priority] ?? 0)),
              })),
            }
          : null,
      columns: [
        col("type", "Type"),
        col("total", "Total", "number"),
        ...priorities.map((priority) => col(priority, priority, "number")),
      ],
      rows: table,
      population: total,
      outsideWindow: await countOutside(ctx, "created_at"),
      drill: true,
    });
  },
  drillItems: (ctx, handle, limit) =>
    itemsOf(
      ctx,
      sql`${effectiveCreatedAtSql()} >= ${tsn(ctx.window.from)} AND ${effectiveCreatedAtSql()} < ${tsn(ctx.window.to)}
        AND ${handle ? (handle === "none" ? sql`w.type_id IS NULL` : sql`w.type_id = ${handle}`) : sql`true`}`,
      limit,
      sql`w.created_at DESC`,
    ),
};

const cycleTime: ReportDefinition = {
  key: "cycle_time",
  category: "delivery",
  title: "Cycle time",
  async compute(ctx) {
    const facts = await loadFactRows(
      ctx,
      "item_resolved",
      ctx.window.from,
      ctx.window.to,
    );
    const totals = facts.reduce(
      (sum, fact) => {
        for (const [key, value] of Object.entries(fact.measures))
          sum[key] = (sum[key] ?? 0) + value;
        return sum;
      },
      {} as Record<string, number>,
    );
    const resolved = totals.validDuration ?? 0;
    const invalidDuration = totals.invalidDuration ?? 0;
    const buckets = DURATION_BUCKETS.map((bucket) => ({
      ...bucket,
      count: totals[bucket.key] ?? 0,
    }));
    const within7 = (totals.lt1 ?? 0) + (totals.d1_2 ?? 0) + (totals.d3_7 ?? 0);
    return emptyBody({
      metrics: [
        {
          key: "resolved",
          label: "Items resolved",
          unit: "count",
          ...countValue(resolved),
        },
        {
          key: "within_week",
          label: "Resolved within 7 days",
          unit: "percent",
          ...ratePercent(within7, resolved, MIN),
        },
      ],
      chart:
        resolved > 0
          ? {
              type: "bar",
              unit: "count",
              categories: buckets.map((bucket) => bucket.label),
              series: [
                {
                  key: "items",
                  label: "Items",
                  values: buckets.map((bucket) => bucket.count),
                },
              ],
            }
          : null,
      columns: [
        col("bucket", "Created to resolved", "bucket"),
        col("items", "Items", "number"),
      ],
      rows: buckets.map((bucket) => ({
        bucket: bucket.label,
        items: bucket.count,
        _drill: bucket.key,
      })),
      population: resolved,
      excluded:
        invalidDuration > 0
          ? { count: invalidDuration, reason: "invalid_duration_order" }
          : null,
      outsideWindow: await countOutside(ctx, "resolved_at", DONE),
      drill: true,
    });
  },
  drillItems: async (ctx, handle, limit) => {
    const items = await selectRows<{
      key: string;
      d: Date;
      c: Date;
    }>(sql`SELECT w.key, w.resolved_at AS d, ${effectiveCreatedAtSql()} AS c
      ${itemFrom(ctx)} AND ${DONE} AND ${resolvedIn(ctx.window.from, ctx.window.to)}`);
    const keys = items
      .filter((row) => {
        const duration = classifyDurationMs(
          utc(row.d).getTime(),
          utc(row.c).getTime(),
        );
        return (
          duration !== null &&
          (!handle || bucketOf(duration, DURATION_BUCKETS).key === handle)
        );
      })
      .map((row) => row.key)
      .slice(0, limit);
    if (keys.length === 0) return [];
    return itemsOf(ctx, sql`w.key = ANY(${textArray(keys)})`, limit);
  },
};

const ageing: ReportDefinition = {
  key: "ageing",
  category: "delivery",
  title: "Ageing",
  live: true,
  async compute(ctx) {
    const rows = await selectRows<{
      created_at: string | Date;
    }>(sql`SELECT ${effectiveCreatedAtSql()} AS created_at
      ${itemFrom(ctx)} AND ${OPEN}`);
    const now = ctx.now.getTime();
    const buckets = bucketCounts(
      rows.map((row) => now - utc(row.created_at).getTime()),
      AGE_BUCKETS,
    );
    const over30 = buckets
      .filter((bucket) => ["d31_60", "d61_90", "gt90"].includes(bucket.key))
      .reduce((sum, bucket) => sum + bucket.count, 0);
    return emptyBody({
      metrics: [
        {
          key: "open",
          label: "Open items",
          unit: "count",
          ...countValue(rows.length),
        },
        {
          key: "over_30",
          label: "Older than 30 days",
          unit: "count",
          ...countValue(over30),
        },
      ],
      chart:
        rows.length > 0
          ? {
              type: "bar",
              unit: "count",
              categories: buckets.map((bucket) => bucket.label),
              series: [
                {
                  key: "open",
                  label: "Open items",
                  values: buckets.map((bucket) => bucket.count),
                },
              ],
            }
          : null,
      columns: [
        col("bucket", "Age", "bucket"),
        col("items", "Open items", "number"),
      ],
      rows: buckets.map((bucket) => ({
        bucket: bucket.label,
        items: bucket.count,
        _drill: bucket.key,
      })),
      population: rows.length,
      drill: true,
    });
  },
  drillItems: async (ctx, handle, limit) => {
    const rows = await selectRows<{
      key: string;
      created_at: string | Date;
    }>(sql`SELECT w.key, ${effectiveCreatedAtSql()} AS created_at
      ${itemFrom(ctx)} AND ${OPEN}`);
    const now = ctx.now.getTime();
    const keys = rows
      .filter(
        (row) =>
          !handle ||
          bucketOf(now - utc(row.created_at).getTime(), AGE_BUCKETS).key ===
            handle,
      )
      .map((row) => row.key)
      .slice(0, limit);
    if (keys.length === 0) return [];
    return itemsOf(
      ctx,
      sql`w.key = ANY(${textArray(keys)})`,
      limit,
      sql`w.created_at ASC`,
    );
  },
};

const flow: ReportDefinition = {
  key: "flow",
  category: "delivery",
  title: "Flow",
  live: true,
  async compute(ctx) {
    // Time in the current state: since the last transition into it, or since creation.
    const rows = await selectRows<{
      state_id: string;
      state: string;
      since: string | Date;
    }>(sql`SELECT w.state_id, st.name AS state,
        COALESCE(
          (SELECT max(a.created_at) FROM activity a
            WHERE a.work_item_id = w.id AND a.verb = 'transitioned'),
          ${effectiveCreatedAtSql()}) AS since
      ${itemFrom(ctx)} AND ${OPEN}`);
    const now = ctx.now.getTime();
    const byState = new Map<string, { id: string; ages: number[] }>();
    for (const row of rows) {
      const entry = byState.get(row.state) ?? { id: row.state_id, ages: [] };
      entry.ages.push(now - utc(row.since).getTime());
      byState.set(row.state, entry);
    }
    const table = [...byState.entries()]
      .map(([state, entry]) => {
        const counts = bucketCounts(entry.ages, [
          { key: "w1", label: "7 days or less", maxDays: 8 },
          { key: "m1", label: "8-30 days", maxDays: 31 },
          { key: "over", label: "Over 30 days", maxDays: null },
        ]);
        const oldest = entry.ages.reduce(
          (a, b) => Math.max(a, b),
          Number.NEGATIVE_INFINITY,
        );
        return {
          oldest,
          row: {
            state,
            items: entry.ages.length,
            w1: counts[0]?.count ?? 0,
            m1: counts[1]?.count ?? 0,
            over: counts[2]?.count ?? 0,
            oldest: Math.floor(oldest / DAY_MS),
            _drill: entry.id,
          } as Row,
        };
      })
      // Where items sit longest: the state holding the oldest item leads.
      .sort((a, b) => b.oldest - a.oldest)
      .map((entry) => entry.row);
    return emptyBody({
      metrics: [
        {
          key: "open",
          label: "Open items",
          unit: "count",
          ...countValue(rows.length),
        },
      ],
      chart:
        rows.length > 0
          ? {
              type: "bar",
              display: "stacked",
              unit: "count",
              categories: table.map((row) => String(row.state)),
              series: [
                {
                  key: "w1",
                  label: "7 days or less",
                  values: table.map((row) => Number(row.w1)),
                },
                {
                  key: "m1",
                  label: "8-30 days",
                  values: table.map((row) => Number(row.m1)),
                },
                {
                  key: "over",
                  label: "Over 30 days",
                  values: table.map((row) => Number(row.over)),
                },
              ],
            }
          : null,
      columns: [
        col("state", "State"),
        col("items", "Open items", "number"),
        col("w1", "7 days or less", "number"),
        col("m1", "8-30 days", "number"),
        col("over", "Over 30 days", "number"),
        col("oldest", "Oldest (days)", "days"),
      ],
      rows: table,
      population: rows.length,
      drill: true,
    });
  },
  drillItems: (ctx, handle, limit) =>
    itemsOf(
      ctx,
      sql`${OPEN} AND ${handle ? sql`w.state_id = ${handle}` : sql`true`}`,
      limit,
      sql`w.updated_at ASC`,
    ),
};

export const deliveryReports: ReportDefinition[] = [
  throughput,
  workMix,
  cycleTime,
  ageing,
  flow,
];
