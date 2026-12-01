import { randomUUID } from "node:crypto";
import { CAPABILITY_NAMES, capabilityTier } from "@taskdesk/permissions";
import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  capabilitiesToPermissions,
  READ_ONLY_KEY_CAPABILITIES,
} from "../../apps/api/src/api-key/capability-set";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  oauthAuthCodeTable,
} from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  bindRequestToUser,
  createAuthorizationRequest,
} from "../../apps/api/src/mcp-oauth/authorize";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import { hashToken } from "../../apps/api/src/mcp-oauth/tokens";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  insertUsedStepUp,
  issueCodeFor,
  pkcePair,
  postForm,
  REDIRECT_URI,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";

const RESOURCE = "http://localhost:1337/api/mcp";
const instanceCapability = CAPABILITY_NAMES.find(
  (name) => capabilityTier(name) === "instance",
) as string;
const writeCapability = CAPABILITY_NAMES.find(
  (name) => capabilityTier(name) === "workspace" && !name.endsWith(":read"),
) as string;

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function exchange(
  client: { id: string },
  code: string,
  verifier: string,
  overrides: Record<string, string | undefined> = {},
) {
  const { app } = createApp();
  return postForm(app, "/api/oauth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: client.id,
    ...overrides,
  });
}

async function setup(options: { isPublic?: boolean } = {}) {
  const { client, secret } = await registerClient(options);
  const staff = await createStaffUser();
  const { verifier, challenge } = pkcePair();
  const code = await issueCodeFor({
    client,
    userId: staff.user.id,
    personId: staff.person.id,
    challenge,
  });
  return { client, secret, staff, verifier, challenge, code };
}

async function codeRows() {
  const [row] = await db.select({ n: count() }).from(oauthAuthCodeTable);
  return row?.n ?? 0;
}

