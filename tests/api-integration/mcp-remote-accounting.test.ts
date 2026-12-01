import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  apiKeyRateLimitCounterTable,
} from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  digest,
  MCP_TRANSPORT_LIMIT,
} from "../../apps/api/src/mcp-oauth/rate-limit";
import { resetTestDatabase } from "./helpers/database";
import {
  callTool,
  connect,
  enableRemoteMcp,
  listToolNames,
  rpc,
  WRITE_GRANT_CAPABILITIES,
} from "./helpers/mcp-remote";
import { createItem, setupWorld } from "./helpers/reach-world";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function personOf(userId: string) {
  const [person] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId));
  return { userId, personId: person?.id ?? "" };
}

async function counters() {
  const rows = await db.select().from(apiKeyRateLimitCounterTable);
  return Object.fromEntries(rows.map((row) => [row.bucket, row.requestCount]));
}

describe("remote MCP rate-limit accounting", () => {
  it("initialize and tools/list consume no key read or write budget", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await rpc(app, token.access_token, {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    await listToolNames(app, token.access_token);
    expect(await counters()).toEqual({});
  });

  it("a read tool is charged to the read budget only", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await callTool(app, token.access_token, "whoami");
    const after = await counters();
    expect(after.total).toBe(1);
    expect(after.mcp_write ?? 0).toBe(0);
  });

  it("a tool that makes two internal requests is charged for both", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(
      app,
      await personOf(world.admin.user.id),
      WRITE_GRANT_CAPABILITIES,
    );
    const item = await createItem(app, world, "Charge me");
    // update_work_item without expectedVersion reads the version first, then PATCHes.
    const updated = await callTool(
      app,
      token.access_token,
      "update_work_item",
      {
        idempotencyKey: "upd-1",
        key: item.key,
        title: "Charged twice",
      },
    );
    expect(updated.result?.isError, JSON.stringify(updated)).not.toBe(true);
    const after = await counters();
    expect(after.total).toBe(2);
    expect(after.mcp_write).toBe(1);
  });

  it("burst auto-disable disables the grant key and revokes the grant", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(
      app,
      await personOf(world.admin.user.id),
      WRITE_GRANT_CAPABILITIES,
    );
    await db
      .update(schema.instanceSettingTable)
      .set({ apiKeyBurstThreshold: 1 });
    const create = (n: number) =>
      callTool(app, token.access_token, "create_work_item", {
        idempotencyKey: `burst-${n}`,
        projectId: world.project.id,
        typeId: world.type.id,
        title: `Burst ${n}`,
      });
    await create(1);
    await create(2);
    const [grant] = await db.select().from(schema.oauthGrantTable);
    expect(grant?.revokedAt).toBeInstanceOf(Date);
    expect(grant?.revokedReason).toBe("security");
    const [key] = await db.select().from(schema.apikeyTable);
    expect(key?.enabled).toBe(false);
    expect(
      (await rpc(app, token.access_token, { id: 3, method: "tools/list" }))
        .status,
    ).toBe(401);
  });

  it("the trusted client IP reaches the internal call: the key's allow-list sees the real address", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await db
      .update(apiKeyExtensionTable)
      .set({ ipAllowlist: ["203.0.113.7"] })
      .where(eq(apiKeyExtensionTable.isMcp, true));
    // An address outside the list is refused at the transport (outer request).
    const outside = await rpc(
      app,
      token.access_token,
      { id: 1, method: "tools/list" },
      { "x-forwarded-for": "198.51.100.9" },
    );
    expect(outside.status).toBe(403);
    // An allowed address passes the transport, and the internal call (which has no socket and
    // no forwarded header of its own) only succeeds because the address was passed through.
    const inside = await rpc(
      app,
      token.access_token,
      {
        id: 2,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      },
      { "x-forwarded-for": "203.0.113.7" },
    );
    expect(inside.status).toBe(200);
    const body = (await inside.json()) as {
      result: { isError?: boolean };
    };
    expect(body.result.isError).not.toBe(true);
  });

  it("the transport has its own per-token limit", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    const now = new Date();
    await db.insert(schema.requestRateLimitCounterTable).values({
      bucket: "mcp_transport",
      keyHash: digest("mcp_transport", token.grantId),
      windowStartedAt: now,
      count: MCP_TRANSPORT_LIMIT.max,
      expiresAt: new Date(now.getTime() + MCP_TRANSPORT_LIMIT.windowMs),
    });
    const response = await rpc(app, token.access_token, {
      id: 1,
      method: "tools/list",
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
  });

  it("/api/mcp refuses a body over 1 MiB", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    const response = await app.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "x".repeat(1024 * 1024 + 1),
    });
    expect(response.status).toBe(413);
  });

  it("a grant cannot read a work item outside its owner's reach", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(
      app,
      await personOf(world.outsiderMember.user.id),
    );
    const item = await createItem(app, world, "Out of reach");
    const read = await callTool(app, token.access_token, "get_work_item", {
      key: item.key,
    });
    expect(read.result?.isError).toBe(true);
    expect(JSON.stringify(read.result)).not.toContain("Out of reach");
  });
});
