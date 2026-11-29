import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { hashToken } from "../../apps/api/src/mcp-oauth/tokens";
import getNotificationInbox from "../../apps/api/src/notification/controllers/get-notification-inbox";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  postForm,
  registerClient,
  runOAuthFlow,
  type TokenBody,
} from "./helpers/mcp-oauth";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function connect(options: { isPublic?: boolean } = {}) {
  const { client, secret } = await registerClient(options);
  const staff = await createStaffUser();
  const { app } = createApp();
  const flow = await runOAuthFlow(app, {
    client,
    secret,
    userId: staff.user.id,
    personId: staff.person.id,
  });
  return { app, client, secret, staff, flow };
}

function refresh(
  app: ReturnType<typeof createApp>["app"],
  client: { id: string },
  token: string,
  secret?: string,
) {
  return postForm(app, "/api/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: client.id,
    client_secret: secret,
  });
}

async function grantRow(grantId: string) {
  const [grant] = await db
    .select()
    .from(schema.oauthGrantTable)
    .where(eq(schema.oauthGrantTable.id, grantId));
  if (!grant) throw new Error("grant missing");
  return grant;
}

async function keyEnabled(apiKeyId: string) {
  const [key] = await db
    .select({ enabled: schema.apikeyTable.enabled })
    .from(schema.apikeyTable)
    .where(eq(schema.apikeyTable.id, apiKeyId));
  return key?.enabled;
}

