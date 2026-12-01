import { HTTPException } from "hono/http-exception";
import {
  countPortalWorkByStatus,
  listPortalWork,
  type PortalWorkRow,
} from "../intake/portal-cases";
import { PORTAL_CUSTOMER_STATUSES } from "../intake/portal-status";
import type { PortalViewer } from "../intake/repository";
import {
  PORTAL_WORK_BOARD_COLUMN_LIMIT,
  PORTAL_WORK_PAGE_DEFAULT,
  type PortalWorkCard,
  type PortalWorkQuery,
  type PortalWorkResponse,
  portalWorkCardSchema,
  portalWorkResponseSchema,
} from "./portal-work-schema";

/**
 * The customer's Work tab for one project (`GET /api/portal/projects/{key}/work`): the items the
 * viewer may read through the case list's own reach rule (`CP-16`), as fixed-field cards. The
 * caller has already resolved `projectKey` through the project reach rules, so another
 * organisation's, archived, portal-off or unknown project never gets here (`CP-2`).
 */

function toCard(row: PortalWorkRow): PortalWorkCard {
  return portalWorkCardSchema.parse({
    ref: row.ref,
    source: row.source,
    title: row.title,
    status: row.status,
    priority: row.priority,
    typeName: row.typeName,
    startDate: row.startDate,
    dueDate: row.dueDate,
    updatedAt: row.updatedAt,
    createdBy: { name: row.createdByName, isYou: row.isYou },
    raisedBySupport: row.raisedBySupport,
  });
}

export async function getPortalWork(
  viewer: PortalViewer,
  projectKey: string,
  query: PortalWorkQuery,
): Promise<PortalWorkResponse> {
  const base = { project: projectKey, ...(query.q ? { q: query.q } : {}) };
  if (query.view === "list") {
    const page = await listPortalWork(viewer, {
      ...base,
      ...(query.status ? { status: query.status } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit ?? PORTAL_WORK_PAGE_DEFAULT,
    });
    return portalWorkResponseSchema.parse({
      view: "list",
      items: page.items.map(toCard),
      nextCursor: page.nextCursor,
    });
  }
  // A board column is one status; asking for one status (with its cursor) pages that column.
  const statuses = query.status ? [query.status] : PORTAL_CUSTOMER_STATUSES;
  const limit = Math.min(
    query.limit ?? PORTAL_WORK_BOARD_COLUMN_LIMIT,
    PORTAL_WORK_BOARD_COLUMN_LIMIT,
  );
  if (query.cursor && !query.status)
    throw new HTTPException(400, { message: "Invalid case cursor" });
  // Columns load in small batches so one board view cannot take most of the API pool (max 10).
  const pages: Awaited<ReturnType<typeof listPortalWork>>[] = [];
  for (let index = 0; index < statuses.length; index += 3)
    pages.push(
      ...(await Promise.all(
        statuses.slice(index, index + 3).map((status) =>
          listPortalWork(viewer, {
            ...base,
            status,
            ...(query.cursor ? { cursor: query.cursor } : {}),
            limit,
          }),
        ),
      )),
    );
  // Counted after the pages so a bad cursor fails before the count queries run.
  const counts = await countPortalWorkByStatus(viewer, {
    ...base,
    ...(query.status ? { status: query.status } : {}),
  });
  return portalWorkResponseSchema.parse({
    view: "board",
    columns: statuses.map((status, index) => ({
      status,
      count: counts.get(status) ?? 0,
      items: (pages[index]?.items ?? []).map(toCard),
      nextCursor: pages[index]?.nextCursor ?? null,
    })),
  });
}
