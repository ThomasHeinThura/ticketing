import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mcpOAuthPolicies } from "../../apps/api/src/mcp-oauth/policy";
import { apiBodyLimitFor } from "../../apps/api/src/middleware/body-limits";
import { policyRegistry } from "../../apps/api/src/policy-registry";
import { resetTestDatabase } from "./helpers/database";
import {
  enableRemoteMcp,
  REDIRECT_URI,
  registerClient,
} from "./helpers/mcp-oauth";

const PORTAL = "http://portal.localhost:5174";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

describe("mcp oauth isolation", () => {
  it("MC-3: authorize, token and revoke return 404 on the portal host", async () => {
    const { client } = await registerClient();
    const { app } = createApp();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.id,
      redirect_uri: REDIRECT_URI,
    });
    const authorize = await app.request(
      `${PORTAL}/api/oauth/authorize?${query.toString()}`,
    );
    expect(authorize.status).toBe(404);
    for (const path of ["/api/oauth/token", "/api/oauth/revoke"]) {
      const response = await app.request(`${PORTAL}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: client.id,
          token: "x",
        }).toString(),
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("every OAuth route is 404 while remote MCP is off", async () => {
    const { app } = createApp();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    expect((await app.request("/api/oauth/authorize")).status).toBe(404);
    for (const path of ["/api/oauth/token", "/api/oauth/revoke"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code",
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("all new routes have a declared policy", () => {
    for (const key of Object.keys(mcpOAuthPolicies))
      expect(policyRegistry.get(key), key).toBeDefined();
    // The public ones state a reason; the admin ones are session-only instance admin.
    expect(policyRegistry.get("POST /api/oauth/token")?.kind).toBe("public");
    expect(
      policyRegistry.get("GET /.well-known/oauth-authorization-server")?.kind,
    ).toBe("public");
    expect(
      policyRegistry.get("POST /api/instance/mcp/oauth-clients")?.kind,
    ).toBe("capability");
  });

  it("OAuth routes enforce the 64 KiB body limit", async () => {
    expect(apiBodyLimitFor("POST", "/api/oauth/token")).toBe(64 * 1024);
    expect(apiBodyLimitFor("POST", "/api/oauth/revoke")).toBe(64 * 1024);
    expect(apiBodyLimitFor("GET", "/api/oauth/authorize")).toBe(64 * 1024);
    const { app } = createApp();
    const oversized = "a".repeat(70 * 1024);
    const response = await app.request("/api/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(oversized.length + 11),
      },
      body: `client_id=${oversized}`,
    });
    expect(response.status).toBe(413);
  });
});
