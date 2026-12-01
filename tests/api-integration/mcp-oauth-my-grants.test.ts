import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getConfiguredAgentOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  enableRemoteMcp,
  postForm,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";
import { signUpUser } from "./helpers/organization-http";

const HOST = new URL(getConfiguredAgentOrigin()).host;

type Listed = {
  id: string;
  clientName: string;
  capabilities: string[];
  lastUsedAt: string | null;
  createdAt: string;
};

async function personOf(userId: string) {
  const [person] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId));
  if (!person) throw new Error("person missing");
  return person;
}

async function world() {
  await resetTestDatabase();
  const { app } = createApp();
  const alice = await signUpUser(app);
  const bob = await signUpUser(app);
  await enableRemoteMcp();
  const { client } = await registerClient();
  const connect = async (who: typeof alice) =>
    runOAuthFlow(app, {
      client,
      userId: who.user.id,
      personId: (await personOf(who.user.id)).id,
    });
  return { app, alice, bob, client, connect };
}

type World = Awaited<ReturnType<typeof world>>;

const list = (w: World, cookie: string) =>
  w.app.request("/api/me/connected-apps", { headers: { cookie, host: HOST } });

const revoke = (w: World, cookie: string, id: string) =>
  csrfRequest(
    w.app,
    `/api/me/connected-apps/${id}/revoke`,
    { method: "POST", headers: { cookie } },
    cookie,
  );

let w: World;
beforeEach(async () => {
  w = await world();
});

describe("mcp oauth connected apps", () => {
  it("lists only my grants", async () => {
    const mine = await w.connect(w.alice);
    await w.connect(w.bob);
    const response = await list(w, w.alice.cookie);
    expect(response.status).toBe(200);
    const { connectedApps } = (await response.json()) as {
      connectedApps: Listed[];
    };
    expect(connectedApps.map((app) => app.id)).toEqual([mine.grantId]);
    expect(connectedApps[0]?.clientName).toBe("Fixture connector");
    expect(connectedApps[0]?.capabilities.length).toBeGreaterThan(0);
  });

  it("hides idle-expired and key-disabled grants", async () => {
    const idle = await w.connect(w.alice);
    const disabled = await w.connect(w.alice);
    const live = await w.connect(w.alice);
    await db
      .update(schema.oauthGrantTable)
      .set({ refreshIdleExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.oauthGrantTable.id, idle.grantId));
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, disabled.grantId));
    await db
      .update(schema.apikeyTable)
      .set({ enabled: false })
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    const { connectedApps } = (await (
      await list(w, w.alice.cookie)
    ).json()) as { connectedApps: Listed[] };
    expect(connectedApps.map((app) => app.id)).toEqual([live.grantId]);
  });

  it("requires a session", async () => {
    const response = await w.app.request("/api/me/connected-apps", {
      headers: { host: HOST },
    });
    expect(response.status).toBe(401);
  });

  it("revoking my grant kills its access and refresh tokens", async () => {
    const flow = await w.connect(w.alice);
    const response = await revoke(w, w.alice.cookie, flow.grantId);
    expect(response.status).toBe(200);
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect(grant?.revokedReason).toBe("user");
    const [key] = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
    const [tokens] = await db
      .select({ n: count() })
      .from(schema.oauthAccessTokenTable);
    expect(tokens?.n).toBe(0);
    const refreshed = await postForm(w.app, "/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: flow.refresh_token,
      client_id: w.client.id,
    });
    expect(refreshed.status).toBe(400);
    const { connectedApps } = (await (
      await list(w, w.alice.cookie)
    ).json()) as { connectedApps: Listed[] };
    expect(connectedApps).toEqual([]);
  });

  it("cannot revoke another person's grant", async () => {
    const theirs = await w.connect(w.bob);
    const response = await revoke(w, w.alice.cookie, theirs.grantId);
    expect(response.status).toBe(404);
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, theirs.grantId));
    expect(grant?.revokedAt).toBeNull();
  });

  it("oauth keys are not listed or revocable as personal API keys", async () => {
    const flow = await w.connect(w.alice);
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    const keys = await w.app.request("/api/me/api-keys", {
      headers: { cookie: w.alice.cookie, host: HOST },
    });
    const { apiKeys } = (await keys.json()) as { apiKeys: { id: string }[] };
    expect(apiKeys.map((key) => key.id)).not.toContain(grant?.apiKeyId);
    const manual = await csrfRequest(
      w.app,
      `/api/me/api-keys/${grant?.apiKeyId}/revoke`,
      { method: "POST", headers: { cookie: w.alice.cookie } },
      w.alice.cookie,
    );
    expect(manual.status).toBe(404);
    const [after] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect(after?.revokedAt).toBeNull();
  });
});
