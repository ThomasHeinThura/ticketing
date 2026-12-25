import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIanaTimeZone } from "@taskdesk/domain";
import { can } from "@taskdesk/permissions";
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { findInstanceTimezone } from "../instance/settings/repository";
import type { AuthenticatedApiKey } from "../permissions/resolve-request-identity";
import { resolveAuthSecret } from "../utils/require-auth-secret";
import { resolveWorkItemSearchAccess } from "./search/repository";

export function validateTimelineRange(from: string, to: string) {
  const start = new Date(`${from}T00:00:00.000Z`);
  const endDay = new Date(`${to}T00:00:00.000Z`);
  const end = new Date(`${to}T23:59:59.999Z`);
  const monthDistance =
    (endDay.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    endDay.getUTCMonth() -
    start.getUTCMonth();
  const finalDay = new Date(
    Date.UTC(endDay.getUTCFullYear(), endDay.getUTCMonth() + 1, 0),
  ).getUTCDate();
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(from) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(to) ||
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    start.toISOString().slice(0, 10) !== from ||
    end.toISOString().slice(0, 10) !== to ||
    start > end ||
    monthDistance > 36 ||
    (monthDistance === 36 &&
      endDay.getUTCDate() > Math.min(start.getUTCDate(), finalDay))
  ) {
    throw new HTTPException(400, {
      message: "Timeline range must be valid and no wider than 36 months",
    });
  }
  return { start, end };
}

function queryHash(input: {
  workspaceId: string;
  userId: string;
  from: string;
  to: string;
  limit: number;
  includeUndated: boolean;
  timeZone: string;
}) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function encodeTimelineCursor(
  hash: string,
  sortDate: string | null,
  id: string,
) {
  const secret = resolveAuthSecret(process.env.TASKDESK_AUTH_SECRET);
  if (!secret.ok)
    throw new HTTPException(500, {
      message: "Timeline cursor signing is unavailable",
    });
  const payload = { hash, sortDate, id };
  const signature = createHmac("sha256", secret.secret)
    .update(`${hash}\0${sortDate === null ? "N" : `D:${sortDate}`}\0${id}`)
    .digest("hex");
  return Buffer.from(
    JSON.stringify({ ...payload, signature }),
    "utf8",
  ).toString("base64url");
}

export function decodeTimelineCursor(
  cursor: string,
  hash: string,
  includeUndated = false,
) {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      Buffer.from(raw, "utf8").toString("base64url") !== cursor ||
      value.hash !== hash ||
      !(value.sortDate === null || typeof value.sortDate === "string") ||
      (value.sortDate === null && !includeUndated) ||
      (typeof value.sortDate === "string" &&
        (!/^\d{4}-\d{2}-\d{2}$/u.test(value.sortDate) ||
          new Date(`${value.sortDate}T00:00:00.000Z`)
            .toISOString()
            .slice(0, 10) !== value.sortDate)) ||
      typeof value.id !== "string" ||
      !value.id ||
      value.id.length > 64 ||
      typeof value.signature !== "string" ||
      !/^[a-f0-9]{64}$/u.test(value.signature)
    )
      throw new Error("cursor");
    const secret = resolveAuthSecret(process.env.TASKDESK_AUTH_SECRET);
    if (!secret.ok)
      throw new HTTPException(500, {
        message: "Timeline cursor signing is unavailable",
      });
    const expected = createHmac("sha256", secret.secret)
      .update(
        `${hash}\0${value.sortDate === null ? "N" : `D:${value.sortDate}`}\0${value.id}`,
      )
      .digest();
    const supplied = Buffer.from(value.signature, "hex");
    if (!timingSafeEqual(expected, supplied)) throw new Error("signature");
    return { sortDate: value.sortDate as string | null, id: value.id };
  } catch (error) {
    if (error instanceof HTTPException && error.status === 500) throw error;
    throw new HTTPException(400, {
      message: "Timeline cursor is malformed or does not match this query",
    });
  }
}

