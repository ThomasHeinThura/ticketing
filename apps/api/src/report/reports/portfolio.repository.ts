import { sql } from "drizzle-orm";
import { num, selectRows, tsn } from "../context";
import type { ReportContext } from "../types";

export async function portfolioTotals(ctx: ReportContext) {
  const [row] = await selectRows<{
    open: string;
    overdue: string;
    breached: string;
  }>(sql`SELECT
    count(*) AS open,
    count(*) FILTER (WHERE w.due_date IS NOT NULL AND w.due_date < ${tsn(ctx.now)}) AS overdue,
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
