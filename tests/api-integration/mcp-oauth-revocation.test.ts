import { createRequire } from "node:module";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getConfiguredAgentOrigin,
  reloadAuthConfiguration,
} from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { transitionPersonLifecycleInTransaction } from "../../apps/api/src/identity/person-lifecycle";
import { createApp } from "../../apps/api/src/index";
import * as grantRepository from "../../apps/api/src/mcp-oauth/grant.repository";
import { revokeAllGrantsForUserIn } from "../../apps/api/src/mcp-oauth/revoke-all";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  postForm,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";
import { nextClientIp } from "./helpers/organization-http";

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const bcrypt = apiRequire("bcryptjs") as {
  hash(value: string, rounds: number): Promise<string>;
};
const PASSWORD = "mcp-oauth-revocation-password";

type App = ReturnType<typeof createApp>["app"];

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
  await reloadAuthConfiguration();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function connect(staff?: Awaited<ReturnType<typeof createStaffUser>>) {
  const { client, secret } = await registerClient();
  const owner = staff ?? (await createStaffUser());
  const { app } = createApp();
  const flow = await runOAuthFlow(app, {
    client,
    secret,
    userId: owner.user.id,
    personId: owner.person.id,
  });
  return { app, client, secret, owner, flow };
}

async function grantState(grantId: string) {
  const [grant] = await db
    .select()
    .from(schema.oauthGrantTable)
    .where(eq(schema.oauthGrantTable.id, grantId));
  if (!grant) throw new Error("grant missing");
  const [key] = await db
    .select({ enabled: schema.apikeyTable.enabled })
    .from(schema.apikeyTable)
    .where(eq(schema.apikeyTable.id, grant.apiKeyId));
  const tokens = await db
    .select()
    .from(schema.oauthAccessTokenTable)
    .where(eq(schema.oauthAccessTokenTable.grantId, grantId));
  return { grant, keyEnabled: key?.enabled, accessTokens: tokens.length };
}

function refresh(app: App, clientId: string, token: string) {
  return postForm(app, "/api/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: clientId,
  });
}

async function deactivate(personId: string, active: boolean) {
  return db.transaction((tx) =>
    transitionPersonLifecycleInTransaction(
      tx,
      personId,
      active,
      "keep_memberships",
      { kind: "administrative" },
    ),
  );
}

describe("mcp oauth revocation: deactivation", () => {
  it("deactivation kills access and refresh in the same transaction", async () => {
    const { app, client, owner, flow } = await connect();
    expect((await grantState(flow.grantId)).accessTokens).toBeGreaterThan(0);
    await deactivate(owner.person.id, false);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).not.toBeNull();
    expect(state.grant.revokedReason).toBe("deactivation");
    expect(state.keyEnabled).toBe(false);
    expect(state.accessTokens).toBe(0);
    expect((await refresh(app, client.id, flow.refresh_token)).status).toBe(
      400,
    );
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({
      reason: "deactivation",
      detail: "deactivation",
    });
  });

  it("reactivation does not revive the grant or its refresh token; a new consent is required", async () => {
    const { app, client, owner, flow } = await connect();
    await deactivate(owner.person.id, false);
    await deactivate(owner.person.id, true);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).not.toBeNull();
    expect(state.keyEnabled).toBe(false);
    expect((await refresh(app, client.id, flow.refresh_token)).status).toBe(
      400,
    );
  });

  it("a failed revoke inside the deactivation transaction rolls the whole deactivation back", async () => {
    const { owner, flow } = await connect();
    await db.insert(schema.sessionTable).values({
      id: "revocation-session",
      token: "revocation-session-token",
      userId: owner.user.id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    vi.spyOn(grantRepository, "markGrantRevoked").mockRejectedValueOnce(
      new Error("revoke failed"),
    );
    await expect(deactivate(owner.person.id, false)).rejects.toThrow(
      "revoke failed",
    );
    const [person] = await db
      .select({ active: schema.personTable.active })
      .from(schema.personTable)
      .where(eq(schema.personTable.id, owner.person.id));
    expect(person?.active).toBe(true);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).toBeNull();
    expect(state.keyEnabled).toBe(true);
    const sessions = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, owner.user.id));
    expect(sessions).toHaveLength(1);
  });

  it("only the deactivated person's grants are revoked", async () => {
    const first = await connect();
    const second = await connect();
    await deactivate(first.owner.person.id, false);
    expect(
      (await grantState(first.flow.grantId)).grant.revokedAt,
    ).not.toBeNull();
    expect((await grantState(second.flow.grantId)).grant.revokedAt).toBeNull();
  });
});

describe("mcp oauth revocation: credential events", () => {
  it("MFA reset revokes the user's grants before the key rows are deleted", async () => {
    const { owner, flow } = await connect();
    const result = await db.transaction((tx) =>
      revokeAllGrantsForUserIn(tx, owner.user.id, "mfa_reset"),
    );
    expect(result.count).toBe(1);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedReason).toBe("security");
    const [audit] = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(audit?.after).toMatchObject({ detail: "mfa_reset" });
  });

  describe("through Better Auth", () => {
    async function passwordStaff() {
      const staff = await createStaffUser();
      await db.insert(schema.accountTable).values({
        id: `${staff.user.id}-account`,
        accountId: staff.user.id,
        providerId: "credential",
        userId: staff.user.id,
        password: await bcrypt.hash(PASSWORD, 4),
      });
      await ensureStaffPersonForUser(staff.user.id);
      return staff;
    }

    function authRequest(
      app: App,
      path: string,
      body: unknown,
      cookie?: string,
    ) {
      const origin = getConfiguredAgentOrigin();
      return app.request(`${origin}/api/auth${path}`, {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          origin,
          "content-type": "application/json",
          "x-forwarded-for": nextClientIp(),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
    }

    async function signIn(app: App, email: string) {
      const response = await authRequest(app, "/sign-in/email", {
        email,
        password: PASSWORD,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Host-tdk_agent_session="))
        ?.split(";", 1)[0] as string;
    }

    it("password change revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(
        app,
        "/change-password",
        {
          currentPassword: PASSWORD,
          newPassword: "replacement-password-42",
          revokeOtherSessions: false,
        },
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const state = await grantState(flow.grantId);
      expect(state.grant.revokedReason).toBe("security");
      expect(state.keyEnabled).toBe(false);
    });

    it("sign out everywhere revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(app, "/revoke-sessions", {}, cookie);
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedReason).toBe(
        "security",
      );
    });

    it("revoking the other sessions revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      await signIn(app, staff.user.email);
      const response = await authRequest(
        app,
        "/revoke-other-sessions",
        {},
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedAt).not.toBeNull();
    });

    it("ordinary logout keeps the grant", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(app, "/sign-out", {}, cookie);
      expect(response.status, await response.clone().text()).toBe(200);
      const state = await grantState(flow.grantId);
      expect(state.grant.revokedAt).toBeNull();
      expect(state.keyEnabled).toBe(true);
      const active = await db
        .select()
        .from(schema.oauthGrantTable)
        .where(
          and(
            eq(schema.oauthGrantTable.personId, staff.person.id),
            eq(schema.oauthGrantTable.id, flow.grantId),
          ),
        );
      expect(active).toHaveLength(1);
    });
  });
});