export async function getWorkspaceTimeline(input: {
  userId: string;
  apiKey?: AuthenticatedApiKey;
  impersonatedBy?: string | null;
  workspaceId: string;
  reachableProjectIds: readonly string[];
  from: string;
  to: string;
  limit: number;
  cursor?: string;
  includeUndated: boolean;
}) {
  const { start, end } = validateTimelineRange(input.from, input.to);
  const configuredZone = await findInstanceTimezone();
  const timeZone = isIanaTimeZone(configuredZone) ? configuredZone : "UTC";
  const access = await resolveWorkItemSearchAccess({
    userId: input.userId,
    apiKey: input.apiKey,
    impersonatedBy: input.impersonatedBy,
    workspaceId: input.workspaceId,
    projectScopeIds: input.reachableProjectIds,
    query: { entity: "work_item" },
  });
  // Rows and milestones carry project names, so work_item:read alone is not enough.
  const projectIds = access.sortProjects
    .filter((project) =>
      can(access.identity, "project:read", "project", {
        ...project,
        workspaceId: input.workspaceId,
      }),
    )
    .map((project) => project.projectId);
  const hash = queryHash({
    workspaceId: input.workspaceId,
    userId: input.userId,
    from: input.from,
    to: input.to,
    limit: input.limit,
    includeUndated: input.includeUndated,
    timeZone,
  });
  const cursor = input.cursor
    ? decodeTimelineCursor(input.cursor, hash, input.includeUndated)
    : undefined;
  const w = schema.workItemTable;
  const p = schema.projectTable;
  const s = schema.stateTable;
  const st = schema.stateTemplateTable;
  const assignee = schema.personTable;
  const live = and(
    eq(w.workspaceId, input.workspaceId),
    inArray(w.projectId, projectIds.length ? projectIds : [""]),
    isNull(w.deletedAt),
    isNull(w.archivedAt),
    isNull(p.deletedAt),
    isNull(p.archivedAt),
  );
  const startDay = sql`${w.startDate}::date`;
  const dueDay = sql`CASE WHEN ${w.dueDate} IS NULL THEN NULL WHEN ${w.dueDate}::time = TIME '00:00:00' THEN ${w.dueDate}::date ELSE ((${w.dueDate} AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone})::date END`;
  // A west-of-UTC due time can fall on the local day before the start day.
  const effStart = sql`least(${startDay}, ${dueDay})`;
  const effEnd = sql`greatest(${startDay}, ${dueDay})`;
  const sortDateExpr = effStart;
  const sortDate = sql<string | null>`to_char(${effStart}, 'YYYY-MM-DD')`;
  const overlaps = and(
    sql`${effStart} <= ${input.to}::date`,
    sql`${effEnd} >= ${input.from}::date`,
  );
  const dateMatch = input.includeUndated
    ? or(overlaps, and(isNull(w.startDate), isNull(w.dueDate)))
    : and(sql`${effStart} IS NOT NULL`, overlaps);
  const pageConditions = [live, dateMatch];
  if (cursor) {
    pageConditions.push(
      cursor.sortDate === null
        ? sql`${sortDateExpr} IS NULL AND ${w.id} > ${cursor.id}`
        : input.includeUndated
          ? sql`(${sortDateExpr} IS NULL OR ${sortDateExpr} > ${cursor.sortDate}::date OR (${sortDateExpr} = ${cursor.sortDate}::date AND ${w.id} > ${cursor.id}))`
          : sql`(${sortDateExpr}, ${w.id}) > (${cursor.sortDate}::date, ${cursor.id})`,
    );
  }
  // `limit` caps the whole response: milestones take at most half of the first page and work
  // items fill the rest, continuing through the cursor.
  const milestoneLimit = Math.floor(input.limit / 2);
  const m = schema.milestoneTable;
  const milestoneRows =
    projectIds.length && !cursor
      ? await db
          .select({
            id: m.id,
            projectId: m.projectId,
            projectKey: p.slug,
            projectName: p.name,
            name: m.name,
            date: m.date,
          })
          .from(m)
          .innerJoin(p, eq(p.id, m.projectId))
          .where(
            and(
              eq(p.workspaceId, input.workspaceId),
              inArray(p.id, projectIds),
              isNull(p.archivedAt),
              isNull(p.deletedAt),
              gte(m.date, start),
              lte(m.date, end),
            ),
          )
          // Nearest to today first, so a capped response keeps the milestones people act on.
          .orderBy(
            sql`abs(extract(epoch from ${m.date} - ${new Date().toISOString()}::timestamp))`,
            asc(m.id),
          )
          .limit(milestoneLimit + 1)
      : [];
  const milestones = milestoneRows
    .slice(0, milestoneLimit)
    .sort(
      (a, b) => a.date.getTime() - b.date.getTime() || (a.id < b.id ? -1 : 1),
    );
  const itemLimit = input.limit - milestones.length;
  const rows = await db
    .select({
      id: w.id,
      key: w.key,
      title: w.title,
      projectId: p.id,
      projectKey: p.slug,
      projectName: p.name,
      stateId: s.id,
      stateGroup: st.group,
      stateColor: st.colour,
      startDate: w.startDate,
      dueDate: w.dueDate,
      assigneeId: w.assigneeId,
      assigneeName: assignee.displayName,
      sortDate,
    })
    .from(w)
    .innerJoin(p, eq(p.id, w.projectId))
    .innerJoin(s, and(eq(s.id, w.stateId), isNull(s.archivedAt)))
    .innerJoin(
      st,
      and(
        eq(st.id, s.stateTemplateId),
        isNull(st.archivedAt),
        isNull(st.deletedAt),
      ),
    )
    .leftJoin(assignee, eq(assignee.id, w.assigneeId))
    .where(and(...pageConditions))
    .orderBy(sql`${asc(sortDateExpr)} NULLS LAST`, asc(w.id))
    .limit(itemLimit + 1);
  const hasMore = rows.length > itemLimit;
  const data = rows
    .slice(0, itemLimit)
    .map(({ sortDate: _sortDate, ...row }) => row);
  const countRows = await db
    .select({
      outside: sql<number>`count(*) filter (where ${effStart} is not null and not (${effStart} <= ${input.to}::date and ${effEnd} >= ${input.from}::date))::int`,
      undated: sql<number>`count(*) filter (where ${w.startDate} is null and ${w.dueDate} is null)::int`,
    })
    .from(w)
    .innerJoin(p, eq(p.id, w.projectId))
    .innerJoin(s, and(eq(s.id, w.stateId), isNull(s.archivedAt)))
    .innerJoin(
      st,
      and(
        eq(st.id, s.stateTemplateId),
        isNull(st.archivedAt),
        isNull(st.deletedAt),
      ),
    )
    .where(live);
  const last = rows[itemLimit - 1];
  return {
    items: data,
    milestones,
    milestonesTruncated: milestoneRows.length > milestoneLimit,
    nextCursor:
      hasMore && last
        ? encodeTimelineCursor(hash, last.sortDate, last.id)
        : null,
    outsideRangeCount: countRows[0]?.outside ?? 0,
    undatedCount: countRows[0]?.undated ?? 0,
  };
}
