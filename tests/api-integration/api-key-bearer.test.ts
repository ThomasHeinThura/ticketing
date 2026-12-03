import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import { apiKeyExtensionTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import { signUpUser } from "./helpers/organization-http";
import { mintStepUpToken, STEP_UP_TOKEN_HEADER } from "./helpers/step-up";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

/**
 * API keys presented as `Authorization: Bearer <key>`.
 *
 * These two assertions were rescued from device-authorization.test.ts, which
 * issue #6 deleted along with the `deviceAuthorization()` plugin. They do NOT
 * belong to the device flow: they cover TaskDesk's own credential resolution in
 * apps/api/src/utils/authenticate-api-request.ts, which accepts an API key on
 * either the Authorization header or x-api-key.
 *
 * That matters because #6 also removed better-auth's `bearer()` plugin. bearer()
 * published the raw SESSION token in a CORS-exposed response header; it has
 * nothing to do with API keys. Deleting the surrounding file without keeping
 * these would have quietly dropped coverage of a retained control while
 * removing an unrelated one — so they live here instead.
 */
function hashApiKeyForTest(key: string): string {
  return createHash("sha256")
    .update(key)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("API integration: API key bearer authentication", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("authenticates a valid API key presented as a Bearer token", async () => {
    const member = await createWorkspaceMember();

    const rawKey = `taskdesk_test_${randomUUID()}`;
    const hashed = hashApiKeyForTest(rawKey);
    const now = new Date();

    await db.insert(schema.apikeyTable).values({
      referenceId: member.user.id,
      userId: member.user.id,
      key: hashed,
      name: "api key bearer test",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      // Key capability subsets are explicit; a null stored scope clamps to nothing.
      permissions: JSON.stringify({ project: ["read"] }),
      createdAt: now,
      updatedAt: now,
    });

    const { app } = createApp();
    const res = await app.request(
      `/api/project?workspaceId=${encodeURIComponent(member.workspace.id)}`,
      { headers: { Authorization: `Bearer ${rawKey}` } },
    );

    expect(res.status).toBe(200);

    // AK-2: a legacy SHA-256 row is rewritten to Argon2id on first use (same row, same key).
    const rows = await db
      .select()
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.userId, member.user.id));
    expect(rows.length).toBe(1);
    expect(rows[0]?.key).not.toBe(hashed);
    expect(rows[0]?.key.startsWith("$argon2id$")).toBe(true);
  });

  it("rejects an unknown Bearer token rather than falling back to anything else", async () => {
    const member = await createWorkspaceMember();
    const { app } = createApp();

    const res = await app.request(
      `/api/project?workspaceId=${encodeURIComponent(member.workspace.id)}`,
      { headers: { Authorization: "Bearer taskdesk_not_a_real_key" } },
    );

    expect(res.status).toBe(401);
  });

  it("rejects a malformed Authorization header", async () => {
    const member = await createWorkspaceMember();
    const { app } = createApp();

    const res = await app.request(
      `/api/project?workspaceId=${encodeURIComponent(member.workspace.id)}`,
      { headers: { Authorization: "Bearer" } },
    );

    expect(res.status).toBe(401);
  });

  it("AK-8: issues a tdk_-prefixed API key and authenticates requests as Authorization: Bearer tdk_...", async () => {
    const member = await createWorkspaceMember();
    const created = await createPersonalApiKey(
      { userId: member.user.id },
      { name: "Bearer prefix check", capabilities: ["project:read"] },
    );
    expect(created.key.startsWith("tdk_")).toBe(true);

    const { app } = createApp();
    const res = await app.request(
      `/api/project?workspaceId=${encodeURIComponent(member.workspace.id)}`,
      { headers: { Authorization: `Bearer ${created.key}` } },
    );
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("AK-1 / MC-1: creates personal keys under /api/me/api-keys with an explicit subset and workspace service keys under /api/workspaces/{id}/api-keys", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);
    const workspaceRes = await createWorkspaceNative(app, owner.cookie, {
      name: "Key ownership workspace",
    });
    expect(workspaceRes.status).toBe(200);
    const workspaceId = ((await workspaceRes.json()) as { id: string }).id;

    const personalRes = await csrfRequest(
      app,
      "/api/me/api-keys",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: owner.cookie },
        body: JSON.stringify({
          name: "Agent MCP subset",
          isMcp: true,
          capabilities: ["project:read", "work_item:read"],
        }),
      },
      owner.cookie,
    );
    expect(personalRes.status, await personalRes.clone().text()).toBe(201);
    const personalBody = (await personalRes.json()) as {
      id: string;
      key: string;
      kind: string;
      isMcp: boolean;
      capabilities: string[];
    };
    expect(personalBody.key.startsWith("tdk_")).toBe(true);
    expect(personalBody.kind).toBe("personal");
    expect(personalBody.isMcp).toBe(true);
    expect(personalBody.capabilities).toEqual([
      "project:read",
      "work_item:read",
    ]);

    const [personalExt] = await db
      .select()
      .from(apiKeyExtensionTable)
      .where(eq(apiKeyExtensionTable.apikeyId, personalBody.id));
    expect(personalExt?.personId).toBeTruthy();
    expect(personalExt?.workspaceId).toBeNull();
    expect(personalExt?.isMcp).toBe(true);

    const servicePayload = {
      name: "Workspace CI",
      capabilities: ["workspace:read"],
    };
    const stepUpToken = await mintStepUpToken(
      app,
      owner.cookie,
      "service_key_create",
      { workspaceId, ...servicePayload },
    );
    expect(stepUpToken).toBeTruthy();

    const serviceRes = await csrfRequest(
      app,
      `/api/workspaces/${workspaceId}/api-keys`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: owner.cookie,
          [STEP_UP_TOKEN_HEADER]: stepUpToken as string,
        },
        body: JSON.stringify(servicePayload),
      },
      owner.cookie,
    );
    expect(serviceRes.status, await serviceRes.clone().text()).toBe(201);
    const serviceBody = (await serviceRes.json()) as {
      id: string;
      kind: string;
      isMcp: boolean;
    };
    expect(serviceBody.kind).toBe("service");
    expect(serviceBody.isMcp).toBe(false);

    const [serviceExt] = await db
      .select()
      .from(apiKeyExtensionTable)
      .where(eq(apiKeyExtensionTable.apikeyId, serviceBody.id));
    expect(serviceExt?.workspaceId).toBe(workspaceId);
    expect(serviceExt?.personId).toBeNull();
    expect(serviceExt?.isMcp).toBe(false);
  });

  it("AK-10 / MC-21: enforces CHECK (NOT is_mcp OR person_id IS NOT NULL) in PostgreSQL and rejects isMcp on service key creation", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);
    const workspaceRes = await createWorkspaceNative(app, owner.cookie, {
      name: "Service MCP reject",
    });
    expect(workspaceRes.status).toBe(200);
    const workspaceId = ((await workspaceRes.json()) as { id: string }).id;

    const badServiceRes = await csrfRequest(
      app,
      `/api/workspaces/${workspaceId}/api-keys`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: owner.cookie },
        body: JSON.stringify({
          name: "Forbidden MCP service key",
          capabilities: ["workspace:read"],
          isMcp: true,
        }),
      },
      owner.cookie,
    );
    expect(badServiceRes.status).toBe(400);

    const rawApikeyId = `ak_${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      id: rawApikeyId,
      referenceId: workspaceId,
      userId: owner.user.id,
      key: hashApiKeyForTest(`tdk_check_${randomUUID()}`),
      name: "Direct constraint check",
      start: "tdk_check_db",
      prefix: "tdk_",
      permissions: JSON.stringify({ workspace: ["read"] }),
      createdAt: now,
      updatedAt: now,
    });

    let caught: unknown;
    try {
      await db.insert(apiKeyExtensionTable).values({
        apikeyId: rawApikeyId,
        workspaceId,
        personId: null,
        isMcp: true,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    const pgError =
      (caught as { cause?: { code?: string; constraint?: string } })?.cause ??
      (caught as { code?: string; constraint?: string });
    expect(pgError.code).toBe("23514");
    expect(pgError.constraint).toBe("api_key_mcp_requires_person");
  });
});
