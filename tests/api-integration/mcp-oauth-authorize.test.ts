import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { READ_ONLY_KEY_CAPABILITIES } from "../../apps/api/src/api-key/capability-set";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import {
  bindRequestToUser,
  createAuthorizationRequest,
  loadRequest,
} from "../../apps/api/src/mcp-oauth/authorize";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  pkcePair,
  REDIRECT_URI,
  registerClient,
} from "./helpers/mcp-oauth";

const RESOURCE = "http://localhost:1337/api/mcp";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function authorize(
  overrides: Record<string, string | undefined> = {},
  clientId?: string,
) {
  const { client } = clientId
    ? { client: { id: clientId } }
    : await registerClient();
  const params = new URLSearchParams();
  const query: Record<string, string | undefined> = {
    response_type: "code",
    client_id: client.id,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkcePair().challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    state: "abc123",
    ...overrides,
  };
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) params.set(key, value);
  const { app } = createApp();
  return app.request(`/api/oauth/authorize?${params.toString()}`, {
    redirect: "manual",
  });
}

describe("mcp oauth authorize", () => {
  it("rejects unknown client", async () => {
    const response = await authorize({}, "no-such-client");
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("rejects redirect_uri not registered, never redirecting to it", async () => {
    for (const redirect_uri of [
      "https://evil.example.com/callback",
      // RF2: case, trailing slash, userinfo, plain http, query and a different port.
      "https://CLIENT.example.com/callback",
      "https://client.example.com/callback/",
      "https://good@client.example.com/callback",
      "http://client.example.com/callback",
      "https://client.example.com/callback?x=1",
      "https://client.example.com:8443/callback",
    ]) {
      const response = await authorize({ redirect_uri });
      expect(response.status, redirect_uri).toBe(400);
      expect(response.headers.get("location"), redirect_uri).toBeNull();
    }
  });

  it("rejects code_challenge_method plain", async () => {
    const response = await authorize({ code_challenge_method: "plain" });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("state")).toBe("abc123");
  });

  it("rejects missing code_challenge", async () => {
    const response = await authorize({ code_challenge: undefined });
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("invalid_request");
  });

  it("defaults omitted resource to the MCP URL and rejects any other resource", async () => {
    const omitted = await authorize({ resource: undefined });
    expect(omitted.status).toBe(302);
    expect(omitted.headers.get("location")).toContain(
      "/agent/oauth/consent?request=",
    );

    for (const resource of [
      "",
      "https://elsewhere.example.com/api/mcp",
      `${RESOURCE}/`,
    ]) {
      const response = await authorize({ resource });
      const location = new URL(response.headers.get("location") ?? "");
      expect(location.searchParams.get("error"), String(resource)).toBe(
        "invalid_target",
      );
    }
  });

  it("MC-3: valid request stores server-side and redirects with only the request id", async () => {
    const { challenge } = pkcePair();
    const response = await authorize({ code_challenge: challenge });
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    const target = new URL(location, "http://localhost:1337");
    expect(target.pathname).toBe("/agent/oauth/consent");
    expect([...target.searchParams.keys()]).toEqual(["request"]);
    expect(location).not.toContain(challenge);
    expect(location).not.toContain("abc123");
    const id = target.searchParams.get("request") ?? "";
    const [row] = await db
      .select()
      .from(schema.oauthAuthorizationRequestTable)
      .where(eq(schema.oauthAuthorizationRequestTable.id, id));
    expect(row?.codeChallenge).toBe(challenge);
    expect(row?.redirectUri).toBe(REDIRECT_URI);
    expect(row?.resource).toBe(RESOURCE);
    expect(row?.state).toBe("abc123");
    expect(row?.boundUserId).toBeNull();
  });

  it("answers 404 when remote MCP is off", async () => {
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    expect((await authorize()).status).toBe(404);
  });

  it("request expires after 10 minutes", async () => {
    const { client } = await registerClient();
    const created = new Date(Date.now() - 11 * 60_000);
    const { id } = await createAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: pkcePair().challenge,
      resource: RESOURCE,
      state: null,
      now: created,
    });
    expect(await loadRequest(id)).toBeNull();
    expect(
      await loadRequest(id, new Date(created.getTime() + 9 * 60_000)),
    ).not.toBeNull();
    const { user } = await createStaffUser();
    expect(await bindRequestToUser(id, user.id)).toBe("not_found");
  });

  it("a second signed-in user cannot take over a bound request", async () => {
    const { client } = await registerClient();
    const first = await createStaffUser();
    const second = await createStaffUser();
    const { id } = await createAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: pkcePair().challenge,
      resource: RESOURCE,
      state: null,
    });
    expect(await bindRequestToUser(id, first.user.id)).toBe("bound");
    expect(await bindRequestToUser(id, second.user.id)).toBe(
      "already_bound_other_user",
    );
    // The first user can come back (reload); the second still cannot get a code.
    expect(await bindRequestToUser(id, first.user.id)).toBe("bound");
    await expect(
      issueAuthCode({
        requestId: id,
        userId: second.user.id,
        capabilities: [...READ_ONLY_KEY_CAPABILITIES],
        stepUpId: null,
      }),
    ).rejects.toThrow();
    const [row] = await db
      .select()
      .from(schema.oauthAuthorizationRequestTable)
      .where(eq(schema.oauthAuthorizationRequestTable.id, id));
    expect(row?.boundUserId).toBe(first.user.id);
    expect(row?.consumedAt).toBeNull();
  });
});