describe("mcp oauth token endpoint: authorization_code", () => {
  it("wrong verifier fails and burns the code", async () => {
    const { client, code, verifier } = await setup();
    const wrong = await exchange(client, code, pkcePair().verifier);
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
    expect(await codeRows()).toBe(0);
    expect((await exchange(client, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("wrong redirect_uri fails", async () => {
    const { client, code, verifier } = await setup();
    const response = await exchange(client, code, verifier, {
      redirect_uri: "https://client.example.com/other",
    });
    expect(response.status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("replayed code fails", async () => {
    const { client, code, verifier } = await setup();
    expect((await exchange(client, code, verifier)).status).toBe(200);
    expect((await exchange(client, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(1);
  });

  it("an expired code fails", async () => {
    const { client, code, verifier } = await setup();
    await db
      .update(oauthAuthCodeTable)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await exchange(client, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("resource mismatch fails", async () => {
    const { client, code, verifier } = await setup();
    const response = await exchange(client, code, verifier, {
      resource: "https://elsewhere.example.com/api/mcp",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      "invalid_target",
    );
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("confidential client without secret fails, with secret passes", async () => {
    const { client, secret, staff } = await setup({ isPublic: false });
    expect(secret).toBeTruthy();
    const first = pkcePair();
    const noSecret = await exchange(
      client,
      await issueCodeFor({
        client,
        userId: staff.user.id,
        personId: staff.person.id,
        challenge: first.challenge,
      }),
      first.verifier,
    );
    expect(noSecret.status).toBe(401);
    const wrongSecret = await exchange(client, "unused", first.verifier, {
      client_secret: "tds_wrong",
    });
    expect(wrongSecret.status).toBe(401);
    const second = pkcePair();
    const withSecret = await exchange(
      client,
      await issueCodeFor({
        client,
        userId: staff.user.id,
        personId: staff.person.id,
        challenge: second.challenge,
      }),
      second.verifier,
      { client_secret: secret },
    );
    expect(withSecret.status).toBe(200);
    // client_secret_basic works too.
    const third = pkcePair();
    const { app } = createApp();
    const basic = await postForm(
      app,
      "/api/oauth/token",
      {
        grant_type: "authorization_code",
        code: await issueCodeFor({
          client,
          userId: staff.user.id,
          personId: staff.person.id,
          challenge: third.challenge,
        }),
        code_verifier: third.verifier,
        redirect_uri: REDIRECT_URI,
      },
      {
        authorization: `Basic ${Buffer.from(`${client.id}:${secret}`).toString("base64")}`,
      },
    );
    expect(basic.status).toBe(200);
  });

  it("public client needs only PKCE and refuses a secret", async () => {
    const { client, code, verifier } = await setup();
    const withSecret = await exchange(client, code, verifier, {
      client_secret: "tds_nonsense",
    });
    expect(withSecret.status).toBe(401);
    const { staff } = await setup();
    const flow = await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    expect(flow.token_type).toBe("Bearer");
    expect(flow.scope).toBe("mcp");
    expect(flow.expires_in).toBe(900);
    expect(flow.access_token.startsWith("tdo_")).toBe(true);
    expect(flow.refresh_token.startsWith("tdr_")).toBe(true);
  });

  it("grant key is is_mcp, origin oauth, expiresAt equals absolute expiry, capabilities are the consented subset", async () => {
    const { client, staff } = await setup();
    const flow = await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    if (!grant) throw new Error("grant missing");
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant.apiKeyId));
    const [extension] = await db
      .select()
      .from(apiKeyExtensionTable)
      .where(eq(apiKeyExtensionTable.apikeyId, grant.apiKeyId));
    expect(extension?.isMcp).toBe(true);
    expect(extension?.origin).toBe("oauth");
    expect(extension?.oauthGrantId).toBe(grant.id);
    expect(extension?.personId).toBe(staff.person.id);
    expect(key?.userId).toBe(staff.user.id);
    expect(key?.enabled).toBe(true);
    expect(key?.expiresAt?.getTime()).toBe(grant.absoluteExpiresAt.getTime());
    // The column is jsonb-backed text, so key order is not preserved; compare as objects.
    expect(JSON.parse(key?.permissions ?? "null")).toEqual(
      capabilitiesToPermissions([...READ_ONLY_KEY_CAPABILITIES]),
    );
    // 30 days by default.
    const span = grant.absoluteExpiresAt.getTime() - grant.createdAt.getTime();
    expect(Math.abs(span - 2_592_000_000)).toBeLessThan(60_000);
  });

  it("the grant key secret is not recoverable", async () => {
    const { client, staff } = await setup();
    const flow = await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.key.startsWith("$argon2id$")).toBe(true);
    expect(Object.keys(flow).sort()).toEqual(
      [
        "access_token",
        "expires_in",
        "grantId",
        "refresh_token",
        "scope",
        "token_type",
      ].sort(),
    );
    // Only digests are stored, and no table holds a plaintext token.
    const access = await db.select().from(schema.oauthAccessTokenTable);
    const refresh = await db.select().from(schema.oauthRefreshTokenTable);
    expect(access.map((row) => row.hash)).toEqual([
      hashToken(flow.access_token),
    ]);
    expect(refresh.map((row) => row.hash)).toEqual([
      hashToken(flow.refresh_token),
    ]);
    const stored = JSON.stringify([access, refresh, key]);
    expect(stored).not.toContain(flow.access_token);
    expect(stored).not.toContain(flow.refresh_token);
  });

  it("disabled client refused", async () => {
    const { client, code, verifier } = await setup();
    await db
      .update(schema.oauthClientTable)
      .set({ enabled: false })
      .where(eq(schema.oauthClientTable.id, client.id));
    expect((await exchange(client, code, verifier)).status).toBe(401);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("a code issued to client A is refused for client B", async () => {
    const { client: clientA, code, verifier } = await setup();
    const { client: clientB } = await registerClient();
    expect(clientA.id).not.toBe(clientB.id);
    expect((await exchange(clientB, code, verifier)).status).toBe(400);
    // The code is burnt for A as well.
    expect((await exchange(clientA, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("a code whose snapshot carries an instance-tier capability is refused", async () => {
    const { client } = await registerClient();
    const staff = await createStaffUser();
    const { verifier, challenge } = pkcePair();
    const code = `tdc_${randomUUID()}`;
    await db.insert(oauthAuthCodeTable).values({
      codeHash: hashToken(code),
      clientId: client.id,
      userId: staff.user.id,
      personId: staff.person.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      resource: RESOURCE,
      capabilities: [instanceCapability],
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await exchange(client, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("issueAuthCode refuses instance capabilities and a write grant without a step-up", async () => {
    const { client } = await registerClient();
    const staff = await createStaffUser();
    const request = async () => {
      const { id } = await createAuthorizationRequest({
        clientId: client.id,
        redirectUri: REDIRECT_URI,
        codeChallenge: pkcePair().challenge,
        resource: RESOURCE,
        state: null,
      });
      await bindRequestToUser(id, staff.user.id);
      return id;
    };
    await expect(
      issueAuthCode({
        requestId: await request(),
        userId: staff.user.id,
        capabilities: [instanceCapability],
        stepUpId: null,
      }),
    ).rejects.toThrow();
    await expect(
      issueAuthCode({
        requestId: await request(),
        userId: staff.user.id,
        capabilities: [writeCapability],
        stepUpId: null,
      }),
    ).rejects.toThrow();
    // With a step-up the same set is accepted and the audit row records it.
    const stepUpId = await insertUsedStepUp(staff.person.id, client.id, [
      writeCapability,
    ]);
    // A step-up for another client or another set is refused.
    await expect(
      issueAuthCode({
        requestId: await request(),
        userId: staff.user.id,
        capabilities: [writeCapability, instanceCapability],
        stepUpId,
      }),
    ).rejects.toThrow();
    const { code } = await issueAuthCode({
      requestId: await request(),
      userId: staff.user.id,
      capabilities: [writeCapability],
      stepUpId,
    });
    expect(code.startsWith("tdc_")).toBe(true);
  });

  it("grant_created is audited with the capabilities and no token", async () => {
    const { client, staff } = await setup();
    const flow = await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const rows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_created"));
    expect(rows).toHaveLength(1);
    const after = JSON.stringify(rows[0]?.after);
    expect(rows[0]?.entityId).toBe(flow.grantId);
    expect(after).toContain(READ_ONLY_KEY_CAPABILITIES[0] as string);
    expect(after).not.toContain("tdo_");
    expect(after).not.toContain("tdr_");
    expect(JSON.parse(after).stepUpUsed).toBe(false);
  });

  it("OAuth token issuance creates no better-auth session row", async () => {
    const { client, staff } = await setup();
    const [before] = await db.select({ n: count() }).from(schema.sessionTable);
    await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const [after] = await db.select({ n: count() }).from(schema.sessionTable);
    expect(after?.n).toBe(before?.n);
  });

  it("an inactive owner gets no grant", async () => {
    const { client, code, verifier, staff } = await setup();
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, staff.person.id));
    expect((await exchange(client, code, verifier)).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
  });

  it("rejects unsupported grant types and a missing client", async () => {
    const { client } = await registerClient();
    const { app } = createApp();
    const unsupported = await postForm(app, "/api/oauth/token", {
      grant_type: "password",
      client_id: client.id,
    });
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as { error: string }).error).toBe(
      "unsupported_grant_type",
    );
    const anonymous = await postForm(app, "/api/oauth/token", {
      grant_type: "authorization_code",
    });
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as { error: string }).error).toBe(
      "invalid_client",
    );
  });

  it("token endpoint returns 429 after the 10/min/IP class is exhausted", async () => {
    const { app } = createApp();
    const send = () =>
      postForm(
        app,
        "/api/oauth/token",
        { grant_type: "authorization_code", client_id: "nobody" },
        { "x-forwarded-for": "198.51.100.77" },
      );
    for (let attempt = 0; attempt < 10; attempt += 1)
      expect((await send()).status).toBe(401);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // The class is shared with revoke.
    const revoke = await postForm(
      app,
      "/api/oauth/revoke",
      { token: "tdr_x", client_id: "nobody" },
      { "x-forwarded-for": "198.51.100.77" },
    );
    expect(revoke.status).toBe(429);
    // Another address is unaffected.
    const other = await postForm(
      app,
      "/api/oauth/token",
      { grant_type: "authorization_code", client_id: "nobody" },
      { "x-forwarded-for": "198.51.100.78" },
    );
    expect(other.status).toBe(401);
  });
});
