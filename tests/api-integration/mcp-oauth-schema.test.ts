import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  oauthAccessTokenTable,
  oauthClientTable,
  oauthGrantTable,
  oauthRefreshTokenTable,
} from "../../apps/api/src/database/schema";
import { DEFAULT_DCR_ALLOWED_HOSTS } from "../../apps/api/src/mcp-oauth/redirect-uri";
import { getMcpOAuthSettings } from "../../apps/api/src/mcp-oauth/settings";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import { createStaffUser } from "./helpers/mcp-oauth";

const override = vi.hoisted(() => ({ row: null as unknown }));
vi.mock(
  "../../apps/api/src/mcp-oauth/settings.repository",
  async (original) => {
    const actual =
      await original<
        typeof import("../../apps/api/src/mcp-oauth/settings.repository")
      >();
    return {
      ...actual,
      readMcpOAuthSettingsRow: async () =>
        (override.row as Awaited<
          ReturnType<typeof actual.readMcpOAuthSettingsRow>
        > | null) ?? actual.readMcpOAuthSettingsRow(),
    };
  },
);

async function insertKey(
  personId: string,
  userId: string,
  options: { grantId?: string; isMcp?: boolean; workspaceId?: string } = {},
) {
  const id = `key-${randomUUID()}`;
  const now = new Date();
  await db.insert(schema.apikeyTable).values({
    id,
    referenceId: userId,
    userId,
    key: "$argon2id$fixture",
    name: "oauth schema fixture",
    start: id.slice(0, 12),
    prefix: "tdk_",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(apiKeyExtensionTable).values({
    apikeyId: id,
    personId: options.workspaceId ? null : personId,
    workspaceId: options.workspaceId ?? null,
    isMcp: options.isMcp ?? true,
    origin: "oauth",
    oauthGrantId: options.grantId ?? randomUUID(),
  });
  return id;
}

async function insertGrant(personId: string, apiKeyId: string) {
  const [client] = await db
    .insert(oauthClientTable)
    .values({
      clientName: "Fixture",
      redirectUris: ["https://client.example.com/cb"],
      isPublic: true,
    })
    .returning();
  if (!client) throw new Error("client fixture missing");
  const [grant] = await db
    .insert(oauthGrantTable)
    .values({
      clientId: client.id,
      personId,
      apiKeyId,
      refreshIdleExpiresAt: new Date(Date.now() + 1000),
      absoluteExpiresAt: new Date(Date.now() + 2000),
    })
    .returning();
  if (!grant) throw new Error("grant fixture missing");
  return grant;
}

beforeEach(async () => {
  override.row = null;
  await resetTestDatabase();
});

describe("mcp oauth schema", () => {
  it("api_key_mcp_requires_person still holds for an oauth-origin key", async () => {
    const member = await createWorkspaceMember();
    const { person, user } = await createStaffUser();
    await expect(
      insertKey(person.id, user.id, {
        isMcp: true,
        workspaceId: member.workspace.id,
      }),
    ).rejects.toThrow();
    // The same row owned by a person is fine.
    await expect(insertKey(person.id, user.id)).resolves.toBeTruthy();
  });

  it("origin and oauth_grant_id live on api_key_extension", async () => {
    const columns = await db.execute<{
      table_name: string;
      column_name: string;
    }>(
      sql`SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name IN ('origin', 'oauth_grant_id')
            AND table_name IN ('api_key', 'apikey')`,
    );
    const found = columns.rows.map(
      (row) => `${row.table_name}.${row.column_name}`,
    );
    expect(found.sort()).toEqual(["api_key.oauth_grant_id", "api_key.origin"]);
  });

  it("rejects an oauth origin without a grant id and a manual key with one", async () => {
    const { person, user } = await createStaffUser();
    const id = await insertKey(person.id, user.id);
    await expect(
      db
        .update(apiKeyExtensionTable)
        .set({ oauthGrantId: null })
        .where(eq(apiKeyExtensionTable.apikeyId, id)),
    ).rejects.toThrow();
    await expect(
      db
        .update(apiKeyExtensionTable)
        .set({ origin: "manual" })
        .where(eq(apiKeyExtensionTable.apikeyId, id)),
    ).rejects.toThrow();
  });

  it("oauth_grant.api_key_id is unique", async () => {
    const { person, user } = await createStaffUser();
    const keyId = await insertKey(person.id, user.id);
    const grant = await insertGrant(person.id, keyId);
    await expect(
      db.insert(oauthGrantTable).values({
        clientId: grant.clientId,
        personId: person.id,
        apiKeyId: keyId,
        refreshIdleExpiresAt: new Date(Date.now() + 1000),
        absoluteExpiresAt: new Date(Date.now() + 2000),
      }),
    ).rejects.toThrow();
  });

  it("deleting a grant cascades its tokens and refresh rows", async () => {
    const { person, user } = await createStaffUser();
    const keyId = await insertKey(person.id, user.id);
    const grant = await insertGrant(person.id, keyId);
    await db.insert(oauthRefreshTokenTable).values({
      hash: "refresh-hash",
      grantId: grant.id,
      familyId: grant.familyId,
    });
    await db.insert(oauthAccessTokenTable).values({
      hash: "access-hash",
      grantId: grant.id,
      expiresAt: new Date(Date.now() + 1000),
    });
    await db.delete(oauthGrantTable).where(eq(oauthGrantTable.id, grant.id));
    expect(await db.select().from(oauthRefreshTokenTable)).toHaveLength(0);
    expect(await db.select().from(oauthAccessTokenTable)).toHaveLength(0);
  });

  it("remote MCP is off by default with the default caps", async () => {
    await db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", setupCompletedAt: new Date() })
      .onConflictDoNothing();
    expect(await getMcpOAuthSettings()).toEqual({
      enabled: false,
      allowedOrigins: [],
      dcrAllowedHosts: [...DEFAULT_DCR_ALLOWED_HOSTS],
      accessTtlSec: 900,
      refreshIdleSec: 604_800,
      absoluteSec: 2_592_000,
    });
  });

  it("the database refuses a cap above the default", async () => {
    await db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", setupCompletedAt: new Date() })
      .onConflictDoNothing();
    await expect(
      db.update(schema.instanceSettingTable).set({ mcpOauthAccessTtlSec: 901 }),
    ).rejects.toThrow();
  });

  it("the database accepts any positive lowered cap and refuses zero", async () => {
    await db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", setupCompletedAt: new Date() })
      .onConflictDoNothing();
    await db.update(schema.instanceSettingTable).set({
      mcpOauthAccessTtlSec: 30,
      mcpOauthRefreshIdleSec: 600,
      mcpOauthAbsoluteSec: 1_800,
    });
    const [row] = await db
      .select({
        access: schema.instanceSettingTable.mcpOauthAccessTtlSec,
        idle: schema.instanceSettingTable.mcpOauthRefreshIdleSec,
        absolute: schema.instanceSettingTable.mcpOauthAbsoluteSec,
      })
      .from(schema.instanceSettingTable);
    expect(row).toEqual({ access: 30, idle: 600, absolute: 1_800 });
    await expect(
      db.update(schema.instanceSettingTable).set({ mcpOauthAccessTtlSec: 0 }),
    ).rejects.toThrow();
  });

  it("getMcpOAuthSettings clamps a cap above the default and keeps a lowered one", async () => {
    override.row = {
      enabled: true,
      allowedOrigins: ["https://claude.ai"],
      accessTtlSec: 86_400,
      refreshIdleSec: 3_600,
      absoluteSec: Number.NaN,
    };
    expect(await getMcpOAuthSettings()).toEqual({
      enabled: true,
      allowedOrigins: ["https://claude.ai"],
      dcrAllowedHosts: [...DEFAULT_DCR_ALLOWED_HOSTS],
      accessTtlSec: 900,
      refreshIdleSec: 3_600,
      absoluteSec: 2_592_000,
    });
  });
});
