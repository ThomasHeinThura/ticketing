import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import * as grantRepository from "../../apps/api/src/mcp-oauth/grant.repository";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  createStaffUser,
  enableRemoteMcp,
  issueCodeFor,
  pkcePair,
  postForm,
  REDIRECT_URI,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";

const BASE = "/api/instance/mcp";

type Settings = {
  enabled: boolean;
  allowedOrigins: string[];
  accessTtlSec: number;
  refreshIdleSec: number;
  absoluteSec: number;
  featureMcpEnabled: boolean;
};

function request(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  init?: RequestInit,
) {
  const r = withConfiguredAgentAuthority(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  return app.request(r.input, r.init);
}

const patch = (app: ReturnType<typeof createApp>["app"], body: unknown) =>
  request(app, `${BASE}/oauth-settings`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });

async function asAdmin() {
  const admin = await createStaffUser("admin");
  mockAuthenticatedSession(admin.user);
  return admin;
}

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mcp oauth admin settings", () => {
  it("refuses everyone but an instance administrator", async () => {
    const { app } = createApp();
    for (const role of [
      "owner",
      "admin",
      "lead",
      "member",
      "viewer",
    ] as const) {
      const { user } = await createWorkspaceMember({ role });
      mockAuthenticatedSession(user);
      for (const [method, path] of [
        ["GET", "oauth-settings"],
        ["PATCH", "oauth-settings"],
        ["GET", "grants"],
        ["POST", "revoke-all"],
      ] as const) {
        const response = await request(app, `${BASE}/${path}`, {
          method,
          ...(method === "PATCH" ? { body: JSON.stringify({}) } : {}),
        });
        expect(response.status, `${role} ${method} ${path}`).toBe(403);
      }
    }
  });

  it("an instance administrator reads the settings with the default maxima", async () => {
    await asAdmin();
    const { app } = createApp();
    const response = await request(app, `${BASE}/oauth-settings`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      enabled: true,
      featureMcpEnabled: true,
      accessTtlSec: 900,
      maxima: {
        accessTtlSec: 900,
        refreshIdleSec: 604_800,
        absoluteSec: 2_592_000,
      },
    });
  });

  it("a cap above the default is rejected, a lower one is stored and audited", async () => {
    await asAdmin();
    const { app } = createApp();
    for (const body of [
      { accessTtlSec: 901 },
      { refreshIdleSec: 604_801 },
      { absoluteSec: 2_592_001 },
    ])
      expect((await patch(app, body)).status, JSON.stringify(body)).toBe(422);
    const lowered = await patch(app, { accessTtlSec: 300, absoluteSec: 3600 });
    expect(lowered.status).toBe(200);
    expect(((await lowered.json()) as Settings).accessTtlSec).toBe(300);
    const [row] = await db.select().from(schema.instanceSettingTable);
    expect(row?.mcpOauthAccessTtlSec).toBe(300);
    expect(row?.mcpOauthAbsoluteSec).toBe(3600);
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.settings_updated"));
    expect(audits).toHaveLength(1);
  });

  it("allowed origins accept https origins only", async () => {
    await asAdmin();
    const { app } = createApp();
    for (const origin of [
      "http://claude.ai",
      "https://claude.ai/path",
      "https://user@claude.ai",
      "https://claude.ai/",
      "claude.ai",
      "javascript:alert(1)",
    ])
      expect(
        (await patch(app, { allowedOrigins: [origin] })).status,
        origin,
      ).toBe(422);
    const ok = await patch(app, {
      allowedOrigins: ["https://claude.ai", "https://claude.ai"],
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Settings).allowedOrigins).toEqual([
      "https://claude.ai",
    ]);
  });

  it("enabling needs feature.mcp", async () => {
    await asAdmin();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    await db.update(schema.instanceFeatureFlagTable).set({ enabled: false });
    const { invalidateFeatureFlagCache } = await import(
      "../../apps/api/src/feature-flag/enforce"
    );
    invalidateFeatureFlagCache();
    const { app } = createApp();
    expect((await patch(app, { enabled: true })).status).toBe(409);
  });

  it("turning the kill switch off revokes all grants and 404s the endpoints", async () => {
    const { client, secret } = await registerClient();
    const staff = await createStaffUser();
    const { app } = createApp();
    const flow = await runOAuthFlow(app, {
      client,
      secret,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    await asAdmin();
    const off = await patch(app, { enabled: false });
    expect(off.status).toBe(200);
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect(grant?.revokedReason).toBe("admin");
    const [key] = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(audits[0]?.after).toMatchObject({ detail: "kill_switch" });
    expect(
      (
        await postForm(app, "/api/oauth/token", {
          grant_type: "refresh_token",
          refresh_token: flow.refresh_token,
          client_id: client.id,
        })
      ).status,
    ).toBe(404);
    expect(
      (await request(app, "/.well-known/oauth-authorization-server")).status,
    ).toBe(404);
    // Switching it back on revives nothing.
    expect((await patch(app, { enabled: true })).status).toBe(200);
    const [after] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect(after?.revokedAt).not.toBeNull();
  });

  /** Holds the settings row lock in an open transaction until `release` is called. */
  async function holdSettingsLock(mode: "share" | "update") {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const done = db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(
          `select 1 from instance_setting where id = 'singleton' for ${mode}`,
        ),
      );
      if (mode === "update")
        await tx
          .update(schema.instanceSettingTable)
          .set({ mcpRemoteEnabled: false });
      locked();
      await gate;
    });
    await ready;
    return { release, done };
  }

  const settled = (promise: unknown) =>
    Promise.race([
      Promise.resolve(promise).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 400)),
    ]);

  it("a refresh that started before the switch-off is refused once it commits, and mints nothing", async () => {
    const { client, secret } = await registerClient();
    const staff = await createStaffUser();
    const { app } = createApp();
    const flow = await runOAuthFlow(app, {
      client,
      secret,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const before = await db.select().from(schema.oauthRefreshTokenTable);
    // The enabled guard already passed; the switch-off is pending (row locked, uncommitted).
    const held = await holdSettingsLock("update");
    const pending = postForm(app, "/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: flow.refresh_token,
      client_id: client.id,
      client_secret: secret,
    });
    expect(await settled(pending)).toBe(false);
    held.release();
    await held.done;
    expect((await pending).status).toBe(400);
    expect(await db.select().from(schema.oauthRefreshTokenTable)).toHaveLength(
      before.length,
    );
  });

  it("the switch-off waits for an in-flight token transaction, then revokes what it committed", async () => {
    const { client, secret } = await registerClient();
    const staff = await createStaffUser();
    const { app } = createApp();
    const flow = await runOAuthFlow(app, {
      client,
      secret,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    await asAdmin();
    const held = await holdSettingsLock("share");
    const off = patch(app, { enabled: false });
    expect(await settled(off)).toBe(false);
    // The in-flight transaction commits a new refresh token for the grant.
    await db.insert(schema.oauthRefreshTokenTable).values({
      hash: "late-refresh-token-hash",
      grantId: flow.grantId,
      familyId: flow.grantId,
    });
    held.release();
    await held.done;
    expect((await off).status).toBe(200);
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect(grant?.revokedAt).not.toBeNull();
    // A refresh token is only usable while its grant is live, and the grant is revoked.
    const [key] = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
  });

  it("the switch-off waits for a code exchange that is creating a grant, then revokes that grant", async () => {
    const { client, secret } = await registerClient();
    const staff = await createStaffUser();
    const { app } = createApp();
    await asAdmin();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: staff.user.id,
      personId: staff.person.id,
      challenge,
    });
    // Pause the exchange after it inserted the grant (uncommitted) while it holds the share lock.
    const original = grantRepository.insertGrant;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    vi.spyOn(grantRepository, "insertGrant").mockImplementation(
      async (...args) => {
        await original(...args);
        inserted();
        await gate;
      },
    );
    const exchange = postForm(app, "/api/oauth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.id,
      client_secret: secret,
    });
    await insertedSignal;
    const off = patch(app, { enabled: false });
    expect(await settled(off)).toBe(false);
    release();
    expect((await exchange).status).toBe(200);
    expect((await off).status).toBe(200);
    const grants = await db.select().from(schema.oauthGrantTable);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.revokedAt).not.toBeNull();
    const [key] = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grants[0]?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
  });

  it("lists active grants and revoke all ends every grant and audits it", async () => {
    const { client, secret } = await registerClient();
    const { app } = createApp();
    const grantIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const staff = await createStaffUser();
      grantIds.push(
        (
          await runOAuthFlow(app, {
            client,
            secret,
            userId: staff.user.id,
            personId: staff.person.id,
          })
        ).grantId,
      );
    }
    const admin = await asAdmin();
    const listed = await request(app, `${BASE}/grants`);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      grants: Array<{ id: string; clientName: string }>;
    };
    expect(body.grants.map((g) => g.id).sort()).toEqual([...grantIds].sort());
    expect(JSON.stringify(body)).not.toMatch(/token|secret|hash/iu);
    const revoked = await request(app, `${BASE}/revoke-all`, {
      method: "POST",
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revoked: 2 });
    expect(
      (
        (await (await request(app, `${BASE}/grants`)).json()) as {
          grants: unknown[];
        }
      ).grants,
    ).toHaveLength(0);
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grants_revoked_all"));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actorId).toBe(admin.user.id);
  });
});
