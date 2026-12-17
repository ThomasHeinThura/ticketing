import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import { transitionPersonLifecycleInTransaction } from "../../apps/api/src/identity/repository";
import { createApp } from "../../apps/api/src/index";
import { revokeGrant } from "../../apps/api/src/mcp-oauth/revoke";
import {
  type AccessTokenRefusal,
  verifyAccessToken,
} from "../../apps/api/src/mcp-oauth/verify-access-token";
import { lockPendingActionLifecycle } from "../../apps/api/src/pending-action/lifecycle-invalidation";
import { mockAnonymousSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { issueCodeFor, pkcePair } from "./helpers/mcp-oauth";
import {
  connect,
  createStaffUser,
  enableRemoteMcp,
  registerClient,
  rpc,
} from "./helpers/mcp-remote";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function granted() {
  const staff = await createStaffUser();
  const { app } = createApp();
  const token = await connect(app, {
    userId: staff.user.id,
    personId: staff.person.id,
  });
  return { staff, app, token };
}

async function refusal(token: string, now?: Date) {
  const result = await verifyAccessToken(token, now);
  return result.ok ? "ok" : (result.reason as AccessTokenRefusal);
}

describe("verifyAccessToken (spec 6.4)", () => {
  it("accepts a fresh token for an active staff owner", async () => {
    const { token, staff } = await granted();
    const result = await verifyAccessToken(token.access_token);
    expect(result).toMatchObject({
      ok: true,
      userId: staff.user.id,
      personId: staff.person.id,
      grantId: token.grantId,
    });
  });

  it("migrates pre-expansion OAuth request, code and grant rows to version zero", async () => {
    const { staff } = await granted();
    const { client } = await registerClient();
    const { challenge } = pkcePair();
    await issueCodeFor({
      client,
      userId: staff.user.id,
      personId: staff.person.id,
      challenge,
    });
    const migration = await readFile(
      new URL(
        "../../apps/api/drizzle/0258_mcp_oauth_tool_catalog.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const tables = [
      "oauth_authorization_request",
      "oauth_auth_code",
      "oauth_grant",
    ] as const;
    await db.transaction(async (tx) => {
      const counts: number[] = [];
      for (const table of tables) {
        await tx.execute(sql`CREATE TEMP TABLE ${sql.identifier(table)} ON COMMIT DROP AS
          SELECT * FROM public.${sql.identifier(table)}`);
        await tx.execute(
          sql`ALTER TABLE pg_temp.${sql.identifier(table)} DROP COLUMN tool_catalog_version`,
        );
        const before = await tx.execute<{ total: number }>(
          sql`SELECT count(*)::int AS total FROM pg_temp.${sql.identifier(table)}`,
        );
        const count = before.rows[0]?.total ?? 0;
        expect(count).toBeGreaterThan(0);
        counts.push(count);
      }
      for (const statement of migration.split("--> statement-breakpoint"))
        await tx.execute(sql.raw(statement));
      for (const [index, table] of tables.entries()) {
        const after = await tx.execute<{ tool_catalog_version: number }>(
          sql`SELECT tool_catalog_version FROM pg_temp.${sql.identifier(table)}`,
        );
        expect(after.rows).toHaveLength(counts[index] ?? 0);
        expect(after.rows.every((row) => row.tool_catalog_version === 0)).toBe(
          true,
        );
      }
    });
  });

  it("an unknown token is refused", async () => {
    expect(await refusal("tdo_unknown")).toBe("unknown");
    expect(await refusal("not-even-prefixed")).toBe("unknown");
  });

  it("an expired token is refused", async () => {
    const { token } = await granted();
    expect(
      await refusal(token.access_token, new Date(Date.now() + 3_600_000)),
    ).toBe("expired");
  });

  it("a revoked grant is refused", async () => {
    const { token } = await granted();
    await revokeGrant(token.grantId, "user");
    // Revocation deletes the access tokens, so the token is gone altogether.
    expect(["unknown", "grant_revoked"]).toContain(
      await refusal(token.access_token),
    );
  });

  it("a revoked grant whose token row survived is refused", async () => {
    const { token } = await granted();
    await db
      .update(schema.oauthGrantTable)
      .set({ revokedAt: new Date(), revokedReason: "admin" });
    expect(await refusal(token.access_token)).toBe("grant_revoked");
  });

  it("a disabled grant key is refused", async () => {
    const { token } = await granted();
    await db.update(schema.apikeyTable).set({ enabled: false });
    expect(await refusal(token.access_token)).toBe("key_disabled");
  });

  it("an expired key is refused", async () => {
    const { token } = await granted();
    await db
      .update(schema.apikeyTable)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await refusal(token.access_token)).toBe("key_expired");
  });

  it("a banned owner is refused", async () => {
    const { token, staff } = await granted();
    await db
      .update(schema.userTable)
      .set({ banned: true })
      .where(eq(schema.userTable.id, staff.user.id));
    expect(await refusal(token.access_token)).toBe("owner_banned");
  });

  it("an inactive owner is refused", async () => {
    const { token, staff } = await granted();
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, staff.person.id));
    expect(await refusal(token.access_token)).toBe("owner_inactive");
  });

  it("a non-staff owner is refused", async () => {
    const { token, staff } = await granted();
    await db
      .update(schema.personTable)
      .set({ side: "customer" })
      .where(eq(schema.personTable.id, staff.person.id));
    expect(await refusal(token.access_token)).toBe("owner_not_staff");
  });

  it("a lowered idle cap refuses an existing token", async () => {
    const { token } = await granted();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthRefreshIdleSec: 60 });
    expect(
      await refusal(token.access_token, new Date(Date.now() + 120_000)),
    ).toBe("idle");
  });

  it("a lowered absolute cap refuses an existing token", async () => {
    const { token } = await granted();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAbsoluteSec: 60 });
    expect(
      await refusal(token.access_token, new Date(Date.now() + 120_000)),
    ).toBe("absolute");
  });

  it("reactivating a deactivated person does not revive the grant or its key", async () => {
    const { token, staff, app } = await granted();
    const transition = (active: boolean) =>
      db.transaction(async (tx) => {
        await lockPendingActionLifecycle(tx);
        await transitionPersonLifecycleInTransaction(
          tx,
          staff.person.id,
          active,
          "keep_memberships",
          { kind: "administrative" },
        );
      });
    await transition(false);
    // Deactivation revokes the grant, disables its key and deletes its access tokens.
    expect(await refusal(token.access_token)).toBe("unknown");
    await transition(true);
    expect(await refusal(token.access_token)).toBe("unknown");
    const [grant] = await db
      .select({
        revokedReason: schema.oauthGrantTable.revokedReason,
        apiKeyId: schema.oauthGrantTable.apiKeyId,
      })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    expect(grant?.revokedReason).toBe("deactivation");
    const [key] = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
    expect(
      (await rpc(app, token.access_token, { id: 1, method: "tools/list" }))
        .status,
    ).toBe(401);
  });
});

