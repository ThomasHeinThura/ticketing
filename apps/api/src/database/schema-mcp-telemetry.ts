import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { apikeyTable } from "./schema";

/**
 * Tool-call diagnostics, never business authority or execution evidence. `source = client`
 * rows are low-trust reports from a stdio client; `source = server` rows are observed by the
 * remote endpoint itself and are never presented as client-reported.
 */
export const mcpToolInvocationTable = pgTable(
  "mcp_tool_invocation",
  {
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apikeyTable.id, { onDelete: "cascade" }),
    invocationId: uuid("invocation_id").notNull(),
    toolName: text("tool_name").notNull(),
    durationMs: integer("duration_ms").notNull(),
    outcome: text("outcome").notNull(),
    // Written only by `recordMcpToolReport` (client) and `recordServerToolInvocation` (server).
    source: text("source", { enum: ["client", "server"] })
      .notNull()
      .default("client"),
    recordedAt: timestamp("recorded_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.apiKeyId, table.invocationId] }),
    check(
      "mcp_tool_invocation_tool_allowed",
      sql`${table.toolName} IN ('whoami', 'get_my_permissions', 'list_workspaces', 'list_projects', 'get_project', 'get_project_overview', 'get_project_health', 'get_project_contract', 'list_milestones', 'list_project_members', 'list_project_member_candidates', 'list_project_prerequisites', 'list_project_stakeholders', 'list_project_document_links', 'update_project_summary', 'update_project_health', 'update_project_contract', 'update_project', 'update_project_settings', 'create_project', 'get_project_settings_inheritance', 'update_project_settings_inheritance', 'create_milestone', 'update_milestone', 'create_project_prerequisite', 'update_project_prerequisite', 'create_project_document_link', 'update_project_document_link', 'delete_project_document_link', 'delete_project_prerequisite', 'delete_milestone', 'add_project_stakeholder', 'update_project_stakeholder', 'stand_down_project_stakeholder', 'archive_project', 'unarchive_project', 'restore_project', 'reorder_projects', 'list_project_state_templates', 'create_project_state', 'update_project_state', 'archive_project_state', 'preview_project_ownership', 'update_project_ownership', 'add_project_member', 'update_project_member', 'remove_project_member', 'list_service_calendars', 'get_service_calendar', 'create_service_calendar', 'update_service_calendar', 'delete_service_calendar', 'list_sla_policies', 'get_sla_policy', 'create_sla_policy', 'update_sla_policy', 'publish_sla_policy', 'list_teams', 'get_team', 'create_team', 'update_team', 'delete_team', 'add_team_member', 'remove_team_member', 'list_workspace_labels', 'list_project_organisations', 'get_workspace_project_settings', 'update_workspace_project_settings', 'add_workspace_member', 'invite_workspace_member', 'create_customer_organisation', 'update_customer_organisation', 'search_work_items', 'get_work_item', 'get_work_item_activity', 'list_work_item_activity', 'list_states', 'list_time_activities', 'list_work_item_transitions', 'list_work_item_types', 'list_request_types', 'list_people', 'get_sla_status', 'list_approvals', 'list_saved_views', 'list_work_item_relations', 'get_pending_action', 'get_import_link', 'create_work_item', 'bulk_create_work_items', 'create_import_link', 'validate_import_bundle', 'import_bundle_start', 'import_bundle_mapping', 'import_bundle_dry_run', 'import_bundle_apply', 'import_bundle_status', 'update_work_item', 'set_custom_field', 'add_label', 'transition_work_item', 'assign_work_item', 'add_comment', 'log_time', 'create_relation', 'delete_work_item', 'decide_approval', 'delete_comment', 'delete_relation')`,
    ),
    check(
      "mcp_tool_invocation_duration_bounded",
      sql`${table.durationMs} BETWEEN 0 AND 600000`,
    ),
    check(
      "mcp_tool_invocation_outcome_allowed",
      sql`${table.outcome} IN ('success', 'error')`,
    ),
    index("mcp_tool_invocation_key_recorded_idx").on(
      table.apiKeyId,
      table.recordedAt,
    ),
    index("mcp_tool_invocation_retention_idx").on(table.recordedAt),
  ],
);
