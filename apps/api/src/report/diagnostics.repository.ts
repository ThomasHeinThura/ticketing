import { can } from "@taskdesk/permissions";
import { sql } from "drizzle-orm";
import { itemFilterSql, num, selectRows } from "./context";
import type { ReportContext } from "./types";

type Diagnostic = { code: string; count: number; actionPath?: string };
const SLA_PATH = "/dashboard/settings/workspace/sla-policies";

export async function reportDiagnostics(
  ctx: ReportContext,
  key: string,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: string, value: unknown, actionPath: string) => {
    const count = num(value);
    if (count > 0) diagnostics.push({ code, count, actionPath });
  };
  if (
    [
      "customer_performance",
      "customer_volume_trend",
      "satisfaction",
      "portfolio_health",
    ].includes(key)
  ) {
    const [row] = await selectRows<{
      missing_org: string;
      missing_health: string;
    }>(sql`SELECT
      count(*) FILTER (WHERE p.organisation_id IS NULL) AS missing_org,
      count(*) FILTER (WHERE p.health IS NULL) AS missing_health
      FROM project p WHERE p.workspace_id = ${ctx.workspaceId} AND p.deleted_at IS NULL
      AND p.archived_at IS NULL AND ${ctx.reach}
      AND ${ctx.filters.projectId ? sql`p.id = ${ctx.filters.projectId}` : sql`true`}
      AND ${ctx.filters.organisationId ? sql`p.organisation_id = ${ctx.filters.organisationId}` : sql`true`}`);
    if (key === "portfolio_health")
      add("projects_without_health", row?.missing_health, "/agent/projects");
    else
      add("projects_without_organisation", row?.missing_org, "/agent/projects");
  }
  if (
    ["sla_attainment", "sla_trend", "breach_analysis", "at_risk_now"].includes(
      key,
    )
  ) {
    // The same pair of gates as `GET /api/sla-policies`: the capability and, for a key, its exact scope.
    if (
      ctx.slaPolicyRead &&
      can(ctx.identity, "sla_policy:read", "workspace", {
        workspaceId: ctx.workspaceId,
      })
    ) {
      const [row] = await selectRows<{
        n: string;
      }>(sql`SELECT count(*) AS n FROM sla_policy
        WHERE workspace_id = ${ctx.workspaceId} AND active_version_id IS NULL`);
      add("sla_policies_unpublished", row?.n, SLA_PATH);
    }
    const [projects] = await selectRows<{
      n: string;
    }>(sql`SELECT count(*) AS n FROM project p
      JOIN workspace ws ON ws.id = p.workspace_id
      WHERE p.workspace_id = ${ctx.workspaceId} AND p.deleted_at IS NULL AND p.archived_at IS NULL
      AND p.sla_policy_id IS NULL AND ws.default_sla_policy_id IS NULL AND ${ctx.reach}
      AND ${ctx.filters.projectId ? sql`p.id = ${ctx.filters.projectId}` : sql`true`}
      AND ${ctx.filters.organisationId ? sql`p.organisation_id = ${ctx.filters.organisationId}` : sql`true`}`);
    add("sla_no_policy_assigned", projects?.n, SLA_PATH);
    const [items] = await selectRows<{
      n: string;
    }>(sql`SELECT count(*) AS n FROM work_item w
      JOIN project p ON p.id = w.project_id JOIN workspace ws ON ws.id = p.workspace_id
      JOIN state s ON s.id = w.state_id JOIN state_template st ON st.id = s.state_template_id
      LEFT JOIN work_item_type wt ON wt.id = w.type_id
      LEFT JOIN LATERAL (SELECT rtv.sla_policy_id FROM submission sub
        JOIN request_type_version rtv ON rtv.id = sub.request_type_version_id
        WHERE sub.work_item_id = w.id AND sub.state <> 'duplicate'
        ORDER BY sub.created_at, sub.id LIMIT 1) req ON true
      WHERE w.workspace_id = ${ctx.workspaceId} AND w.deleted_at IS NULL AND w.archived_at IS NULL
      AND w.resolved_at IS NULL AND w.sla_policy_version_id IS NULL
      AND p.deleted_at IS NULL AND p.archived_at IS NULL AND st."group" NOT IN ('completed', 'cancelled')
      AND ${ctx.reach} AND ${itemFilterSql(ctx)}
      AND EXISTS (SELECT 1 FROM sla_policy_version v WHERE v.workspace_id = w.workspace_id
        AND v.policy_id = COALESCE(wt.sla_policy_id, req.sla_policy_id,
          CASE WHEN p.sla_policy_mode = 'override' THEN p.sla_policy_id ELSE ws.default_sla_policy_id END)
        AND v.effective_from IS NOT NULL AND v.effective_from <= now())`);
    add("sla_open_items_unpinned", items?.n, SLA_PATH);
  }
  return diagnostics;
}
