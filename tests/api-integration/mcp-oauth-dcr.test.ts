import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getConfiguredAgentOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { purgeExpiredOAuthState } from "../../apps/api/src/mcp-oauth/cleanup.repository";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  pkcePair,
} from "./helpers/mcp-oauth";
import { signUpUser } from "./helpers/organization-http";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

const PORTAL_ORIGIN = "http://portal.localhost:5174";
const HOST = new URL(getConfiguredAgentOrigin()).host;
const RESOURCE = "http://localhost:1337/api/mcp";

beforeEach(async () => {
  await resetTestDatabase();
});

describe("mcp oauth dynamic client registration (RFC 7591)", () => {
  it("answers 404 when remote MCP or feature.mcp is off and on portal host", async () => {
    const { app } = createApp();
    const payload = {
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    };
    const offRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(offRes.status).toBe(404);

    await enableRemoteMcp();
    const portalRes = await app.request(`${PORTAL_ORIGIN}/api/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(portalRes.status).toBe(404);
  });

  it("advertises registration_endpoint and root protected-resource metadata", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    const asMeta = (await (
      await app.request("/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(asMeta.registration_endpoint).toBe(
      "http://localhost:1337/api/oauth/register",
    );

    const prRoot = await app.request("/.well-known/oauth-protected-resource");
    expect(prRoot.status).toBe(200);
    const prBody = (await prRoot.json()) as Record<string, unknown>;
    expect(prBody.resource).toBe(RESOURCE);
  });

  it("completes DCR -> authorize (omitting resource) -> consent -> PKCE token -> /api/mcp whoami", async () => {
    const { app } = createApp();
    const admin = await signUpUser(app);
    const createdWorkspace = await createWorkspaceNative(app, admin.cookie, {
      name: "DCR workspace",
    });
    expect(createdWorkspace.status).toBe(200);
    await enableRemoteMcp();

    // 1. Dynamic registration for Perplexity subdomain + idempotent repeat
    const reg1 = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Perplexity",
        redirect_uris: ["https://www.perplexity.ai/oauth/callback"],
        token_endpoint_auth_method: "none",
        software_id: "perplexity-connector",
      }),
    });
    expect(reg1.status).toBe(201);
    const client = (await reg1.json()) as {
      client_id: string;
      token_endpoint_auth_method: string;
      redirect_uris: string[];
    };
    expect(client.token_endpoint_auth_method).toBe("none");

    const reg2 = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Perplexity",
        redirect_uris: ["https://www.perplexity.ai/oauth/callback"],
      }),
    });
    expect(reg2.status).toBe(201);
    expect(((await reg2.json()) as { client_id: string }).client_id).toBe(
      client.client_id,
    );

    // 2. Authorize omitting `resource` and sending `scope=`
    const { verifier, challenge } = pkcePair();
    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://www.perplexity.ai/oauth/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "",
      state: "s-1",
    });
    const authRes = await app.request(
      `/api/oauth/authorize?${authParams.toString()}`,
      { redirect: "manual" },
    );
    expect(authRes.status).toBe(302);
    const reqId = new URL(
      authRes.headers.get("location") ?? "",
      "http://localhost:1337",
    ).searchParams.get("request");
    expect(reqId).toBeTruthy();

    // 3. Consent (GET binds user & shows redirectHost, POST approves read-only)
    const consentGet = await app.request(`/api/oauth/consent/${reqId}`, {
      headers: { cookie: admin.cookie, host: HOST },
    });
    expect(consentGet.status).toBe(200);
    const consentBody = (await consentGet.json()) as {
      redirectHost: string;
      defaultCapabilities: string[];
    };
    expect(consentBody.redirectHost).toBe("www.perplexity.ai");

    const consentPost = await csrfRequest(
      app,
      `/api/oauth/consent/${reqId}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approve",
          capabilities: consentBody.defaultCapabilities,
        }),
      },
      admin.cookie,
    );
    expect(consentPost.status).toBe(200);
    const { redirectTo } = (await consentPost.json()) as { redirectTo: string };
    const code = new URL(redirectTo).searchParams.get("code") ?? "";
    expect(code.length).toBeGreaterThan(10);

    // 4. Token exchange with PKCE verifier
    const tokenRes = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://www.perplexity.ai/oauth/callback",
        code_verifier: verifier,
        client_id: client.client_id,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string };
    expect(tokens.access_token.startsWith("tdo_")).toBe(true);

    // 5. Call /api/mcp whoami with bearer token
    const mcpRes = await app.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain(admin.user.id);
  });

  it("accepts Perplexity multi-redirect registration up to 20 URIs and rejects >20", async () => {
    await enableRemoteMcp();
    const { app } = createApp();
    const eightUris = Array.from(
      { length: 8 },
      (_, i) => `https://www.perplexity.ai/oauth/callback/${i}`,
    );
    const okRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Perplexity Multi",
        redirect_uris: eightUris,
      }),
    });
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as { redirect_uris: string[] };
    expect(okBody.redirect_uris).toHaveLength(8);

    const tooMany = Array.from(
      { length: 21 },
      (_, i) => `https://www.perplexity.ai/oauth/callback/${i}`,
    );
    const failRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Perplexity Too Many",
        redirect_uris: tooMany,
      }),
    });
    expect(failRes.status).toBe(400);
  });

  it("rejects untrusted redirect hosts, suffix spoofing, confidential registration, and respects admin allowlist edits", async () => {
    await enableRemoteMcp();
    const { app } = createApp();

    for (const redirectUri of [
      "https://evil.example/callback",
      "https://evilperplexity.ai/callback",
      "http://chatgpt.com/callback",
    ]) {
      const res = await app.request("/api/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      });
      expect(res.status, redirectUri).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_redirect_uri",
      );
    }

    const confRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://chatgpt.com/cb"],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(confRes.status).toBe(400);
    expect(((await confRes.json()) as { error: string }).error).toBe(
      "invalid_client_metadata",
    );

    // Admin clears dcrAllowedHosts -> DCR blocks previously allowed host immediately
    const admin = await createStaffUser("admin");
    mockAuthenticatedSession(admin.user);
    const { app: adminApp } = createApp();
    const patchReq = withConfiguredAgentAuthority(
      "/api/instance/mcp/oauth-settings",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dcrAllowedHosts: [] }),
      },
    );
    const patchRes = await adminApp.request(patchReq.input, patchReq.init);
    expect(patchRes.status).toBe(200);

    const blocked = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://chatgpt.com/cb"] }),
    });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { error: string }).error).toBe(
      "invalid_redirect_uri",
    );
  });

  it("rate limits per IP (>10/hour) and purges unused stale DCR clients after 24h", async () => {
    const prevTrustProxy = process.env.TASKDESK_TRUST_PROXY;
    process.env.TASKDESK_TRUST_PROXY = "1";
    try {
      await enableRemoteMcp();
      const { app } = createApp();

      for (let i = 0; i < 10; i++) {
        const res = await app.request("/api/oauth/register", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "198.51.100.42",
          },
          body: JSON.stringify({
            client_name: `Client ${i}`,
            redirect_uris: [`http://127.0.0.1:${40000 + i}/cb`],
          }),
        });
        expect(res.status).toBe(201);
      }
      const limited = await app.request("/api/oauth/register", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.42",
        },
        body: JSON.stringify({
          client_name: "Client 10",
          redirect_uris: ["http://127.0.0.1:40010/cb"],
        }),
      });
      expect(limited.status).toBe(429);

      // Age one unused DCR client past 24h and verify purgeExpiredOAuthState removes it
      const [sample] = await db
        .select()
        .from(schema.oauthClientTable)
        .where(eq(schema.oauthClientTable.createdVia, "dcr"))
        .limit(1);
      expect(sample).toBeDefined();
      if (!sample) throw new Error("expected a DCR client row");
      await db
        .update(schema.oauthClientTable)
        .set({ createdAt: new Date(Date.now() - 25 * 60 * 60_000) })
        .where(eq(schema.oauthClientTable.id, sample.id));

      await purgeExpiredOAuthState();
      const after = await db
        .select()
        .from(schema.oauthClientTable)
        .where(eq(schema.oauthClientTable.id, sample.id));
      expect(after).toHaveLength(0);
    } finally {
      if (prevTrustProxy === undefined) delete process.env.TASKDESK_TRUST_PROXY;
      else process.env.TASKDESK_TRUST_PROXY = prevTrustProxy;
    }
  });
});