describe("mcp oauth refresh rotation", () => {
  it("refresh returns a new pair and the old refresh token is consumed", async () => {
    const { app, client, flow } = await connect();
    const response = await refresh(app, client, flow.refresh_token);
    expect(response.status).toBe(200);
    const next = (await response.json()) as TokenBody;
    expect(next.refresh_token).not.toBe(flow.refresh_token);
    expect(next.access_token).not.toBe(flow.access_token);
    const [old] = await db
      .select()
      .from(schema.oauthRefreshTokenTable)
      .where(
        eq(schema.oauthRefreshTokenTable.hash, hashToken(flow.refresh_token)),
      );
    expect(old?.consumedAt).not.toBeNull();
    const grant = await grantRow(flow.grantId);
    expect(grant.revokedAt).toBeNull();
    expect(grant.lastUsedAt).not.toBeNull();
    // Every refresh token ever issued keeps its row.
    expect(await db.select().from(schema.oauthRefreshTokenTable)).toHaveLength(
      2,
    );
  });

  it("R0 replay after R0 to R1 to R2 revokes the family", async () => {
    const { app, client, flow } = await connect();
    const r1 = (await (
      await refresh(app, client, flow.refresh_token)
    ).json()) as TokenBody;
    const r2 = (await (
      await refresh(app, client, r1.refresh_token)
    ).json()) as TokenBody;
    const replay = await refresh(app, client, flow.refresh_token);
    expect(replay.status).toBe(400);
    const grant = await grantRow(flow.grantId);
    expect(grant.revokedAt).not.toBeNull();
    expect(grant.revokedReason).toBe("reuse");
    expect(await keyEnabled(grant.apiKeyId)).toBe(false);
    expect(await db.select().from(schema.oauthAccessTokenTable)).toHaveLength(
      0,
    );
    // The live token of the family is dead too.
    expect((await refresh(app, client, r2.refresh_token)).status).toBe(400);
  });

  it("two parallel refreshes with the same token: exactly one wins, the family is revoked", async () => {
    const { app, client, flow } = await connect();
    const results = await Promise.all([
      refresh(app, client, flow.refresh_token),
      refresh(app, client, flow.refresh_token),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([
      200, 400,
    ]);
    const grant = await grantRow(flow.grantId);
    expect(grant.revokedReason).toBe("reuse");
    expect(await keyEnabled(grant.apiKeyId)).toBe(false);
    const winner = results.find((response) => response.status === 200);
    const issued = (await winner?.json()) as TokenBody;
    expect((await refresh(app, client, issued.refresh_token)).status).toBe(400);
  });

  it("refresh after the idle cap fails", async () => {
    const { app, client, flow } = await connect();
    await db
      .update(schema.oauthGrantTable)
      .set({ refreshIdleExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("refresh after the absolute cap fails", async () => {
    const { app, client, flow } = await connect();
    await db
      .update(schema.oauthGrantTable)
      .set({ absoluteExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("lowering the absolute cap ends an existing grant on next refresh", async () => {
    const { app, client, flow } = await connect();
    await db
      .update(schema.oauthGrantTable)
      .set({ createdAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAbsoluteSec: 3_600 });
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("lowering the idle cap ends a grant that has been quiet longer than the new cap", async () => {
    const { app, client, flow } = await connect();
    await db
      .update(schema.oauthGrantTable)
      .set({ createdAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthRefreshIdleSec: 3_600 });
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("refresh refused for an inactive owner", async () => {
    const { app, client, flow, staff } = await connect();
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, staff.person.id));
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("refresh refused once the grant key is disabled", async () => {
    const { app, client, flow } = await connect();
    const grant = await grantRow(flow.grantId);
    await db
      .update(schema.apikeyTable)
      .set({ enabled: false })
      .where(eq(schema.apikeyTable.id, grant.apiKeyId));
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
  });

  it("a disabled client's existing grants stop refreshing", async () => {
    const { app, client, flow } = await connect();
    await db
      .update(schema.oauthClientTable)
      .set({ enabled: false })
      .where(eq(schema.oauthClientTable.id, client.id));
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(401);
  });

  it("a refresh token issued to client A is refused for client B and does not consume it", async () => {
    const { app, client, flow } = await connect();
    const { client: other } = await registerClient();
    expect((await refresh(app, other, flow.refresh_token)).status).toBe(400);
    const [row] = await db
      .select()
      .from(schema.oauthRefreshTokenTable)
      .where(
        eq(schema.oauthRefreshTokenTable.hash, hashToken(flow.refresh_token)),
      );
    expect(row?.consumedAt).toBeNull();
    expect((await grantRow(flow.grantId)).revokedAt).toBeNull();
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(200);
  });

  it("refresh reuse notifies the user and instance admins", async () => {
    const { app, client, flow, staff } = await connect();
    const admin = await createStaffUser("admin");
    const bystander = await createStaffUser();
    await refresh(app, client, flow.refresh_token);
    expect((await refresh(app, client, flow.refresh_token)).status).toBe(400);
    const inboxFor = (userId: string) =>
      getNotificationInbox({
        userId,
        credentialCanReadTask: true,
        filter: "all",
        limit: 50,
      });
    const isReuse = (item: { type: string; title: string | null }) =>
      item.type === "security_alert" &&
      item.title === "A connected app was signed out";
    for (const user of [staff.user, admin.user]) {
      const inbox = await inboxFor(user.id);
      expect(inbox.data.filter(isReuse)).toHaveLength(1);
      expect(inbox.unreadCount).toBe(1);
    }
    expect((await inboxFor(bystander.user.id)).data.filter(isReuse)).toEqual(
      [],
    );
    const actions = (
      await db
        .select({ action: schema.auditLogTable.action })
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.entityId, flow.grantId))
    ).map((row) => row.action);
    expect(actions).toContain("mcp_oauth.refresh_reuse_detected");
    expect(actions).toContain("mcp_oauth.grant_revoked");
  });
});

describe("mcp oauth revoke endpoint", () => {
  function revoke(
    app: ReturnType<typeof createApp>["app"],
    body: Record<string, string | undefined>,
  ) {
    return postForm(app, "/api/oauth/revoke", body);
  }

  it("revoke endpoint revokes by access or refresh token and is idempotent (RFC 7009)", async () => {
    const first = await connect();
    expect(
      (
        await revoke(first.app, {
          token: first.flow.access_token,
          client_id: first.client.id,
        })
      ).status,
    ).toBe(200);
    const grant = await grantRow(first.flow.grantId);
    expect(grant.revokedReason).toBe("user");
    expect(await keyEnabled(grant.apiKeyId)).toBe(false);
    // Repeating it, and revoking an unknown token, is still 200.
    expect(
      (
        await revoke(first.app, {
          token: first.flow.refresh_token,
          client_id: first.client.id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await revoke(first.app, {
          token: "tdr_unknown",
          client_id: first.client.id,
        })
      ).status,
    ).toBe(200);
    const revocations = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(revocations).toHaveLength(1);

    const second = await connect();
    expect(
      (
        await revoke(second.app, {
          token: second.flow.refresh_token,
          client_id: second.client.id,
        })
      ).status,
    ).toBe(200);
    expect((await grantRow(second.flow.grantId)).revokedAt).not.toBeNull();
    expect(
      (await refresh(second.app, second.client, second.flow.refresh_token))
        .status,
    ).toBe(400);
  });

  it("revoke with wrong client credentials does not revoke", async () => {
    const { app, client, flow } = await connect({ isPublic: false });
    const wrongSecret = await revoke(app, {
      token: flow.refresh_token,
      client_id: client.id,
      client_secret: "tds_wrong",
    });
    expect(wrongSecret.status).toBe(401);
    expect((await grantRow(flow.grantId)).revokedAt).toBeNull();
    // Another authenticated client cannot revoke this client's token either.
    const { client: other } = await registerClient();
    const crossClient = await revoke(app, {
      token: flow.refresh_token,
      client_id: other.id,
    });
    expect(crossClient.status).toBe(200);
    expect((await grantRow(flow.grantId)).revokedAt).toBeNull();
    expect(
      await db
        .select()
        .from(schema.oauthAccessTokenTable)
        .where(
          and(
            eq(schema.oauthAccessTokenTable.grantId, flow.grantId),
            eq(schema.oauthAccessTokenTable.hash, hashToken(flow.access_token)),
          ),
        ),
    ).toHaveLength(1);
  });
});
