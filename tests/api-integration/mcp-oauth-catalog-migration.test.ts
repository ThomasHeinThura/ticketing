import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import {
  getDatabase,
  getDatabasePool,
  schema,
} from "../../apps/api/src/database";
import { migrateWithMembershipProvenanceCutover } from "../../apps/api/src/database/migrate-membership-provenance";
import { createApp } from "../../apps/api/src/index";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import { mcpResourceUrl } from "../../apps/api/src/mcp-oauth/config";
import { hashToken } from "../../apps/api/src/mcp-oauth/tokens";
import { CURRENT_MCP_TOOL_CATALOG_VERSION } from "../../apps/api/src/mcp-oauth/tool-catalog";
import { assertDisposableTestDatabaseUrl } from "./helpers/disposable-database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import {
  pkcePair,
  postForm,
  REDIRECT_URI,
  type TokenBody,
} from "./helpers/mcp-oauth";
import {
  callTool,
  connect,
  enableRemoteMcp,
  listToolNames,
  registerClient,
  toolJson,
} from "./helpers/mcp-remote";

const migrationsFolder = fileURLToPath(
  new URL("../../apps/api/drizzle/", import.meta.url),
);

it("preserves populated OAuth requests, codes and grants through the catalog migration", async () => {
  const base = process.env.TASKDESK_DATABASE_URL ?? "";
  assertDisposableTestDatabaseUrl(base);
  const name = `oauth_catalog_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(base);
  url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.toString() });
  const beforeFolder = await mkdtemp(join(tmpdir(), "taskdesk-pre-catalog-"));
  let pool: ReturnType<typeof getDatabasePool> | undefined;
  let created = false;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = `/${name}`;
    vi.stubEnv("TASKDESK_DATABASE_URL", url.toString());
    pool = getDatabasePool();
    expect(new URL(pool.options.connectionString ?? "").pathname).toBe(
      `/${name}`,
    );

    const journal = JSON.parse(
      await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8"),
    ) as {
      entries: Array<{ tag: string }>;
    };
    const boundary = journal.entries.findIndex(
      ({ tag }) => tag === "0258_mcp_oauth_tool_catalog",
    );
    expect(
      journal.entries.slice(boundary - 1, boundary + 4).map(({ tag }) => tag),
    ).toEqual([
      "0257_mcp_project_field_edits",
      "0258_mcp_oauth_tool_catalog",
      "0259_mcp_project_resource_reads",
      "0260_project_resource_pagination_indexes",
      "0261_mcp_project_roster_reads",
    ]);
    const entries = journal.entries.slice(0, boundary);
    await mkdir(join(beforeFolder, "meta"));
    await writeFile(
      join(beforeFolder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries }),
    );
    await Promise.all(
      entries.map(({ tag }) =>
        copyFile(
          join(migrationsFolder, `${tag}.sql`),
          join(beforeFolder, `${tag}.sql`),
        ),
      ),
    );

    const database = getDatabase();
    const migrationPool = pool;
    const migrate = (folder: string) =>
      migrateWithMembershipProvenanceCutover({
        database,
        pool: migrationPool,
        migrationsFolder: folder,
      });
    await migrate(beforeFolder);
    await enableRemoteMcp();

    const { user, workspace } = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const [person] = await database
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id));
    if (!person) throw new Error("Fixture person missing");
    const registered = await registerClient();
    const { client, secret } = registered;
    const key = await createPersonalApiKey(
      { userId: user.id },
      {
        name: "Legacy OAuth grant",
        isMcp: true,
        capabilities: ["project:read"],
      },
    );
    const personId = person.id;
    const requestId = randomUUID();
    const grantId = randomUUID();
    const expiresAt = new Date(Date.now() + 300_000);
    const original = pkcePair();
    const pending = pkcePair();
    const accessToken = "tdo_catalog_test_access";
    const refreshToken = "tdr_catalog_test_refresh";
    const priorCode = "tdc_catalog_test_code";
    const resource = mcpResourceUrl();

    await pool.query(
      `INSERT INTO oauth_authorization_request
        (id, client_id, redirect_uri, code_challenge, resource, bound_user_id, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        requestId,
        client.id,
        REDIRECT_URI,
        pending.challenge,
        resource,
        user.id,
        expiresAt,
      ],
    );
    await pool.query(
      `INSERT INTO oauth_auth_code
        (code_hash, client_id, user_id, person_id, redirect_uri, code_challenge, resource, capabilities, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, '["project:read"]', $8)`,
      [
        hashToken(priorCode),
        client.id,
        user.id,
        personId,
        REDIRECT_URI,
        original.challenge,
        resource,
        expiresAt,
      ],
    );
    await pool.query(
      `INSERT INTO oauth_grant (id, client_id, person_id, api_key_id, refresh_idle_expires_at, absolute_expires_at)
        VALUES ($1, $2, $3, $4, $5, $5)`,
      [grantId, client.id, personId, key.id, expiresAt],
    );
    await pool.query(
      "INSERT INTO oauth_access_token (hash, grant_id, expires_at) VALUES ($1, $2, $3)",
      [hashToken(accessToken), grantId, expiresAt],
    );

    await pool.query(
      "INSERT INTO oauth_refresh_token (hash, grant_id, family_id) VALUES ($1, $2, $2)",
      [hashToken(refreshToken), grantId],
    );

    await migrate(migrationsFolder);
    const [legacyRequest] = await database
      .select({
        toolCatalogVersion:
          schema.oauthAuthorizationRequestTable.toolCatalogVersion,
      })
      .from(schema.oauthAuthorizationRequestTable)
      .where(eq(schema.oauthAuthorizationRequestTable.id, requestId));
    const [legacyGrant] = await database
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, grantId));
    expect(legacyRequest?.toolCatalogVersion).toBe(0);
    expect(legacyGrant?.toolCatalogVersion).toBe(0);
    const { app } = createApp();
    const assertLegacyTools = async (token: string) => {
      const tools = await listToolNames(app, token);
      expect(tools).toContain("get_project");
      for (const tool of [
        "get_project_health",
        "list_project_prerequisites",
        "list_project_members",
        "list_project_member_candidates",
      ])
        expect(tools).not.toContain(tool);
      const result = await callTool(app, token, "get_project", {
        projectId: project.id,
      });
      expect(toolJson(result.result)).toMatchObject({ id: project.id });
    };
    const exchange = async (code: string, verifier: string) => {
      const response = await postForm(app, "/api/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: client.id,
        client_secret: secret,
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as TokenBody).access_token;
    };
    await assertLegacyTools(accessToken);
    const refreshed = await postForm(app, "/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: client.id,
      client_secret: secret,
    });
    expect(refreshed.status).toBe(200);
    await assertLegacyTools(
      ((await refreshed.json()) as TokenBody).access_token,
    );
    await assertLegacyTools(await exchange(priorCode, original.verifier));
    const approved = await issueAuthCode({
      requestId,
      userId: user.id,
      capabilities: ["project:read"],
      stepUpId: null,
    });
    await assertLegacyTools(await exchange(approved.code, pending.verifier));

    // A grant consented after 0261 starts at the current catalog, while the migrated
    // grant above remains pinned at version zero through refresh and code exchange.
    const current = await connect(
      app,
      { userId: user.id, personId },
      ["project:read", "project:manage_members"],
      { client: registered },
    );
    const currentTools = await listToolNames(app, current.access_token);
    for (const tool of [
      "list_project_prerequisites",
      "list_project_members",
      "list_project_member_candidates",
    ])
      expect(currentTools).toContain(tool);
    const [currentGrant] = await database
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, current.grantId));
    expect(currentGrant?.toolCatalogVersion).toBe(
      CURRENT_MCP_TOOL_CATALOG_VERSION,
    );
    const [migratedGrant] = await database
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, grantId));
    expect(migratedGrant?.toolCatalogVersion).toBe(0);
  } finally {
    try {
      await pool?.end();
    } finally {
      vi.unstubAllEnvs();
      try {
        if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      } finally {
        await admin.end();
        await rm(beforeFolder, { recursive: true, force: true });
      }
    }
  }
}, 90_000);
