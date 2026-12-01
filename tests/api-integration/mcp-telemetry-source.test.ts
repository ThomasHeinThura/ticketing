import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import db from "../../apps/api/src/database";
import { mcpToolInvocationTable } from "../../apps/api/src/database/schema-mcp-telemetry";
import { readMcpUsage } from "../../apps/api/src/instance/mcp-usage";
import {
  recordMcpToolReport,
  recordServerToolInvocation,
} from "../../apps/api/src/mcp-telemetry/repository";
import { MCP_TOOL_NAMES } from "../../apps/api/src/mcp-telemetry/tool-names";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";

beforeEach(async () => resetTestDatabase());

async function mcpKey() {
  const owner = await createWorkspaceMember({ role: "owner" });
  return createPersonalApiKey(
    { userId: owner.user.id },
    { name: "telemetry source", isMcp: true },
  );
}

describe("MCP telemetry source", () => {
  it("list_workspaces is accepted by the tool-name CHECK", async () => {
    const key = await mcpKey();
    await recordServerToolInvocation({
      apiKeyId: key.id,
      invocationId: randomUUID(),
      toolName: "list_workspaces",
      outcome: "success",
      durationMs: 5,
    });
    const rows = await db
      .select()
      .from(mcpToolInvocationTable)
      .where(eq(mcpToolInvocationTable.apiKeyId, key.id));
    expect(rows).toHaveLength(1);
  });

  it("every name the API accepts is also accepted by the database CHECK", async () => {
    const key = await mcpKey();
    for (const toolName of MCP_TOOL_NAMES)
      await recordMcpToolReport(key.id, {
        invocationId: randomUUID(),
        toolName,
        durationMs: 1,
        outcome: "success",
      });
    const rows = await db
      .select()
      .from(mcpToolInvocationTable)
      .where(eq(mcpToolInvocationTable.apiKeyId, key.id));
    expect(rows).toHaveLength(MCP_TOOL_NAMES.length);
  });

  it("server rows are stored with source server and client reports with client", async () => {
    const key = await mcpKey();
    await recordServerToolInvocation({
      apiKeyId: key.id,
      invocationId: randomUUID(),
      toolName: "whoami",
      outcome: "success",
      durationMs: 7,
    });
    await recordMcpToolReport(key.id, {
      invocationId: randomUUID(),
      toolName: "whoami",
      durationMs: 9,
      outcome: "error",
    });
    const rows = await db
      .select()
      .from(mcpToolInvocationTable)
      .where(eq(mcpToolInvocationTable.apiKeyId, key.id));
    expect(rows.map((row) => row.source).sort()).toEqual(["client", "server"]);
  });

  it("usage aggregate keeps server observations apart from client reports", async () => {
    const key = await mcpKey();
    await recordServerToolInvocation({
      apiKeyId: key.id,
      invocationId: randomUUID(),
      toolName: "list_workspaces",
      outcome: "success",
      durationMs: 7,
    });
    await recordMcpToolReport(key.id, {
      invocationId: randomUUID(),
      toolName: "whoami",
      durationMs: 9,
      outcome: "success",
    });
    // The usage window ends at a millisecond-truncated clock reading; step past the inserts.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const usage = await readMcpUsage();
    const row = usage.keys.find((entry) => entry.id === key.id);
    expect(row?.clientReportedTools.map((tool) => tool.toolName)).toEqual([
      "whoami",
    ]);
    expect(row?.serverObservedTools.map((tool) => tool.toolName)).toEqual([
      "list_workspaces",
    ]);
  });
});
