/**
 * The API's MCP telemetry allowlist (`apps/api`) and the tools `@taskdesk/mcp` registers must
 * name exactly the same tools, aliases included. The packages may not import each other
 * (check:deps), so the parity check lives here, outside both workspaces.
 */
import { describe, expect, it } from "vitest";
import {
  allowsToolCatalogVersion,
  CURRENT_MCP_TOOL_CATALOG_VERSION,
} from "../../apps/api/src/mcp-oauth/tool-catalog.js";
import { MCP_TOOL_NAMES } from "../../apps/api/src/mcp-telemetry/tool-names.js";
import { registerTools } from "../../packages/mcp/src/tools/register.js";

function namesIntroducedAt(version: number) {
  return MCP_TOOL_NAMES.filter(
    (name) =>
      allowsToolCatalogVersion(version, name) &&
      !allowsToolCatalogVersion(version - 1, name),
  ).sort();
}

describe("MCP tool names", () => {
  it("requires a consent version for every registered tool and refuses unknown names", () => {
    expect(
      MCP_TOOL_NAMES.filter(
        (name) =>
          !allowsToolCatalogVersion(CURRENT_MCP_TOOL_CATALOG_VERSION, name),
      ),
    ).toEqual([]);
    expect(
      allowsToolCatalogVersion(CURRENT_MCP_TOOL_CATALOG_VERSION, "future_tool"),
    ).toBe(false);
  });

  it("preserves the exact pre-expansion OAuth catalog", () => {
    // v2.0.0-rc.5 names, including aliases and the tools reserved for local stdio.
    const legacy = [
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
    ];
    expect(namesIntroducedAt(0)).toEqual(legacy.sort());
  });

  it("pins the exact disjoint tool sets added by catalog versions 1 through 7", () => {
    const v1 = [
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
    ];
    const v2 = [
      "list_project_prerequisites",
      "list_project_stakeholders",
      "list_project_document_links",
    ];
    const v3 = ["list_project_members", "list_project_member_candidates"];

    const v7 = [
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
    ];

    const v8 = [
      "list_service_calendars",
      "get_service_calendar",
      "create_service_calendar",
      "update_service_calendar",
      "delete_service_calendar",
      "list_sla_policies",
      "get_sla_policy",
      "create_sla_policy",
      "update_sla_policy",
      "publish_sla_policy",
      "list_teams",
      "get_team",
      "create_team",
      "update_team",
      "delete_team",
      "add_team_member",
      "remove_team_member",
      "list_workspace_labels",
      "list_project_organisations",
      "get_workspace_project_settings",
      "update_workspace_project_settings",
      "add_workspace_member",
      "invite_workspace_member",
      "create_customer_organisation",
      "update_customer_organisation",
    ];

    const exact = [
      namesIntroducedAt(0),
      namesIntroducedAt(1),
      namesIntroducedAt(2),
      namesIntroducedAt(3),
      namesIntroducedAt(4),
      namesIntroducedAt(5),
      namesIntroducedAt(6),
      namesIntroducedAt(7),
      namesIntroducedAt(8),
    ];
    expect(exact[1]).toEqual(v1.sort());
    expect(exact[2]).toEqual(v2.sort());
    expect(exact[3]).toEqual(v3.sort());
    expect(exact[4]).toEqual(["update_project_prerequisite"]);
    expect(exact[5]).toEqual(["create_project_prerequisite"]);
    expect(exact[6]).toEqual(["create_project_document_link"]);
    expect(exact[7]).toEqual(v7.sort());
    expect(exact[8]).toEqual(v8.sort());
    expect(allowsToolCatalogVersion(5, "create_project_document_link")).toBe(
      false,
    );
    expect(allowsToolCatalogVersion(6, "create_project_document_link")).toBe(
      true,
    );
    expect(allowsToolCatalogVersion(6, "archive_project")).toBe(false);
    expect(allowsToolCatalogVersion(7, "archive_project")).toBe(true);
    expect(allowsToolCatalogVersion(7, "list_service_calendars")).toBe(false);
    expect(allowsToolCatalogVersion(8, "list_service_calendars")).toBe(true);
    for (const [index, names] of exact.entries()) {
      for (const later of exact.slice(index + 1)) {
        expect(names.filter((name) => later.includes(name))).toEqual([]);
      }
    }
  });

  it("keeps the API telemetry allowlist in parity with every registered name and alias", () => {
    const names: string[] = [];
    const server = {
      registerTool: (name: string) => {
        names.push(name);
      },
    };
    const client = {
      json: async () => ({}),
      reportToolInvocation: async () => {},
    };
    registerTools(server as never, {
      client: client as never,
      includeRemoteOAuthOnly: true,
    });
    expect(names.length).toBeGreaterThan(0);
    expect([...names].sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });
});
