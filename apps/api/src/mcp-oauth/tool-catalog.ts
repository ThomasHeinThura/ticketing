import type { McpToolName } from "../mcp-telemetry/tool-names";

// Explicit versions keep an older grant from receiving a tool added later.
const toolsByConsentVersion = [
  [
    "whoami",
    "list_workspaces",
    "list_projects",
    "get_project",
    "search_work_items",
    "get_work_item",
    "get_work_item_activity",
    "list_work_item_activity",
    "list_states",
    "list_time_activities",
    "list_work_item_transitions",
    "list_work_item_types",
    "list_request_types",
    "list_people",
    "get_sla_status",
    "list_approvals",
    "list_saved_views",
    "list_work_item_relations",
    "get_pending_action",
    "get_import_link",
    "create_work_item",
    "bulk_create_work_items",
    "create_import_link",
    "validate_import_bundle",
    "import_bundle_start",
    "import_bundle_mapping",
    "import_bundle_dry_run",
    "import_bundle_apply",
    "import_bundle_status",
    "update_work_item",
    "set_custom_field",
    "add_label",
    "transition_work_item",
    "assign_work_item",
    "add_comment",
    "log_time",
    "create_relation",
    "delete_work_item",
    "decide_approval",
    "delete_comment",
    "delete_relation",
  ],
  [
    "get_my_permissions",
    "get_project_overview",
    "get_project_health",
    "get_project_contract",
    "list_milestones",
    "update_project_summary",
    "update_project_health",
    "update_project_contract",
    "update_project",
    "update_project_settings",
    "create_project",
    "get_project_settings_inheritance",
    "update_project_settings_inheritance",
    "create_milestone",
    "update_milestone",
  ],
  [
    "list_project_prerequisites",
    "list_project_stakeholders",
    "list_project_document_links",
  ],
  ["list_project_members", "list_project_member_candidates"],
  ["update_project_prerequisite"],
  ["create_project_prerequisite"],
  ["create_project_document_link"],
  [
    "update_project_document_link",
    "delete_project_document_link",
    "delete_project_prerequisite",
    "delete_milestone",
    "add_project_stakeholder",
    "update_project_stakeholder",
    "stand_down_project_stakeholder",
    "archive_project",
    "unarchive_project",
    "restore_project",
    "reorder_projects",
    "list_project_state_templates",
    "create_project_state",
    "update_project_state",
    "archive_project_state",
    "preview_project_ownership",
    "update_project_ownership",
    "add_project_member",
    "update_project_member",
    "remove_project_member",
  ],
] as const satisfies readonly (readonly McpToolName[])[];

export const CURRENT_MCP_TOOL_CATALOG_VERSION =
  toolsByConsentVersion.length - 1;

const toolConsentVersion = new Map<string, number>(
  toolsByConsentVersion.flatMap((names, version) =>
    names.map((name) => [name, version] as const),
  ),
);

export function allowsToolCatalogVersion(
  version: number,
  name: string,
): boolean {
  const required = toolConsentVersion.get(name);
  return required !== undefined && required <= version;
}
