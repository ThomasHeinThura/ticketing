import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createRemoteMcpServer } from "./registrar.js";
import { TaskDeskClient } from "./taskdesk/client.js";
import { TOOL_CAPABILITIES, toolIsVisible } from "./tool-capabilities.js";
import { registerTools } from "./tools/register.js";

function namesFrom(register: (server: never) => void): string[] {
  const names: string[] = [];
  register({ registerTool: (name: string) => void names.push(name) } as never);
  return names;
}

const stubClient = { json: async () => ({}) } as never;

async function listed(
  server: ReturnType<typeof createRemoteMcpServer>,
): Promise<string[]> {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((tool) => tool.name);
}

describe("remote MCP registrar", () => {
  it("remote server omits validate_import_bundle and import_bundle_* tools", async () => {
    const names = await listed(createRemoteMcpServer({ client: stubClient }));
    expect(names).toContain("create_work_item");
    expect(names).toContain("list_workspaces");
    expect(
      names.filter(
        (name) =>
          name === "validate_import_bundle" ||
          name.startsWith("import_bundle_"),
      ),
    ).toEqual([]);
  });

  it("stdio server still lists all tools", () => {
    const stdio = namesFrom((server) =>
      registerTools(server, { client: stubClient }),
    );
    expect(stdio).toContain("validate_import_bundle");
    expect(stdio).toContain("import_bundle_start");
    expect(stdio).toContain("list_workspaces");
  });

  it("every remote tool has a capability entry", async () => {
    const names = await listed(createRemoteMcpServer({ client: stubClient }));
    expect(names.filter((name) => !(name in TOOL_CAPABILITIES))).toEqual([]);
    // An unmapped name is never visible, even with every capability.
    expect(toolIsVisible("brand_new_tool", new Set(["work_item:read"]))).toBe(
      false,
    );
  });

  it("assign_work_item is visible with either capability its route accepts", () => {
    // `POST /api/work-items/{key}/assign` allows work_item:update for self-assignment.
    expect(
      toolIsVisible("assign_work_item", new Set(["work_item:update"])),
    ).toBe(true);
    expect(
      toolIsVisible("assign_work_item", new Set(["work_item:assign"])),
    ).toBe(true);
    expect(toolIsVisible("assign_work_item", new Set(["work_item:read"]))).toBe(
      false,
    );
  });

  it("lists only tools the held capabilities allow", async () => {
    const reader = await listed(
      createRemoteMcpServer({
        client: stubClient,
        capabilities: new Set(["work_item:read", "project:read"]),
      }),
    );
    expect(reader).toContain("get_work_item");
    expect(reader).toContain("whoami");
    expect(reader).not.toContain("create_work_item");
    expect(reader).not.toContain("delete_work_item");
    expect(reader).not.toContain("decide_approval");
    const none = await listed(
      createRemoteMcpServer({ client: stubClient, capabilities: new Set() }),
    );
    expect(none.sort()).toEqual(
      [
        "get_my_permissions",
        "get_pending_action",
        "list_approvals",
        "list_workspaces",
        "whoami",
      ].sort(),
    );
  });

  it("injected fetch receives method, path and bearer for a tool call", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> =
      [];
    const fetchSpy = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers).get("authorization"),
        });
        return new Response(JSON.stringify({ workspaces: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    const client = new TaskDeskClient({
      baseUrl: "https://agent.example.com",
      auth: { getAccessToken: async () => "in-process", usingApiKey: false },
      fetch: fetchSpy as unknown as typeof fetch,
    });
    await client.json("/api/mcp/workspaces", { method: "GET" });
    expect(calls).toEqual([
      {
        url: "https://agent.example.com/api/mcp/workspaces",
        method: "GET",
        auth: "Bearer in-process",
      },
    ]);
  });

  it("remote telemetry callback is used instead of POST /api/mcp/tool-reports", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new TaskDeskClient({
      baseUrl: "https://agent.example.com",
      auth: { getAccessToken: async () => "in-process", usingApiKey: true },
      fetch: fetchSpy as unknown as typeof fetch,
    });
    const reports: unknown[] = [];
    const server = createRemoteMcpServer({
      client,
      telemetry: (invocation) => reports.push(invocation),
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
    await mcp.callTool({ name: "list_workspaces", arguments: {} });
    await mcp.close();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      toolName: "list_workspaces",
      outcome: "success",
    });
    const paths = fetchSpy.mock.calls.map((call) => String(call[0] as string));
    expect(paths).toEqual(["https://agent.example.com/api/mcp/workspaces"]);
  });
});
