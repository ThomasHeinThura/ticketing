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
    expect(
      MCP_TOOL_NAMES.filter((name) => allowsToolCatalogVersion(0, name)).sort(),
    ).toEqual(legacy.sort());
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
    registerTools(server as never, { client: client as never });
    expect(names.length).toBeGreaterThan(0);
    expect([...names].sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });
});