describe("a tdo_ token works only on /api/mcp", () => {
  async function bearer(
    app: ReturnType<typeof createApp>["app"],
    path: string,
    token: string,
    headers: Record<string, string> = {},
  ) {
    mockAnonymousSession();
    return app.request(path, {
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
  }

  it("is refused on /api/work-items, /api/me/api-keys and /api/me/identity", async () => {
    const { app, token } = await granted();
    for (const path of [
      "/api/work-items/search",
      "/api/me/api-keys",
      "/api/me/identity",
      "/api/mcp/workspaces",
      // Asset reads resolve bearer or cookie on their own path; the prefix guard applies there too.
      "/api/asset/00000000-0000-0000-0000-000000000000",
    ])
      expect((await bearer(app, path, token.access_token)).status, path).toBe(
        401,
      );
  });

  it("is refused in x-api-key and with a hand-set transport header", async () => {
    const { app, token } = await granted();
    mockAnonymousSession();
    const viaHeader = await app.request("/api/me/identity", {
      headers: { "x-api-key": token.access_token },
    });
    expect(viaHeader.status).toBe(401);
    const forged = await bearer(app, "/api/me/identity", token.access_token, {
      "x-mcp-transport": "1",
      "x-mcp-grant-id": token.grantId,
    });
    expect(forged.status).toBe(401);
  });

  it("is refused on the portal host", async () => {
    const { app, token } = await granted();
    const response = await bearer(app, "/api/me/identity", token.access_token, {
      host: "portal.localhost:5174",
    });
    expect([401, 403, 404]).toContain(response.status);
  });

  it("cannot approve a pending action through the pending-actions routes", async () => {
    const { app, token } = await granted();
    mockAnonymousSession();
    const response = await app.request(
      "/api/me/pending-actions/00000000-0000-4000-8000-000000000000/approve",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.access_token}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(response.status).toBe(401);
  });

  it("the discarded grant key secret is no tdk_ key anywhere", async () => {
    const { app, staff } = await granted();
    const [key] = await db.select().from(schema.apikeyTable);
    // Whatever the stored hash is, the visible start is not a usable secret.
    const guess = `${key?.prefix ?? "tdk_"}${key?.start ?? "x"}`;
    mockAnonymousSession();
    const response = await app.request("/api/me/identity", {
      headers: { "x-api-key": guess },
    });
    expect(response.status).toBe(401);
    expect(staff.user.id).toBeTruthy();
  });

  it("a normal tdk_ key keeps working and is refused on /api/mcp", async () => {
    const { app, staff } = await granted();
    const key = await createPersonalApiKey(
      { userId: staff.user.id },
      { name: "plain", isMcp: true },
    );
    mockAnonymousSession();
    const identity = await app.request("/api/me/identity", {
      headers: { "x-api-key": key.key },
    });
    expect(identity.status).toBe(200);
    const onMcp = await rpc(app, key.key, { id: 1, method: "tools/list" });
    expect(onMcp.status).toBe(401);
  });
});
