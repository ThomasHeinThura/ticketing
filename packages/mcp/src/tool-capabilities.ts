/**
 * The capability each remote tool needs, any one of the listed (`MC-19`). The remote server
 * lists only the tools whose capability the caller holds right now (owner RBAC ∩ grant subset),
 * so a viewer's connector shows no write tools. This only hides: the API route still decides
 * every call. An empty list means the tool needs no capability of its own (`whoami`,
 * `list_workspaces`, `get_pending_action`, `list_approvals`: each reads the caller's own data).
 * `instance:admin` tools can never be held by a grant, so they never appear remotely.
 */
export const TOOL_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  whoami: [],
  get_my_permissions: [],
  list_workspaces: [],
  get_pending_action: [],
  list_approvals: [],
  list_projects: ["project:read"],
  get_project: ["project:read"],
  get_project_overview: ["project:read"],
  get_project_health: ["project:read"],
  get_project_contract: ["project:read"],
  list_milestones: ["project:read"],
  list_project_members: ["project:read"],
  list_project_member_candidates: ["project:manage_members"],
  list_project_prerequisites: ["project:read"],
  list_project_stakeholders: ["project:read"],
  list_project_document_links: ["project:read"],
  update_project_summary: ["project:update"],
  update_project_health: ["project:update"],
  update_project_contract: ["project:manage_settings"],
  update_project: ["project:update"],
  update_project_settings: ["project:manage_settings"],
  create_project: ["project:create"],
  get_project_settings_inheritance: ["project:read"],
  update_project_settings_inheritance: ["project:manage_settings"],
  create_milestone: ["project:update"],
  update_milestone: ["project:update"],
  create_project_prerequisite: ["project:update"],
  create_project_document_link: ["project:update"],
  update_project_prerequisite: ["project:update"],
  list_states: ["project:read"],
  search_work_items: ["work_item:read"],
  get_work_item: ["work_item:read"],
  get_work_item_activity: ["work_item:read"],
  list_work_item_activity: ["work_item:read"],
  list_work_item_transitions: ["work_item:read"],
  list_people: ["work_item:read"],
  get_sla_status: ["work_item:read"],
  list_work_item_relations: ["work_item:read"],
  list_work_item_types: ["workspace:read"],
  list_request_types: ["request_type:read"],
  list_saved_views: ["saved_view:read"],
  list_time_activities: ["time_entry:create"],
  get_import_link: ["instance:admin"],
  bulk_create_work_items: ["instance:admin"],
  create_import_link: ["instance:admin"],
  create_work_item: ["work_item:create"],
  update_work_item: ["work_item:update"],
  set_custom_field: ["work_item:update"],
  add_label: ["work_item:update"],
  create_relation: ["work_item:update"],
  delete_relation: ["work_item:update"],
  transition_work_item: ["work_item:transition"],
  assign_work_item: ["work_item:assign", "work_item:update"],
  add_comment: ["comment:create", "comment:create_internal"],
  log_time: ["time_entry:create"],
  delete_work_item: ["work_item:delete"],
  delete_comment: ["comment:delete_own", "comment:delete_any"],
  decide_approval: ["approval:decide", "approval:decide_cab"],
};

/** True when the tool needs nothing, or the caller holds at least one capability it lists. */
export function toolIsVisible(
  name: string,
  held: ReadonlySet<string>,
): boolean {
  const needed = TOOL_CAPABILITIES[name];
  // An unmapped tool is hidden: a new tool must be classified before it is exposed remotely.
  if (needed === undefined) return false;
  return (
    needed.length === 0 || needed.some((capability) => held.has(capability))
  );
}
