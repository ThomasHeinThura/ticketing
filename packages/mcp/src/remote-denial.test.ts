import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createRemoteMcpServer } from "./registrar.js";

it("rejects a cached write tool before dispatch when the grant is now read-only", async () => {
  const json = vi.fn();
  const server = createRemoteMcpServer({
    client: { json } as never,
    capabilities: new Set(["project:read", "work_item:read"]),
  });
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "stale-client", version: "1" });
  try {
    await Promise.all([server.connect(host), client.connect(peer)]);
    const result = await client.callTool({
      name: "delete_work_item",
      arguments: { key: "TEST-1" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/not found|unknown tool/i);
    expect(json).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});
