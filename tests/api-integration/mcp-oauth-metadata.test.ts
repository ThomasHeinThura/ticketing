import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { policyRegistry } from "../../apps/api/src/policy-registry";
import { resetTestDatabase } from "./helpers/database";
import { enableRemoteMcp } from "./helpers/mcp-oauth";

const AUTHORIZATION_SERVER = "/.well-known/oauth-authorization-server";
const PROTECTED_RESOURCE = "/.well-known/oauth-protected-resource/api/mcp";
const PORTAL_ORIGIN = "http://portal.localhost:5174";
const staticRoots: string[] = [];

beforeEach(async () => {
  await resetTestDatabase();
});

afterEach(() => {
  for (const root of staticRoots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe("mcp oauth discovery metadata", () => {
  it("metadata is 404 when the setting is off", async () => {
    const { app } = createApp();
    // No instance settings row at all: unreadable settings fail closed.
    expect((await app.request(AUTHORIZATION_SERVER)).status).toBe(404);
    expect((await app.request(PROTECTED_RESOURCE)).status).toBe(404);
    // Row present, setting default off.
    await enableRemoteMcp();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    expect((await app.request(AUTHORIZATION_SERVER)).status).toBe(404);
    expect((await app.request(PROTECTED_RESOURCE)).status).toBe(404);
  });

  it("metadata is 404 on the portal host", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    expect(
      (await app.request(`${PORTAL_ORIGIN}${AUTHORIZATION_SERVER}`)).status,
    ).toBe(404);
    expect(
      (await app.request(`${PORTAL_ORIGIN}${PROTECTED_RESOURCE}`)).status,
    ).toBe(404);
  });

  it("serves both documents when remote MCP is on", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    const server = await app.request(AUTHORIZATION_SERVER);
    expect(server.status).toBe(200);
    const resource = await app.request(PROTECTED_RESOURCE);
    expect(resource.status).toBe(200);
    const resourceBody = (await resource.json()) as Record<string, unknown>;
    expect(resourceBody.resource).toBe("http://localhost:1337/api/mcp");
    expect(resourceBody.authorization_servers).toEqual([
      "http://localhost:1337",
    ]);
  });

  it("issuer and resource come from TASKDESK_AGENT_URL, not the Host header", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    const hostile = {
      "x-forwarded-host": "evil.example.com",
      "x-forwarded-proto": "https",
      forwarded: "host=evil.example.com;proto=https",
    };
    const server = await app.request(AUTHORIZATION_SERVER, {
      headers: hostile,
    });
    const resource = await app.request(PROTECTED_RESOURCE, {
      headers: hostile,
    });
    const text = `${await server.text()}${await resource.text()}`;
    expect(text).toContain("http://localhost:1337");
    expect(text).not.toContain("evil.example.com");
    // A hostile Host never reaches the handler: the host guard answers 404.
    const direct = await app.request(
      "http://evil.example.com" + AUTHORIZATION_SERVER,
    );
    expect(direct.status).toBe(404);
    expect(await direct.text()).not.toContain("evil.example.com");
  });

  it("metadata advertises registration_endpoint and only S256", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    const body = (await (
      await app.request(AUTHORIZATION_SERVER)
    ).json()) as Record<string, unknown>;
    expect(body.registration_endpoint).toBe(
      "http://localhost:1337/api/oauth/register",
    );
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.grant_types_supported).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
    expect(body.scopes_supported).toEqual(["mcp"]);
    expect(body.issuer).toBe("http://localhost:1337");
    expect(body.token_endpoint).toBe("http://localhost:1337/api/oauth/token");
  });

  it("well-known routes are not swallowed by the SPA fallback", async () => {
    await enableRemoteMcp();
    const staticRoot = mkdtempSync(
      join(tmpdir(), "taskdesk-mcp-oauth-static-"),
    );
    staticRoots.push(staticRoot);
    writeFileSync(
      join(staticRoot, "index.html"),
      "<!doctype html><title>spa</title>",
    );
    const { app } = createApp({ staticRoot });
    const response = await app.request(AUTHORIZATION_SERVER);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).not.toContain("<title>spa</title>");
  });

  it("GET /api/oauth/id-token still resolves with its old policy", async () => {
    const entry = policyRegistry.get("GET /api/oauth/id-token");
    expect(entry).toBeDefined();
    expect(entry?.kind).not.toBe("public");
    const { app } = createApp();
    // Behind the auth guard: no credential is a 401, not the 404 the OAuth routes give.
    expect((await app.request("/api/oauth/id-token")).status).toBe(401);
    await enableRemoteMcp();
    expect((await app.request("/api/oauth/id-token")).status).toBe(401);
  });
});
