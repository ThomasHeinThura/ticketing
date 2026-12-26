import { type SQL, sql } from "drizzle-orm";
import { findInstanceTimezone } from "../../instance/settings/repository";
import { num, overdueDueDateSql, selectRows } from "../context";
import type { ReportContext } from "../types";
import { pageLimit } from "./shared";

export async function portfolioTotals(ctx: ReportContext) {
  const overdue = overdueDueDateSql(ctx.now, await findInstanceTimezone());
  const [row] = await selectRows<{
    open: string;
    overdue: string;
    breached: string;
  }>(sql`SELECT
    count(*) AS open,
    count(*) FILTER (WHERE ${overdue}) AS overdue,
    COALESCE(sum((SELECT count(*) FROM work_item_sla_cache c WHERE c.work_item_id = w.id AND c.state = 'breached')), 0) AS breached
    FROM work_item w JOIN project p ON p.id = w.project_id
    JOIN state s ON s.id = w.state_id JOIN state_template st ON st.id = s.state_template_id
    WHERE p.workspace_id = ${ctx.workspaceId} AND p.deleted_at IS NULL AND w.deleted_at IS NULL
      AND st."group" NOT IN ('completed', 'cancelled') AND ${ctx.reach}
      AND ${ctx.filters.projectId ? sql`p.id = ${ctx.filters.projectId}` : sql`true`}
      AND ${ctx.filters.organisationId ? sql`p.organisation_id = ${ctx.filters.organisationId}` : sql`true`}`);
  return {
    open: num(row?.open),
    overdue: num(row?.overdue),
    breached: num(row?.breached),
  };
}

export async function portfolioHealthRows(
  ctx: ReportContext,
  projectFilter: SQL,
) {
  const overdue = overdueDueDateSql(ctx.now, await findInstanceTimezone());
  return await selectRows<{
    slug: string;
    name: string;
    health: string | null;
    archived: boolean;
    org: string | null;
    open: string;
    overdue: string;
    breached: string;
    escalating: string;
  }>(sql`SELECT p.slug, p.name, p.health, (p.archived_at IS NOT NULL) AS archived, o.name AS org,
        (SELECT count(*) FROM work_item w JOIN state s ON s.id = w.state_id
           JOIN state_template st ON st.id = s.state_template_id
          WHERE w.project_id = p.id AND w.deleted_at IS NULL
            AND st."group" NOT IN ('completed', 'cancelled')) AS open,
        (SELECT count(*) FROM work_item w JOIN state s ON s.id = w.state_id
           JOIN state_template st ON st.id = s.state_template_id
          WHERE w.project_id = p.id AND w.deleted_at IS NULL
            AND st."group" NOT IN ('completed', 'cancelled')
            AND ${overdue}) AS overdue,
        (SELECT count(*) FROM work_item w JOIN work_item_sla_cache c ON c.work_item_id = w.id
           JOIN state s ON s.id = w.state_id
           JOIN state_template st ON st.id = s.state_template_id
          WHERE w.project_id = p.id AND w.deleted_at IS NULL AND c.state = 'breached'
            AND st."group" NOT IN ('completed', 'cancelled')) AS breached,
        (SELECT count(*) FROM sla_escalation e
          WHERE e.project_id = p.id AND e.state = 'active') AS escalating
      FROM project p
      LEFT JOIN organisation o ON o.id = p.organisation_id
      WHERE p.workspace_id = ${ctx.workspaceId} AND p.deleted_at IS NULL
        AND ${ctx.reach} AND ${projectFilter}
      ORDER BY CASE COALESCE(p.health, 'unset')
          WHEN 'red' THEN 0 WHEN 'amber' THEN 1 WHEN 'green' THEN 2 ELSE 3 END,
        (SELECT count(*) FROM work_item w JOIN work_item_sla_cache c ON c.work_item_id = w.id
          JOIN state s ON s.id = w.state_id JOIN state_template st ON st.id = s.state_template_id
          WHERE w.project_id = p.id AND w.deleted_at IS NULL AND c.state = 'breached'
            AND st."group" NOT IN ('completed', 'cancelled')) DESC,
        p.name, p.id ${pageLimit(ctx, 500)}`);
}
