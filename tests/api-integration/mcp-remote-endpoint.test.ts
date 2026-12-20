import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  idempotencyKeyTable,
} from "../../apps/api/src/database/schema";
import { mcpToolInvocationTable } from "../../apps/api/src/database/schema-mcp-telemetry";
import { createApp } from "../../apps/api/src/index";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import { mcpResourceUrl } from "../../apps/api/src/mcp-oauth/config";
import { makeInProcessFetch } from "../../apps/api/src/mcp-oauth/in-process-fetch";
import { revokeGrant } from "../../apps/api/src/mcp-oauth/revoke";
import { CURRENT_MCP_TOOL_CATALOG_VERSION } from "../../apps/api/src/mcp-oauth/tool-catalog";
import { revokeProjectCreatorGrantsForProject } from "../../apps/api/src/project/project-creator-grant";
import { createCalendar } from "../../apps/api/src/service-calendar/repository";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture, grantProjectRole } from "./helpers/fixtures";
import {
  createAuthorizationRequest,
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
  rpc,
  toolJson,
  WRITE_GRANT_CAPABILITIES,
} from "./helpers/mcp-remote";
import {
  addCanonicalMember,
  addMember,
  createItem,
  setupWorld,
} from "./helpers/reach-world";

async function storedIdempotencyBody(key: string): Promise<unknown> {
  const rows = await db
    .select({ body: idempotencyKeyTable.responseBody })
    .from(idempotencyKeyTable)
    .where(eq(idempotencyKeyTable.key, key));
  expect(rows).toHaveLength(1);
  return rows[0]?.body;
}

async function withWriteReplayFailure<T>(
  request: () => Promise<T>,
): Promise<T> {
  await db.execute(sql`
      CREATE OR REPLACE FUNCTION test_fail_write_replay() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.key = 'test-write-storage-failure' AND NEW.state = 'done' THEN
          RAISE EXCEPTION 'test replay storage failure';
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
  try {
    await db.execute(sql`CREATE TRIGGER test_fail_write_replay
        BEFORE UPDATE ON idempotency_key
        FOR EACH ROW EXECUTE FUNCTION test_fail_write_replay()`);
    return await request();
  } finally {
    await db.execute(
      sql`DROP TRIGGER IF EXISTS test_fail_write_replay ON idempotency_key`,
    );
    await db.execute(sql`DROP FUNCTION test_fail_write_replay()`);
  }
}

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

async function personOf(userId: string) {
  const [person] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId));
  if (!person) throw new Error("person missing");
  return { userId, personId: person.id };
}

async function seedProjectMilestone(projectId: string) {
  const [milestone] = await db
    .insert(schema.milestoneTable)
    .values({
      projectId,
      name: "Existing milestone",
      date: new Date("2026-12-20T00:00:00.000Z"),
      customerVisible: false,
    })
    .returning();
  if (!milestone) throw new Error("seed milestone missing");
  return milestone;
}

async function expectLegacyProjectUpdateToolsHidden(input: {
  app: ReturnType<typeof createApp>["app"];
  accessToken: string;
  tools: string[];
  workspaceId: string;
  projectId: string;
  milestoneId: string;
  keyPrefix: string;
}) {
  const calls: Record<string, Record<string, unknown>> = {
    update_project_summary: {
      idempotencyKey: `${input.keyPrefix}-summary`,
      changes: { objective: "Legacy objective" },
      expected: { objective: null },
    },
    update_project_health: {
      idempotencyKey: `${input.keyPrefix}-health`,
      changes: { health: "green" },
      expected: { health: null },
    },
    create_milestone: {
      idempotencyKey: `${input.keyPrefix}-milestone-create`,
      name: "Legacy milestone",
      date: "2026-12-21T00:00:00.000Z",
      customerVisible: false,
    },
    update_milestone: {
      idempotencyKey: `${input.keyPrefix}-milestone-update`,
      milestoneId: input.milestoneId,
      changes: { name: "Legacy milestone edit" },
      expected: {
        name: "Existing milestone",
        date: "2026-12-20T00:00:00.000Z",
        reachedAt: null,
        customerVisible: false,
      },
    },
    create_project_prerequisite: {
      idempotencyKey: `${input.keyPrefix}-prerequisite-create`,
      title: "Refused prerequisite",
      ownerSide: "us",
    },
    create_project_document_link: {
      idempotencyKey: `${input.keyPrefix}-document-link-create`,
      url: "https://docs.example.test/refused.pdf",
      title: "Refused document link",
    },
    update_project_prerequisite: {
      idempotencyKey: `${input.keyPrefix}-prerequisite-update`,
      prerequisiteId: "missing-prerequisite",
      changes: { title: "Refused" },
      expected: {
        title: "Original",
        ownerSide: "us",
        dueDate: null,
        isBlocking: false,
        completedAt: null,
      },
    },
    update_project_document_link: {
      idempotencyKey: `${input.keyPrefix}-document-link-update`,
      documentLinkId: "missing-document-link",
      changes: { title: "Refused document link edit" },
    },
    delete_project_document_link: {
      idempotencyKey: `${input.keyPrefix}-document-link-delete`,
      documentLinkId: "missing-document-link",
    },
    delete_project_prerequisite: {
      idempotencyKey: `${input.keyPrefix}-prerequisite-delete`,
      prerequisiteId: "missing-prerequisite",
    },
    delete_milestone: {
      idempotencyKey: `${input.keyPrefix}-milestone-delete`,
      milestoneId: input.milestoneId,
    },
    add_project_stakeholder: {
      idempotencyKey: `${input.keyPrefix}-stakeholder-add`,
      personId: "missing-person",
      role: "Refused stakeholder",
      escalationOrder: 0,
    },
    update_project_stakeholder: {
      idempotencyKey: `${input.keyPrefix}-stakeholder-update`,
      stakeholderId: "missing-stakeholder",
      changes: { role: "Refused stakeholder" },
    },
    stand_down_project_stakeholder: {
      idempotencyKey: `${input.keyPrefix}-stakeholder-stand-down`,
      stakeholderId: "missing-stakeholder",
    },
    archive_project: {
      idempotencyKey: `${input.keyPrefix}-project-archive`,
    },
    unarchive_project: {
      idempotencyKey: `${input.keyPrefix}-project-unarchive`,
    },
    restore_project: {
      idempotencyKey: `${input.keyPrefix}-project-restore`,
    },
    reorder_projects: {
      idempotencyKey: `${input.keyPrefix}-project-reorder`,
      workspaceId: input.workspaceId,
      projects: [{ id: input.projectId, position: 0 }],
    },
  };
  for (const [name, args] of Object.entries(calls)) {
    expect(input.tools).not.toContain(name);
    const denied = await callTool(input.app, input.accessToken, name, {
      projectId: input.projectId,
      ...args,
    });
    expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);
  }
}

async function directApiForGrant(
  app: ReturnType<typeof createApp>["app"],
  grantId: string,
) {
  const [grant] = await db
    .select({
      apiKeyId: schema.oauthGrantTable.apiKeyId,
      clientId: schema.oauthGrantTable.clientId,
    })
    .from(schema.oauthGrantTable)
    .where(eq(schema.oauthGrantTable.id, grantId));
  if (!grant) throw new Error("OAuth grant missing");
  return makeInProcessFetch(app, {
    keyId: grant.apiKeyId,
    grantId,
    clientId: grant.clientId,
    clientIp: "127.0.0.1",
  });
}

/** The owner approves in the browser: a real session row plus the mocked session lookup. */
async function approveInBrowser(
  app: ReturnType<typeof createApp>["app"],
  user: Parameters<typeof mockAuthenticatedSession>[0],
  pendingActionId: string,
) {
  const now = new Date();
  await db
    .insert(schema.sessionTable)
    .values({
      id: `session-${user.id}`,
      token: `token-${user.id}`,
      userId: user.id,
      portal: "agent",
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  mockAuthenticatedSession(user);
  return app.request(`/api/me/pending-actions/${pendingActionId}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
}

const INITIALIZE = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
};

const WAVE_2_PROJECT_TOOLS = [
  "update_project_document_link",
  "delete_project_document_link",
  "delete_project_prerequisite",
  "delete_milestone",
  "add_project_stakeholder",
  "update_project_stakeholder",
  "stand_down_project_stakeholder",
  "archive_project",
  "unarchive_project",
  "restore_project",
  "reorder_projects",
  "list_project_state_templates",
  "create_project_state",
  "update_project_state",
  "archive_project_state",
  "preview_project_ownership",
  "update_project_ownership",
  "add_project_member",
  "update_project_member",
  "remove_project_member",
] as const;

describe("remote MCP endpoint", () => {
  it("initialize and tools/list work with a valid tdo_ token", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    const init = await rpc(app, token.access_token, INITIALIZE);
    expect(init.status).toBe(200);
    expect(
      (
        (await init.json()) as {
          result: { serverInfo: { name: string } };
        }
      ).result.serverInfo.name,
    ).toBe("taskdesk-mcp");
    const names = await listToolNames(app, token.access_token);
    expect(names).toContain("whoami");
    expect(names).toContain("list_workspaces");
    expect(names).toContain("get_work_item");
    expect(names).not.toContain("validate_import_bundle");
    expect(names.filter((name) => name.startsWith("import_bundle_"))).toEqual(
      [],
    );
  });

  it("preserves existing OAuth tools through refresh and requires consent for new tools", async () => {
    const world = await setupWorld();
    const person = await personOf(world.admin.user.id);
    const registered = await registerClient();
    const { app } = createApp();
    const capabilities = ["project:read", "project:update"];
    const prior = await connect(app, person, capabilities, {
      client: registered,
    });
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 0 })
      .where(eq(schema.oauthGrantTable.id, prior.grantId));
    const expectLegacyToolList = async (accessToken: string) => {
      const names = await listToolNames(app, accessToken);
      expect(names).toContain("get_project");
      expect(names).not.toContain("get_project_health");
      expect(names).not.toContain("update_project_health");
      const denied = await callTool(app, accessToken, "update_project_health", {
        projectId: world.project.id,
        changes: { health: "green" },
        expected: { health: null },
        idempotencyKey: "consent-required",
      });
      expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);
    };
    await expectLegacyToolList(prior.access_token);
    const refreshed = await postForm(app, "/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: prior.refresh_token,
      client_id: registered.client.id,
      client_secret: registered.secret,
    });
    expect(refreshed.status).toBe(200);
    const token = (await refreshed.json()) as TokenBody;
    await expectLegacyToolList(token.access_token);

    const current = await connect(app, person, capabilities, {
      client: registered,
    });
    const names = await listToolNames(app, current.access_token);
    expect(names).toEqual(
      expect.arrayContaining(["get_project_health", "update_project_health"]),
    );
    expect(
      toolJson(
        (
          await callTool(app, current.access_token, "update_project_health", {
            projectId: world.project.id,
            changes: { health: "green" },
            expected: { health: null },
            idempotencyKey: "current-catalog-consent",
          })
        ).result,
      ),
    ).toEqual({ health: "green" });
  });

  it("keeps a pre-upgrade authorization request on its original tool catalog", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const { client, secret } = await registerClient();
    const { verifier, challenge } = pkcePair();
    const { id } = await createAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      resource: mcpResourceUrl(),
      state: null,
    });
    await db
      .update(schema.oauthAuthorizationRequestTable)
      .set({ toolCatalogVersion: 0, boundUserId: world.admin.user.id })
      .where(eq(schema.oauthAuthorizationRequestTable.id, id));
    const { code } = await issueAuthCode({
      requestId: id,
      userId: world.admin.user.id,
      capabilities: ["project:read"],
      stepUpId: null,
    });
    const response = await postForm(app, "/api/oauth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.id,
      client_secret: secret,
    });
    expect(response.status).toBe(200);
    const token = (await response.json()) as TokenBody;
    const names = await listToolNames(app, token.access_token);
    expect(names).toContain("get_project");
    expect(names).not.toContain("get_project_health");
  });

  it("keeps Wave 2 project tools behind catalog version 7", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const capabilities = [
      "project:read",
      "project:update",
      "project:archive",
      "project:manage_settings",
      "project:manage_members",
    ];
    const prior = await connect(app, person, capabilities);
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 6 })
      .where(eq(schema.oauthGrantTable.id, prior.grantId));

    const priorNames = await listToolNames(app, prior.access_token);
    for (const tool of WAVE_2_PROJECT_TOOLS)
      expect(priorNames).not.toContain(tool);
    const denied = await callTool(
      app,
      prior.access_token,
      "list_project_state_templates",
      { projectId: world.project.id },
    );
    expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);

    const current = await connect(app, person, capabilities);
    const [grant] = await db
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, current.grantId));
    expect(grant?.toolCatalogVersion).toBe(CURRENT_MCP_TOOL_CATALOG_VERSION);
    const currentNames = await listToolNames(app, current.access_token);
    for (const tool of WAVE_2_PROJECT_TOOLS)
      expect(currentNames).toContain(tool);
  });

  it("pages project resources within reach and preserves their stored field values", async () => {
    const world = await setupWorld();
    const foreign = await setupWorld();
    const person = await personOf(world.admin.user.id);
    const { app } = createApp();
    const reader = await connect(app, person, ["project:read"]);
    const projectId = world.project.id;
    await db.insert(schema.prerequisiteTable).values([
      {
        id: "prerequisite-a",
        projectId,
        title: "Access approved",
        ownerSide: "customer",
        isBlocking: true,
      },
      {
        id: "prerequisite-b",
        projectId,
        title: "Input confirmed",
        ownerSide: "us",
      },
      {
        id: "prerequisite-c",
        projectId: foreign.project.id,
        title: "Foreign",
        ownerSide: "us",
      },
    ]);
    await db.insert(schema.stakeholderTable).values(
      ["a", "b"].map((suffix) => ({
        id: `stakeholder-${suffix}`,
        projectId,
        personId: person.personId,
        role: "Untrusted:Role",
        escalationOrder: suffix === "a" ? 1 : 2,
        escalationWaitMinutes: 30,
      })),
    );
    await db.insert(schema.documentLinkTable).values(
      ["a", "b"].map((suffix) => ({
        id: `document-link-${suffix}`,
        projectId,
        url: `https://example.test/service-design-${suffix}`,
        title: "Service design",
        kind: "design" as const,
      })),
    );
    const examples = [
      ["list_project_prerequisites", "prerequisites", "prerequisite"],
      ["list_project_stakeholders", "stakeholders", "stakeholder"],
      ["list_project_document_links", "document-links", "document-link"],
    ] as const;

    for (const [tool, kind, id] of examples) {
      const page = await callTool(app, reader.access_token, tool, {
        projectId,
        limit: 1,
      });
      expect(toolJson(page.result)).toMatchObject({
        kind,
        items: [{ id: `${id}-a` }],
        nextCursor: `${id}-a`,
      });
      if (kind === "stakeholders") {
        const payload = JSON.parse(page.result?.content[0]?.text ?? "null");
        expect(payload.items[0]).toMatchObject({
          stakeholderRole: { untrusted_content: { data: "Untrusted:Role" } },
          escalationWaitMinutes: 30,
        });
        expect(payload.items[0]).not.toHaveProperty("role");
      }
      const last = await callTool(app, reader.access_token, tool, {
        projectId,
        limit: 1,
        cursor: `${id}-a`,
      });
      expect(toolJson(last.result)).toMatchObject({
        items: [{ id: `${id}-b` }],
        nextCursor: null,
      });
      for (const paging of [
        { limit: 101 },
        { cursor: "" },
        { cursor: "\u0000" },
      ]) {
        const invalid = await callTool(app, reader.access_token, tool, {
          projectId,
          ...paging,
        });
        expect(invalid.result?.isError || invalid.error).toBeTruthy();
      }
      const denied = await callTool(app, reader.access_token, tool, {
        projectId: foreign.project.id,
        cursor: `${id}-a`,
      });
      expect(denied.result?.isError).toBe(true);
      expect(JSON.stringify(denied.result?.content)).toContain(
        "Project not found",
      );
    }
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 1 })
      .where(eq(schema.oauthGrantTable.id, reader.grantId));
    const priorCatalog = await listToolNames(app, reader.access_token);
    expect(priorCatalog).toContain("get_project_overview");
    for (const [tool] of examples) {
      expect(priorCatalog).not.toContain(tool);
      const denied = await callTool(app, reader.access_token, tool, {
        projectId,
      });
      expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);
    }
  });

  it("pages direct and inherited members and limits candidates to roster managers", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const actor = await personOf(world.admin.user.id);
    const reader = await connect(app, actor, ["project:read"]);
    const manager = await connect(app, actor, ["project:manage_members"]);
    const { project: parent } = await createProjectFixture({
      workspaceId: world.workspaceId,
    });
    const { project: child } = await createProjectFixture({
      workspaceId: world.workspaceId,
    });
    await db
      .update(schema.projectTable)
      .set({ parentId: parent.id })
      .where(eq(schema.projectTable.id, child.id));
    const inherited = await addMember(world.workspaceId, "member");
    const direct = await addMember(world.workspaceId, "member");
    await addMember(world.workspaceId, "member");
    await grantProjectRole(inherited.user.id, parent.id, ["project:read"]);
    await grantProjectRole(direct.user.id, parent.id, ["project:read"]);
    mockAuthenticatedSession(world.admin.user);
    const overrideWrite = await app.request(
      `/api/projects/${child.id}/members/${direct.personId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleKey: "project-member" }),
      },
    );
    expect(overrideWrite.status, await overrideWrite.clone().text()).toBe(200);
    const overrideRoster = (await overrideWrite.json()) as Array<{
      personId: string;
      roleId: string;
    }>;
    const overrideRoleId = overrideRoster.find(
      (row) => row.personId === direct.personId,
    )?.roleId;
    if (!overrideRoleId) throw new Error("direct override missing");
    const first = toolJson(
      (
        await callTool(app, reader.access_token, "list_project_members", {
          projectId: child.id,
          limit: 1,
        })
      ).result,
    ) as { items: unknown[]; nextCursor: string };
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const last = toolJson(
      (
        await callTool(app, reader.access_token, "list_project_members", {
          projectId: child.id,
          limit: 1,
          cursor: first.nextCursor,
        })
      ).result,
    ) as { items: unknown[]; nextCursor: string | null };
    expect(last.nextCursor).toBeNull();
    expect([...first.items, ...last.items]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          personId: inherited.personId,
          source: "inherited",
        }),
        expect.objectContaining({
          personId: direct.personId,
          source: "direct",
          roleId: overrideRoleId,
          overridesInherited: expect.any(Object),
        }),
      ]),
    );

    const candidates = "list_project_member_candidates";
    expect(await listToolNames(app, reader.access_token)).not.toContain(
      candidates,
    );
    expect(
      JSON.stringify(
        await callTool(app, reader.access_token, candidates, {
          projectId: child.id,
        }),
      ),
    ).toMatch(/not found|unknown tool/i);
    const available = toolJson(
      (
        await callTool(app, manager.access_token, candidates, {
          projectId: child.id,
        })
      ).result,
    ) as { items: Array<{ personId: string }>; nextCursor: string | null };
    const availableIds = available.items.map((item) => item.personId);
    expect(availableIds).toContain(inherited.personId);
    expect(availableIds).not.toContain(actor.personId);
    expect(availableIds).not.toContain(direct.personId);
    for (const item of available.items)
      expect(item).not.toHaveProperty("email");

    const candidatePage = async (cursor?: string) =>
      toolJson(
        (
          await callTool(app, manager.access_token, candidates, {
            projectId: child.id,
            limit: 1,
            cursor,
          })
        ).result,
      ) as typeof available;
    const candidateFirst = await candidatePage();
    expect(candidateFirst.items).toEqual(available.items.slice(0, 1));
    expect(candidateFirst.nextCursor).toBe(availableIds[0]);
    if (!candidateFirst.nextCursor)
      throw new Error("Expected another candidate page");
    const candidateSecond = await candidatePage(candidateFirst.nextCursor);
    expect(candidateSecond.items).toEqual(available.items.slice(1, 2));
    expect(candidateSecond.nextCursor).toBe(
      availableIds.length > 2 ? availableIds[1] : null,
    );

    for (const [tool, token] of [
      ["list_project_members", reader.access_token],
      [candidates, manager.access_token],
    ] as const) {
      for (const invalid of [{ limit: 101 }, { cursor: "\u0000" }]) {
        const response = await callTool(app, token, tool, {
          projectId: child.id,
          ...invalid,
        });
        expect(response.result?.isError || response.error).toBeTruthy();
      }
    }
    const foreign = await setupWorld();
    const denied = await callTool(app, manager.access_token, candidates, {
      projectId: foreign.project.id,
    });
    expect(denied.result?.isError).toBe(true);

    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 2 })
      .where(eq(schema.oauthGrantTable.id, manager.grantId));
    const previous = await listToolNames(app, manager.access_token);
    for (const tool of [candidates, "list_project_members"]) {
      expect(previous).not.toContain(tool);
      const prior = await callTool(app, manager.access_token, tool, {
        projectId: child.id,
      });
      expect(JSON.stringify(prior)).toMatch(/not found|unknown tool/i);
    }
  });

  it("excludes banned staff from both candidate lists and add-member while keeping existing roster rows visible", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const actor = await personOf(world.admin.user.id);
    const manager = await connect(app, actor, ["project:manage_members"]);
    const bannedOpen = await addMember(world.workspaceId, "member");
    const bannedFuture = await addMember(world.workspaceId, "member");
    const expiredBan = await addMember(world.workspaceId, "member");
    const alreadyMember = await addMember(world.workspaceId, "member");

    mockAuthenticatedSession(world.admin.user);
    const add = (personId: string) =>
      app.request(`/api/projects/${world.project.id}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId, roleKey: "project-member" }),
      });
    const preBanAdd = await add(alreadyMember.personId);
    expect(preBanAdd.status, await preBanAdd.clone().text()).toBe(200);

    await db
      .update(schema.userTable)
      .set({ banned: true, banExpires: null })
      .where(eq(schema.userTable.id, bannedOpen.user.id));
    await db
      .update(schema.userTable)
      .set({
        banned: true,
        banExpires: new Date(Date.now() + 60 * 60_000),
      })
      .where(eq(schema.userTable.id, bannedFuture.user.id));
    await db
      .update(schema.userTable)
      .set({
        banned: true,
        banExpires: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.userTable.id, expiredBan.user.id));
    await db
      .update(schema.userTable)
      .set({ banned: true, banExpires: null })
      .where(eq(schema.userTable.id, alreadyMember.user.id));

    const directResponse = await app.request(
      `/api/projects/${world.project.id}/members/candidates`,
    );
    expect(directResponse.status, await directResponse.clone().text()).toBe(
      200,
    );
    const directCandidates = (await directResponse.json()) as Array<{
      personId: string;
      email?: string | null;
    }>;
    const directIds = directCandidates.map((row) => row.personId);
    expect(directIds).toContain(expiredBan.personId);
    expect(directIds).not.toContain(bannedOpen.personId);
    expect(directIds).not.toContain(bannedFuture.personId);
    expect(
      directCandidates.find((row) => row.personId === expiredBan.personId),
    ).toHaveProperty("email");

    const paged = toolJson(
      (
        await callTool(
          app,
          manager.access_token,
          "list_project_member_candidates",
          { projectId: world.project.id, limit: 100 },
        )
      ).result,
    ) as { items: Array<{ personId: string }> };
    const pagedIds = paged.items.map((row) => row.personId);
    expect(pagedIds).toContain(expiredBan.personId);
    expect(pagedIds).not.toContain(bannedOpen.personId);
    expect(pagedIds).not.toContain(bannedFuture.personId);

    mockAuthenticatedSession(world.admin.user);
    for (const banned of [bannedOpen, bannedFuture]) {
      const refused = await add(banned.personId);
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("person_not_eligible");
    }
    const expiredAdd = await add(expiredBan.personId);
    expect(expiredAdd.status, await expiredAdd.clone().text()).toBe(200);
    const rosterResponse = await app.request(
      `/api/projects/${world.project.id}/members`,
    );
    expect(rosterResponse.status, await rosterResponse.clone().text()).toBe(
      200,
    );
    const roster = (await rosterResponse.json()) as {
      members: Array<{ personId: string }>;
    };
    expect(roster.members.map((row) => row.personId)).toEqual(
      expect.arrayContaining([alreadyMember.personId, expiredBan.personId]),
    );
  });

  it("checks project reads against the connected user's reach on every call", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const admin = await connect(app, await personOf(world.admin.user.id), [
      "project:read",
    ]);
    const updater = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const outsider = await connect(
      app,
      await personOf(world.outsiderMember.user.id),
      ["project:read"],
    );
    const names = await listToolNames(app, outsider.access_token);
    for (const name of [
      "get_project_overview",
      "get_project_health",
      "get_project_contract",
      "list_milestones",
    ]) {
      expect(names).toContain(name);
      const args = { projectId: world.project.id };
      const allowed = await callTool(app, admin.access_token, name, args);
      expect(allowed.result?.content.length, name).toBeGreaterThan(0);
      expect(allowed.result?.isError, name).not.toBe(true);
      const implied = await callTool(app, updater.access_token, name, args);
      expect(implied.result?.isError, name).toBe(false);
      const denied = await callTool(app, outsider.access_token, name, args);
      expect(denied.result?.isError, name).toBe(true);
      expect(JSON.stringify(denied.result?.content)).not.toContain(
        world.project.id,
      );
    }

    const itemReader = await connect(app, await personOf(world.admin.user.id), [
      "work_item:read",
    ]);
    const directItemReader = await directApiForGrant(app, itemReader.grantId);
    for (const resource of ["overview", "health", "contract", "milestones"]) {
      const denied = await directItemReader(
        `http://taskdesk.test/api/project/${world.project.id}/${resource}`,
      );
      expect(denied.status, resource).toBe(403);
    }
    const projectReader = await connect(
      app,
      await personOf(world.admin.user.id),
      ["project:read"],
    );
    const directProjectReader = await directApiForGrant(
      app,
      projectReader.grantId,
    );
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, world.project.id));
    const deletedHealth = await directProjectReader(
      `http://taskdesk.test/api/project/${world.project.id}/health`,
    );
    expect(deletedHealth.status).toBe(404);
  });

  it("checks summary writes against the grant and refuses stale values without overwriting newer work", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const reader = await connect(app, person, ["project:read"]);
    const writer = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    const name = "update_project_summary";
    expect(await listToolNames(app, reader.access_token)).not.toContain(name);
    const args = {
      projectId: world.project.id,
      idempotencyKey: "summary-first",
      changes: { objective: "First edit" },
      expected: { objective: null },
    };
    const denied = await callTool(app, reader.access_token, name, args);
    expect(denied.error ?? denied.result?.isError).toBeTruthy();
    const first = await callTool(app, writer.access_token, name, args);
    expect(toolJson(first.result)).toMatchObject({ objective: "First edit" });
    const retry = await callTool(app, writer.access_token, name, args);
    expect(toolJson(retry.result)).toEqual(toolJson(first.result));
    const stale = await callTool(app, writer.access_token, name, {
      ...args,
      idempotencyKey: "summary-stale",
      changes: { objective: "Stale edit" },
    });
    expect(stale.result?.isError).toBe(true);
    const [stored] = await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, world.project.id));
    expect(stored?.objective).toBe("First edit");
  });

  it("reports only current target capabilities within the OAuth grant", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const admin = await connect(app, await personOf(world.admin.user.id), [
      "project:read",
    ]);
    const outsider = await connect(
      app,
      await personOf(world.outsiderMember.user.id),
      ["project:read"],
    );
    const args = {
      workspaceId: world.workspaceId,
      projectId: world.project.id,
    };
    const name = "get_my_permissions";
    for (const query of [args, { workspaceId: world.workspaceId }]) {
      const response = await callTool(app, admin.access_token, name, query);
      expect(toolJson(response.result)).toEqual({
        capabilities: ["project:read"],
      });
    }
    const blocked = await callTool(app, outsider.access_token, name, args);
    expect(blocked.result?.isError).toBe(true);
    const foreign = await callTool(app, admin.access_token, name, {
      ...args,
      workspaceId: "unreachable",
    });
    expect(foreign.result?.isError).toBe(true);
  });

  it("uses the project override when the same grant can edit elsewhere", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.readerLead.user.id), [
      "project:read",
      "project:update",
    ]);
    const inspect = async (projectId?: string) =>
      toolJson(
        (
          await callTool(app, token.access_token, "get_my_permissions", {
            workspaceId: world.workspaceId,
            projectId,
          })
        ).result,
      );
    expect(await inspect()).toEqual({
      capabilities: ["project:read", "project:update"],
    });
    expect(await inspect(world.project.id)).toEqual({
      capabilities: ["project:read"],
    });
  });

  it("keeps effective project capabilities aligned with contract writes", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const member = await addMember(world.workspaceId, "member");
    const lead = await addCanonicalMember(world.workspaceId, "lead");
    const manager = await addCanonicalMember(world.workspaceId, "manager");
    const leadProject = await createProjectFixture({
      workspaceId: world.workspaceId,
    });
    const managerProject = await createProjectFixture({
      workspaceId: world.workspaceId,
    });
    const writeCapabilities = [
      "project:manage_settings",
      "project:read",
      "project:update",
    ] as const;
    const cases = [
      {
        label: "member",
        userId: member.user.id,
        projectId: world.project.id,
        projectCapabilities: ["project:manage_settings"],
        capabilities: writeCapabilities,
        status: 200,
      },
      {
        label: "lead",
        userId: lead.user.id,
        projectId: leadProject.project.id,
        projectCapabilities: ["project:read"],
        capabilities: ["project:read"],
        status: 403,
      },
      {
        label: "manager",
        userId: manager.user.id,
        projectId: managerProject.project.id,
        projectCapabilities: ["project:read"],
        capabilities: writeCapabilities,
        status: 200,
      },
    ] as const;

    for (const row of cases) {
      await grantProjectRole(
        row.userId,
        row.projectId,
        row.projectCapabilities,
      );
      const key = await createPersonalApiKey(
        { userId: row.userId },
        {
          name: `${row.label} effective capabilities`,
          capabilities: ["project:read", "project:manage_settings"],
          isMcp: true,
        },
      );
      const headers = {
        Authorization: `Bearer ${key.key}`,
        "Content-Type": "application/json",
      };
      const effective = await app.request(
        `/api/capabilities/effective?workspaceId=${world.workspaceId}&projectId=${row.projectId}`,
        { headers },
      );
      expect(effective.status, `${row.label} effective`).toBe(200);
      expect(await effective.json()).toEqual({
        capabilities: row.capabilities,
      });

      const write = await app.request(
        `/api/project/${row.projectId}/contract`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            startDate: "2026-12-01",
            endDate: "2027-02-01",
            contractedMinutes: 120,
            coverage: "9x5",
            kickoffStatus: "pending",
          }),
        },
      );
      expect(write.status, `${row.label}: ${await write.text()}`).toBe(
        row.status,
      );

      const [beforeFields] = await db
        .select({ name: schema.projectTable.name })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, row.projectId));
      if (!beforeFields) throw new Error(`${row.label} project missing`);
      const changedName = `Canonical fields edit ${row.label}`;
      const fields = await app.request(`/api/project/${row.projectId}/fields`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          changes: { name: changedName },
          expected: { name: beforeFields.name },
        }),
      });
      expect(fields.status, `${row.label} fields: ${await fields.text()}`).toBe(
        row.status,
      );
      if (row.status === 200) {
        const [persistedFields] = await db
          .select({ name: schema.projectTable.name })
          .from(schema.projectTable)
          .where(eq(schema.projectTable.id, row.projectId));
        expect(persistedFields?.name).toBe(changedName);
      }

      const health = await app.request(`/api/project/${row.projectId}/health`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ health: "green" }),
      });
      expect(health.status, `${row.label} health write`).toBe(403);
    }
  });

  it("shows canonical project tools to a manage_settings-only admin OAuth grant while hiding legacy update tools", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id), [
      "project:manage_settings",
    ]);
    const [grant] = await db
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    expect(grant?.toolCatalogVersion).toBe(CURRENT_MCP_TOOL_CATALOG_VERSION);

    const tools = await listToolNames(app, token.access_token);
    for (const name of [
      "update_project",
      "update_project_settings",
      "update_project_contract",
      "update_project_settings_inheritance",
    ])
      expect(tools).toContain(name);

    const projectId = world.project.id;
    const changedName = "Canonical OAuth admin edit";
    const updated = await callTool(app, token.access_token, "update_project", {
      projectId,
      idempotencyKey: "admin-manage-settings-canonical-fields",
      changes: { name: changedName },
      expected: { name: world.project.name },
    });
    expect(updated.result?.isError).not.toBe(true);
    expect(toolJson(updated.result)).toEqual({
      projectId,
      changedFields: ["name"],
    });

    const milestone = await seedProjectMilestone(projectId);
    await expectLegacyProjectUpdateToolsHidden({
      app,
      accessToken: token.access_token,
      tools,
      workspaceId: world.workspaceId,
      projectId,
      milestoneId: milestone.id,
      keyPrefix: "admin-manage-settings-legacy",
    });
  });

  it("hides legacy update tools from a literal project:update OAuth grant whose edit authority is project-only", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const member = await addMember(world.workspaceId, "member");
    await grantProjectRole(
      member.user.id,
      world.project.id,
      BUILT_IN_ROLES.lead.capabilities,
    );
    const token = await connect(app, await personOf(member.user.id), [
      "project:update",
    ]);
    const [grant] = await db
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    expect(grant?.toolCatalogVersion).toBe(CURRENT_MCP_TOOL_CATALOG_VERSION);

    const tools = await listToolNames(app, token.access_token);
    expect(tools).toContain("update_project");
    const projectId = world.project.id;
    const changedName = "Canonical OAuth project-lead edit";
    const updated = await callTool(app, token.access_token, "update_project", {
      projectId,
      idempotencyKey: "project-lead-canonical-fields",
      changes: { name: changedName },
      expected: { name: world.project.name },
    });
    expect(updated.result?.isError).not.toBe(true);
    expect(toolJson(updated.result)).toEqual({
      projectId,
      changedFields: ["name"],
    });

    const milestone = await seedProjectMilestone(projectId);
    await expectLegacyProjectUpdateToolsHidden({
      app,
      accessToken: token.access_token,
      tools,
      workspaceId: world.workspaceId,
      projectId,
      milestoneId: milestone.id,
      keyPrefix: "project-lead-legacy",
    });

    const direct = await directApiForGrant(app, token.grantId);
    const directWrites = [
      [
        "PATCH",
        `/api/project/${projectId}/summary`,
        { objective: "Refused legacy objective" },
      ],
      ["PATCH", `/api/project/${projectId}/health`, { health: "green" }],
      [
        "POST",
        `/api/project/${projectId}/milestones`,
        {
          name: "Refused legacy milestone",
          date: "2026-12-21T00:00:00.000Z",
          customerVisible: false,
        },
      ],
      [
        "PATCH",
        `/api/project/${projectId}/milestones/${milestone.id}`,
        { name: "Refused legacy milestone edit" },
      ],
      [
        "POST",
        `/api/project/${projectId}/prerequisites`,
        { title: "Refused legacy prerequisite", ownerSide: "us" },
      ],
    ] as const;
    for (const [method, path, body] of directWrites) {
      const response = await direct(`http://taskdesk.test${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(
        response.status,
        `${method} ${path}: ${await response.clone().text()}`,
      ).toBe(403);
    }
  });

  it("creates prerequisites only with current consent and authority and replays one row", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const writer = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    const reader = await connect(app, person, ["project:read"]);
    const priorGrant = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 4 })
      .where(eq(schema.oauthGrantTable.id, priorGrant.grantId));
    const args = {
      projectId: world.project.id,
      idempotencyKey: "mcp-prerequisite-create",
      title: "Access approved",
      ownerSide: "customer",
      dueDate: "2026-12-20T00:00:00.000Z",
      isBlocking: true,
    };
    for (const token of [reader.access_token, priorGrant.access_token]) {
      expect(await listToolNames(app, token)).not.toContain(
        "create_project_prerequisite",
      );
      expect(
        JSON.stringify(
          await callTool(app, token, "create_project_prerequisite", args),
        ),
      ).toMatch(/not found|unknown tool/i);
    }
    expect(await listToolNames(app, writer.access_token)).toContain(
      "create_project_prerequisite",
    );

    const limited = await connect(
      app,
      await personOf(world.readerLead.user.id),
      ["project:read", "project:update"],
    );
    const denied = await callTool(
      app,
      limited.access_token,
      "create_project_prerequisite",
      { ...args, idempotencyKey: "mcp-prerequisite-denied" },
    );
    expect(denied.result?.isError).toBe(true);
    expect(
      await db
        .select()
        .from(schema.prerequisiteTable)
        .where(eq(schema.prerequisiteTable.projectId, world.project.id)),
    ).toHaveLength(0);

    const foreign = await setupWorld();
    expect(
      (
        await callTool(
          app,
          writer.access_token,
          "create_project_prerequisite",
          {
            ...args,
            projectId: foreign.project.id,
            idempotencyKey: "mcp-prerequisite-foreign",
          },
        )
      ).result?.isError,
    ).toBe(true);
    expect(
      await db
        .select()
        .from(schema.prerequisiteTable)
        .where(eq(schema.prerequisiteTable.projectId, foreign.project.id)),
    ).toHaveLength(0);

    const requestAudits = () =>
      db
        .select({
          action: schema.auditLogTable.action,
          actorType: schema.auditLogTable.actorType,
          apiKeyId: schema.auditLogTable.apiKeyId,
          entityType: schema.auditLogTable.entityType,
          entityId: schema.auditLogTable.entityId,
          before: schema.auditLogTable.before,
          after: schema.auditLogTable.after,
        })
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "mcp.request"))
        .orderBy(asc(schema.auditLogTable.seq));
    const beforeAudit = await requestAudits();
    const create = () =>
      callTool(app, writer.access_token, "create_project_prerequisite", args);
    const firstResult = (await create()).result;
    const firstWire = JSON.parse(
      firstResult?.content[0]?.text ?? "null",
    ) as Record<string, unknown>;
    expect(firstWire.title).toEqual({
      untrusted_content: { data: args.title, source: "customer" },
    });
    const first = toolJson(firstResult) as { id: string };
    expect(first).toMatchObject({
      projectId: world.project.id,
      title: args.title,
      dueDate: args.dueDate,
      isBlocking: true,
      completedAt: null,
    });
    const afterCreateAudit = await requestAudits();
    expect(afterCreateAudit).toHaveLength(beforeAudit.length + 1);
    const createAudit = afterCreateAudit.at(-1);
    expect(createAudit).toMatchObject({
      action: "mcp.request",
      actorType: "api_key",
      entityType: "api_key",
      before: null,
      after: { agentOriginated: true, oauthGrantId: writer.grantId },
    });
    expect(createAudit?.entityId).toBe(createAudit?.apiKeyId);
    expect(JSON.stringify(createAudit?.after)).not.toContain(args.title);
    expect(toolJson((await create()).result)).toEqual(first);
    expect(
      await db
        .select()
        .from(schema.prerequisiteTable)
        .where(eq(schema.prerequisiteTable.projectId, world.project.id)),
    ).toHaveLength(1);
  });

  it("creates document links only with current consent and authority and replays one row", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const writer = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    const reader = await connect(app, person, ["project:read"]);
    const priorGrant = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 5 })
      .where(eq(schema.oauthGrantTable.id, priorGrant.grantId));
    const args = {
      projectId: world.project.id,
      idempotencyKey: "mcp-document-link-create",
      url: "https://docs.example.test/contract.pdf",
      title: "Signed contract",
      kind: "contract",
      description: "Board-approved copy",
      customerVisible: false,
    };
    for (const token of [reader.access_token, priorGrant.access_token]) {
      expect(await listToolNames(app, token)).not.toContain(
        "create_project_document_link",
      );
      expect(
        JSON.stringify(
          await callTool(app, token, "create_project_document_link", args),
        ),
      ).toMatch(/not found|unknown tool/i);
    }
    expect(await listToolNames(app, writer.access_token)).toContain(
      "create_project_document_link",
    );

    const limited = await connect(
      app,
      await personOf(world.readerLead.user.id),
      ["project:read", "project:update"],
    );
    const denied = await callTool(
      app,
      limited.access_token,
      "create_project_document_link",
      { ...args, idempotencyKey: "mcp-document-link-denied" },
    );
    expect(denied.result?.isError).toBe(true);
    expect(
      await db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, world.project.id)),
    ).toHaveLength(0);

    const foreign = await setupWorld();
    expect(
      (
        await callTool(
          app,
          writer.access_token,
          "create_project_document_link",
          {
            ...args,
            projectId: foreign.project.id,
            idempotencyKey: "mcp-document-link-foreign",
          },
        )
      ).result?.isError,
    ).toBe(true);
    expect(
      await db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, foreign.project.id)),
    ).toHaveLength(0);

    const linkAudits = () =>
      db
        .select({
          action: schema.auditLogTable.action,
          actorType: schema.auditLogTable.actorType,
          apiKeyId: schema.auditLogTable.apiKeyId,
          entityType: schema.auditLogTable.entityType,
          entityId: schema.auditLogTable.entityId,
          before: schema.auditLogTable.before,
          after: schema.auditLogTable.after,
        })
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "document_link.created"))
        .orderBy(asc(schema.auditLogTable.seq));
    expect(await linkAudits()).toHaveLength(0);
    const create = () =>
      callTool(app, writer.access_token, "create_project_document_link", args);
    const firstResult = (await create()).result;
    const firstWire = JSON.parse(
      firstResult?.content[0]?.text ?? "null",
    ) as Record<string, unknown>;
    expect(firstWire.title).toEqual({
      untrusted_content: { data: args.title, source: "customer" },
    });
    expect(firstWire.url).toEqual({
      untrusted_content: { data: args.url, source: "customer" },
    });
    expect(firstWire.description).toEqual({
      untrusted_content: { data: args.description, source: "customer" },
    });
    const first = toolJson(firstResult) as { id: string };
    expect(first).toMatchObject({
      projectId: world.project.id,
      url: args.url,
      title: args.title,
      kind: "contract",
      description: args.description,
      customerVisible: false,
    });
    const afterCreate = await linkAudits();
    expect(afterCreate).toHaveLength(1);
    expect(afterCreate[0]).toMatchObject({
      action: "document_link.created",
      actorType: "api_key",
      entityType: "document_link",
      entityId: first.id,
      before: null,
      after: { kind: "contract", customerVisible: false },
    });
    const auditAfter = JSON.stringify(afterCreate[0]?.after);
    expect(auditAfter).not.toContain(args.title);
    expect(auditAfter).not.toContain(args.url);
    expect(auditAfter).not.toContain(args.description);

    const invocations = await db
      .select()
      .from(mcpToolInvocationTable)
      .where(
        eq(mcpToolInvocationTable.toolName, "create_project_document_link"),
      );
    expect(invocations.filter((row) => row.outcome === "success")).toHaveLength(
      1,
    );
    for (const row of invocations) expect(row.source).toBe("server");

    expect(toolJson((await create()).result)).toEqual(first);
    expect(
      await db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, world.project.id)),
    ).toHaveLength(1);
    expect(await linkAudits()).toHaveLength(1);
  });

  it("rolls back create_project_document_link with its audit when saving its replay fails", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const args = {
      projectId: world.project.id,
      idempotencyKey: "test-write-storage-failure",
      url: "https://docs.example.test/atomic.pdf",
      title: "Atomic document",
    };
    const rows = () =>
      db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, world.project.id));
    const audits = () =>
      db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "document_link.created"));
    const priorRows = await rows();
    const priorAudits = await audits();
    const write = () =>
      callTool(app, writer.access_token, "create_project_document_link", args);
    const failed = await withWriteReplayFailure(write);
    expect(failed.result?.isError).toBe(true);
    expect(await rows()).toEqual(priorRows);
    expect(await audits()).toEqual(priorAudits);

    const retried = await write();
    expect(toolJson(retried.result)).toMatchObject({
      projectId: world.project.id,
      url: args.url,
      title: args.title,
      kind: "other",
      description: null,
      customerVisible: false,
    });
    const replay = await write();
    expect(toolJson(replay.result)).toEqual(toolJson(retried.result));
    expect(await rows()).toHaveLength(priorRows.length + 1);
    expect(await audits()).toHaveLength(priorAudits.length + 1);
  });

  it("rolls back add_project_stakeholder when saving its replay fails and replays the committed row", async () => {
    const world = await setupWorld();
    const target = await addMember(world.workspaceId, "member");
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const args = {
      projectId: world.project.id,
      idempotencyKey: "test-write-storage-failure",
      personId: target.personId,
      role: "Escalation owner",
      escalationOrder: 0,
      escalationWaitMinutes: 30,
    };
    const rows = () =>
      db
        .select()
        .from(schema.stakeholderTable)
        .where(eq(schema.stakeholderTable.projectId, world.project.id));
    const before = await rows();
    const write = (input = args) =>
      callTool(app, writer.access_token, "add_project_stakeholder", input);

    const failed = await withWriteReplayFailure(() => write());
    expect(failed.result?.isError).toBe(true);
    expect(JSON.stringify(failed.result)).not.toMatch(/403|forbidden|exceeds/i);
    expect(
      await db
        .select({ id: idempotencyKeyTable.id })
        .from(idempotencyKeyTable)
        .where(eq(idempotencyKeyTable.key, args.idempotencyKey)),
    ).toHaveLength(0);
    expect(await rows()).toEqual(before);

    const successArgs = { ...args, idempotencyKey: "stakeholder-add-success" };
    const saved = toolJson((await write(successArgs)).result);
    expect(saved).toMatchObject({
      projectId: world.project.id,
      personId: target.personId,
      escalationOrder: 0,
      escalationWaitMinutes: 30,
    });
    expect(toolJson((await write(successArgs)).result)).toEqual(saved);
    expect(await rows()).toHaveLength(before.length + 1);
  });

  it("stores bounded project-member receipts transactionally and hydrates roster replays", async () => {
    const world = await setupWorld();
    const target = await addMember(world.workspaceId, "member");
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      ...new Set([
        "project:manage_members",
        ...BUILT_IN_ROLES.lead.capabilities,
        ...BUILT_IN_ROLES.member.capabilities,
      ]),
    ]);
    const scopeFilter = () =>
      and(
        eq(schema.membershipTable.personId, target.personId),
        eq(schema.membershipTable.scope, "project"),
        eq(schema.membershipTable.scopeId, world.project.id),
      );
    const grantFilter = () =>
      and(
        eq(schema.membershipGrantTable.personId, target.personId),
        eq(schema.membershipGrantTable.scope, "project"),
        eq(schema.membershipGrantTable.scopeId, world.project.id),
      );
    const rosterRows = () =>
      db
        .select()
        .from(schema.membershipTable)
        .where(scopeFilter())
        .orderBy(asc(schema.membershipTable.id));
    const grantRows = () =>
      db
        .select()
        .from(schema.membershipGrantTable)
        .where(grantFilter())
        .orderBy(asc(schema.membershipGrantTable.id));
    const membershipAuditCount = async () =>
      (
        await db
          .select({ id: schema.auditLogTable.id })
          .from(schema.auditLogTable)
          .where(
            and(
              eq(schema.auditLogTable.action, "membership.changed"),
              eq(schema.auditLogTable.projectId, world.project.id),
            ),
          )
      ).length;
    const receipt = (action: "added" | "updated" | "removed") => ({
      __kind: "project_member_replay",
      projectId: world.project.id,
      personId: target.personId,
      action,
      outcome: "changed",
      auditId: expect.any(String),
    });

    const addFailure = {
      projectId: world.project.id,
      idempotencyKey: "test-write-storage-failure",
      personId: target.personId,
      roleKey: "project-member",
    };
    const beforeAddRows = await rosterRows();
    const beforeAddGrants = await grantRows();
    const beforeAddAudits = await membershipAuditCount();
    const failedAdd = await withWriteReplayFailure(() =>
      callTool(app, writer.access_token, "add_project_member", addFailure),
    );
    expect(failedAdd.result?.isError).toBe(true);
    expect(JSON.stringify(failedAdd.result)).not.toMatch(
      /403|forbidden|exceeds/i,
    );
    expect(
      await db
        .select({ id: idempotencyKeyTable.id })
        .from(idempotencyKeyTable)
        .where(eq(idempotencyKeyTable.key, addFailure.idempotencyKey)),
    ).toHaveLength(0);
    expect(await rosterRows()).toEqual(beforeAddRows);
    expect(await grantRows()).toEqual(beforeAddGrants);
    expect(await membershipAuditCount()).toBe(beforeAddAudits);

    const addArgs = { ...addFailure, idempotencyKey: "member-add-success" };
    const add = () =>
      callTool(app, writer.access_token, "add_project_member", addArgs);
    const added = toolJson((await add()).result);
    expect(JSON.stringify(added)).toContain(target.personId);
    expect(toolJson((await add()).result)).toEqual(added);
    expect(await storedIdempotencyBody(addArgs.idempotencyKey)).toEqual(
      receipt("added"),
    );
    expect(
      Buffer.byteLength(
        JSON.stringify(await storedIdempotencyBody(addArgs.idempotencyKey)),
      ),
    ).toBeLessThan(220);

    const updateFailure = {
      projectId: world.project.id,
      personId: target.personId,
      idempotencyKey: "test-write-storage-failure",
      roleKey: "project-lead",
    };
    const beforeUpdateRows = await rosterRows();
    const beforeUpdateGrants = await grantRows();
    const beforeUpdateAudits = await membershipAuditCount();
    const failedUpdate = await withWriteReplayFailure(() =>
      callTool(
        app,
        writer.access_token,
        "update_project_member",
        updateFailure,
      ),
    );
    expect(failedUpdate.result?.isError).toBe(true);
    expect(JSON.stringify(failedUpdate.result)).not.toMatch(
      /403|forbidden|exceeds/i,
    );
    expect(
      await db
        .select({ id: idempotencyKeyTable.id })
        .from(idempotencyKeyTable)
        .where(eq(idempotencyKeyTable.key, updateFailure.idempotencyKey)),
    ).toHaveLength(0);
    expect(await rosterRows()).toEqual(beforeUpdateRows);
    expect(await grantRows()).toEqual(beforeUpdateGrants);
    expect(await membershipAuditCount()).toBe(beforeUpdateAudits);

    const updateArgs = {
      ...updateFailure,
      idempotencyKey: "member-update-success",
    };
    const update = () =>
      callTool(app, writer.access_token, "update_project_member", updateArgs);
    const updated = toolJson((await update()).result);
    expect(toolJson((await update()).result)).toEqual(updated);
    expect(await storedIdempotencyBody(updateArgs.idempotencyKey)).toEqual(
      receipt("updated"),
    );
    expect(
      Buffer.byteLength(
        JSON.stringify(await storedIdempotencyBody(updateArgs.idempotencyKey)),
      ),
    ).toBeLessThan(220);

    const removeFailure = {
      projectId: world.project.id,
      personId: target.personId,
      idempotencyKey: "test-write-storage-failure",
    };
    const beforeRemoveRows = await rosterRows();
    const beforeRemoveGrants = await grantRows();
    const beforeRemoveAudits = await membershipAuditCount();
    const failedRemove = await withWriteReplayFailure(() =>
      callTool(
        app,
        writer.access_token,
        "remove_project_member",
        removeFailure,
      ),
    );
    expect(failedRemove.result?.isError).toBe(true);
    expect(JSON.stringify(failedRemove.result)).not.toMatch(
      /403|forbidden|exceeds/i,
    );
    expect(
      await db
        .select({ id: idempotencyKeyTable.id })
        .from(idempotencyKeyTable)
        .where(eq(idempotencyKeyTable.key, removeFailure.idempotencyKey)),
    ).toHaveLength(0);
    expect(await rosterRows()).toEqual(beforeRemoveRows);
    expect(await grantRows()).toEqual(beforeRemoveGrants);
    expect(await membershipAuditCount()).toBe(beforeRemoveAudits);

    const removeArgs = {
      ...removeFailure,
      idempotencyKey: "member-remove-success",
    };
    const remove = () =>
      callTool(app, writer.access_token, "remove_project_member", removeArgs);
    const removed = toolJson((await remove()).result);
    expect(toolJson((await remove()).result)).toEqual(removed);
    expect(await storedIdempotencyBody(removeArgs.idempotencyKey)).toEqual(
      receipt("removed"),
    );
    expect(
      Buffer.byteLength(
        JSON.stringify(await storedIdempotencyBody(removeArgs.idempotencyKey)),
      ),
    ).toBeLessThan(220);
    expect(JSON.stringify(removed)).not.toContain(target.personId);
  });

  it("rolls back reorder_projects when saving its replay fails and hydrates current order", async () => {
    const world = await setupWorld();
    const { project: second } = await createProjectFixture({
      workspaceId: world.workspaceId,
      name: "Second project",
      slug: "SECOND",
    });
    await db
      .update(schema.projectTable)
      .set({ position: 1 })
      .where(eq(schema.projectTable.id, second.id));
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const positions = async () =>
      db
        .select({
          id: schema.projectTable.id,
          position: schema.projectTable.position,
        })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.workspaceId, world.workspaceId))
        .orderBy(asc(schema.projectTable.id));
    const projects = [
      { id: second.id, position: 0 },
      { id: world.project.id, position: 1 },
    ];
    const failureArgs = {
      workspaceId: world.workspaceId,
      idempotencyKey: "test-write-storage-failure",
      projects,
    };
    const before = await positions();
    const failed = await withWriteReplayFailure(() =>
      callTool(app, writer.access_token, "reorder_projects", failureArgs),
    );
    expect(failed.result?.isError).toBe(true);
    expect(await positions()).toEqual(before);

    const args = { ...failureArgs, idempotencyKey: "project-reorder-success" };
    const write = () =>
      callTool(app, writer.access_token, "reorder_projects", args);
    const saved = toolJson((await write()).result) as Array<{ id: string }>;
    expect(saved.map((row) => row.id)).toEqual([second.id, world.project.id]);
    expect(toolJson((await write()).result)).toEqual(saved);
    const stored = await storedIdempotencyBody(args.idempotencyKey);
    expect(stored).toEqual({
      __kind: "project_reorder_replay",
      workspaceId: world.workspaceId,
      requestedOrder: [second.id, world.project.id],
    });
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThan(180);

    await db
      .update(schema.projectTable)
      .set({ position: 0 })
      .where(eq(schema.projectTable.id, world.project.id));
    await db
      .update(schema.projectTable)
      .set({ position: 1 })
      .where(eq(schema.projectTable.id, second.id));
    const replayed = toolJson((await write()).result) as Array<{
      id: string;
      position: number;
    }>;
    expect(replayed.map((row) => row.id)).toEqual([
      world.project.id,
      second.id,
    ]);
    expect(replayed.map((row) => row.position)).toEqual([0, 1]);
  });

  it("enforces the reorder key bulk boundary on submitted and effective writes", async () => {
    const world = await setupWorld();
    const inserted = await db
      .insert(schema.projectTable)
      .values(
        Array.from({ length: 50 }, (_, index) => ({
          workspaceId: world.workspaceId,
          name: `Bulk project ${index + 1}`,
          icon: "Folder",
          slug: `bulk-${index + 1}`,
          position: index + 1,
        })),
      )
      .returning({ id: schema.projectTable.id });
    const allIds = [world.project.id, ...inserted.map((row) => row.id)];
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const direct = await directApiForGrant(app, writer.grantId);
    const positions = async () =>
      db
        .select({
          id: schema.projectTable.id,
          position: schema.projectTable.position,
        })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.workspaceId, world.workspaceId))
        .orderBy(
          asc(schema.projectTable.position),
          asc(schema.projectTable.id),
        );
    const reorder = (projects: Array<{ id: string; position: number }>) =>
      direct(
        `http://taskdesk.test/api/project/reorder?workspaceId=${encodeURIComponent(world.workspaceId)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projects }),
        },
      );

    const compact = await positions();
    expect(compact.map((row) => row.position)).toEqual(
      Array.from({ length: 51 }, (_, index) => index),
    );
    const overSubmitted = await reorder(
      allIds.map((id, position) => ({ id, position })),
    );
    expect(overSubmitted.status, await overSubmitted.clone().text()).toBe(422);
    expect(await overSubmitted.text()).toContain(
      "project_reorder_exceeds_key_limit",
    );
    expect(await positions()).toEqual(compact);

    for (const [index, id] of allIds.entries()) {
      await db
        .update(schema.projectTable)
        .set({ position: index + 100 })
        .where(eq(schema.projectTable.id, id));
    }
    const sparse = await positions();
    const overEffective = await reorder([
      { id: allIds[0] ?? "", position: 0 },
      { id: allIds[1] ?? "", position: 1 },
    ]);
    expect(overEffective.status, await overEffective.clone().text()).toBe(422);
    expect(await positions()).toEqual(sparse);

    for (const [index, id] of allIds.entries()) {
      await db
        .update(schema.projectTable)
        .set({ position: index })
        .where(eq(schema.projectTable.id, id));
    }
    const swap = await reorder([
      { id: allIds[1] ?? "", position: 0 },
      { id: allIds[0] ?? "", position: 1 },
    ]);
    expect(swap.status, await swap.clone().text()).toBe(200);
    const afterSwap = await positions();
    expect(afterSwap.slice(0, 3).map((row) => row.id)).toEqual([
      allIds[1],
      allIds[0],
      allIds[2],
    ]);
    expect(afterSwap.map((row) => row.position)).toEqual(
      Array.from({ length: 51 }, (_, index) => index),
    );
  });

  it("restricts prerequisite updates by consent, authority and target and replays safely", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const writer = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    const reader = await connect(app, person, ["project:read"]);
    const oldGrant = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 3 })
      .where(eq(schema.oauthGrantTable.id, oldGrant.grantId));
    const [row] = await db
      .insert(schema.prerequisiteTable)
      .values({
        projectId: world.project.id,
        title: "Pending",
        ownerSide: "customer",
        isBlocking: true,
      })
      .returning();
    if (!row) throw new Error("prerequisite missing");
    const innerRequests: Array<{
      requestId: string;
      status: number;
      replayed: boolean;
    }> = [];
    const originalFetch = app.fetch.bind(app);
    vi.spyOn(app, "fetch").mockImplementation(async (...args) => {
      const response = await originalFetch(...args);
      const request = args[0];
      if (
        request instanceof Request &&
        new URL(request.url).pathname.endsWith(
          `/prerequisites/${row.id}/conditional`,
        )
      ) {
        const requestId = response.headers.get("x-taskdesk-request-id");
        if (requestId)
          innerRequests.push({
            requestId,
            status: response.status,
            replayed: response.headers.has("idempotent-replayed"),
          });
      }
      return response;
    });
    const args = {
      projectId: world.project.id,
      prerequisiteId: row.id,
      idempotencyKey: "test-write-storage-failure",
      changes: { completed: true },
      expected: {
        title: row.title,
        ownerSide: row.ownerSide,
        dueDate: null,
        isBlocking: row.isBlocking,
        completedAt: null,
        updatedAt: row.updatedAt,
      },
    };
    for (const token of [reader.access_token, oldGrant.access_token]) {
      expect(await listToolNames(app, token)).not.toContain(
        "update_project_prerequisite",
      );
      expect(
        JSON.stringify(
          await callTool(app, token, "update_project_prerequisite", args),
        ),
      ).toMatch(/not found|unknown tool/i);
    }
    expect(await listToolNames(app, writer.access_token)).toContain(
      "update_project_prerequisite",
    );
    const foreign = await setupWorld();
    expect(
      (
        await callTool(
          app,
          writer.access_token,
          "update_project_prerequisite",
          {
            ...args,
            projectId: foreign.project.id,
            idempotencyKey: "mcp-prerequisite-foreign",
          },
        )
      ).result?.isError,
    ).toBe(true);
    const prereqAudit = () =>
      db
        .select()
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.projectId, world.project.id),
            eq(schema.auditLogTable.action, "prerequisite.updated"),
            eq(schema.auditLogTable.entityId, row.id),
          ),
        );
    const beforeAudit = await prereqAudit();
    const failReceipt = () =>
      callTool(app, writer.access_token, "update_project_prerequisite", args);
    const failed = await withWriteReplayFailure(failReceipt);
    expect(failed.result?.isError).toBe(true);
    const [unchanged] = await db
      .select()
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    expect(unchanged?.completedAt).toBeNull();
    expect(unchanged?.updatedAt).toEqual(row.updatedAt);
    expect(await prereqAudit()).toEqual(beforeAudit);
    const first = await failReceipt();
    expect(toolJson(first.result)).toMatchObject({
      id: row.id,
      completedAt: expect.any(String),
    });
    expect(
      toolJson(
        (
          await callTool(
            app,
            writer.access_token,
            "update_project_prerequisite",
            args,
          )
        ).result,
      ),
    ).toEqual(toolJson(first.result));
    const afterAudit = await prereqAudit();
    expect(afterAudit).toHaveLength(beforeAudit.length + 1);
    expect(afterAudit.at(-1)).toMatchObject({
      actorId: person.userId,
      projectId: world.project.id,
      entityType: "prerequisite",
      entityId: row.id,
      action: "prerequisite.updated",
      after: { changedFields: ["completed"] },
    });
    const originalRequest = innerRequests.find(
      (request) => request.status === 200 && !request.replayed,
    );
    expect(originalRequest).toBeDefined();
    expect(afterAudit.at(-1)?.traceId).toBe(originalRequest?.requestId);
    expect(
      (
        await callTool(
          app,
          writer.access_token,
          "update_project_prerequisite",
          { ...args, idempotencyKey: "mcp-prerequisite-stale" },
        )
      ).result?.isError,
    ).toBe(true);
    const [persisted] = await db
      .select()
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    expect(persisted?.completedAt).not.toBeNull();
  });

  it("protects project health and milestone writes through OAuth", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const reader = await connect(app, person, ["project:read"]);
    const writer = await connect(app, person, [
      "project:read",
      "project:update",
    ]);
    const projectId = world.project.id;
    const call = (name: string, args: Record<string, unknown>) =>
      callTool(app, writer.access_token, name, { projectId, ...args });
    const readOnlyTools = await listToolNames(app, reader.access_token);
    const expectHidden = async (
      name: string,
      args: Record<string, unknown>,
    ) => {
      expect(readOnlyTools).not.toContain(name);
      const denied = await callTool(app, reader.access_token, name, {
        projectId,
        ...args,
      });
      expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);
    };
    const health = {
      idempotencyKey: "health-first",
      changes: { health: "green" },
      expected: { health: null },
    };
    await expectHidden("update_project_health", health);
    const firstHealth = await call("update_project_health", health);
    expect(
      toolJson((await call("update_project_health", health)).result),
    ).toEqual(toolJson(firstHealth.result));
    expect(toolJson(firstHealth.result)).toEqual({ health: "green" });
    const staleHealth = await call("update_project_health", {
      idempotencyKey: "health-stale",
      changes: { health: "red" },
      expected: { health: null },
    });
    expect(staleHealth.result?.isError).toBe(true);
    expect(toolJson((await call("get_project_health", {})).result)).toEqual({
      health: "green",
    });
    const healthRacers = [
      { health: "red", idempotencyKey: "health-race-red" },
      { health: "amber", idempotencyKey: "health-race-amber" },
    ] as const;
    const healthRace = await Promise.all(
      healthRacers.map((racer) =>
        call("update_project_health", {
          idempotencyKey: racer.idempotencyKey,
          changes: { health: racer.health },
          expected: { health: "green" },
        }),
      ),
    );
    expect(
      healthRace.filter((outcome) => outcome.result?.isError === true),
    ).toHaveLength(1);
    const healthWinnerIndex = healthRace.findIndex(
      (outcome) => outcome.result?.isError !== true,
    );
    expect(healthWinnerIndex).toBeGreaterThanOrEqual(0);
    expect(toolJson((await call("get_project_health", {})).result)).toEqual({
      health: healthRacers[healthWinnerIndex]?.health,
    });

    const draft = {
      name: "Acceptance",
      date: "2026-12-20T00:00:00.000Z",
      customerVisible: false,
    };
    const args = { ...draft, idempotencyKey: "milestone-create" };
    await expectHidden("create_milestone", args);
    const limited = await connect(
      app,
      await personOf(world.readerLead.user.id),
      ["project:read", "project:update"],
    );
    const denied = await callTool(
      app,
      limited.access_token,
      "create_milestone",
      { projectId, ...args },
    );
    expect(denied.result?.isError).toBe(true);
    expect(
      await db
        .select()
        .from(schema.milestoneTable)
        .where(eq(schema.milestoneTable.projectId, projectId)),
    ).toHaveLength(0);
    const foreignWorkspace = await setupWorld();
    const foreign = await call("update_project_health", {
      ...health,
      projectId: foreignWorkspace.project.id,
      idempotencyKey: "foreign-health",
    });
    expect(foreign.result?.isError).toBe(true);
    const [foreignProject] = await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, foreignWorkspace.project.id));
    expect(foreignProject?.health).toBeNull();
    const created = toolJson((await call("create_milestone", args)).result);
    expect(created).toMatchObject({ ...draft, projectId, reachedAt: null });
    expect(toolJson((await call("create_milestone", args)).result)).toEqual(
      created,
    );
    expect(
      await db
        .select()
        .from(schema.milestoneTable)
        .where(eq(schema.milestoneTable.projectId, projectId)),
    ).toHaveLength(1);
    const milestoneId = (created as { id: string }).id;
    const update = {
      milestoneId,
      expected: { ...draft, reachedAt: null },
      changes: { name: "Accepted", reached: true },
    };
    const edit = { ...update, idempotencyKey: "milestone-update" };
    await expectHidden("update_milestone", edit);
    const { project: otherProject } = await createProjectFixture({
      workspaceId: world.workspaceId,
    });
    expect(
      toolJson(
        (await call("list_milestones", { projectId: otherProject.id })).result,
      ),
    ).toEqual([]);
    const wrongMilestone = await call("update_milestone", {
      ...edit,
      projectId: otherProject.id,
      idempotencyKey: "wrong-parent",
    });
    expect(wrongMilestone.result?.isError).toBe(true);
    const changed = await call("update_milestone", edit);
    expect(toolJson((await call("update_milestone", edit)).result)).toEqual(
      toolJson(changed.result),
    );
    expect(toolJson(changed.result)).toMatchObject({
      name: "Accepted",
      reachedAt: expect.any(String),
      customerVisible: false,
    });
    const stale = await call("update_milestone", {
      ...update,
      changes: { name: "Old plan" },
      idempotencyKey: "milestone-stale",
    });
    expect(stale.result?.isError).toBe(true);
    expect(toolJson((await call("list_milestones", {})).result)).toEqual([
      expect.objectContaining({ name: "Accepted", customerVisible: false }),
    ]);
    const [currentMilestone] = toolJson(
      (await call("list_milestones", {})).result,
    ) as Array<{
      name: string;
      date: string;
      reachedAt: string | null;
      customerVisible: boolean;
    }>;
    if (!currentMilestone) throw new Error("current milestone missing");
    const milestoneExpected = {
      name: currentMilestone.name,
      date: currentMilestone.date,
      reachedAt: currentMilestone.reachedAt,
      customerVisible: currentMilestone.customerVisible,
    };
    const milestoneRacers = [
      { name: "Race A", idempotencyKey: "milestone-race-a" },
      { name: "Race B", idempotencyKey: "milestone-race-b" },
    ] as const;
    const milestoneRace = await Promise.all(
      milestoneRacers.map((racer) =>
        call("update_milestone", {
          milestoneId,
          expected: milestoneExpected,
          changes: { name: racer.name },
          idempotencyKey: racer.idempotencyKey,
        }),
      ),
    );
    expect(
      milestoneRace.filter((outcome) => outcome.result?.isError === true),
    ).toHaveLength(1);
    const milestoneWinnerIndex = milestoneRace.findIndex(
      (outcome) => outcome.result?.isError !== true,
    );
    expect(milestoneWinnerIndex).toBeGreaterThanOrEqual(0);
    expect(toolJson((await call("list_milestones", {})).result)).toEqual([
      expect.objectContaining({
        name: milestoneRacers[milestoneWinnerIndex]?.name,
      }),
    ]);
  });

  it("edits contract terms only with manage_settings and a matching snapshot", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const updater = await connect(app, person, ["project:update"]);
    const manager = await connect(app, person, [
      "project:manage_settings",
      "time_entry:read_any",
    ]);
    const projectId = world.project.id;
    const name = "update_project_contract";
    const terms = {
      startDate: "2026-12-01",
      endDate: "2027-02-01",
      contractedMinutes: 900,
      coverage: "12x5",
      kickoffStatus: "scheduled",
      kickoffDate: "2026-12-21",
    };
    const args = {
      projectId,
      changes: terms,
      expected: null,
      idempotencyKey: "create-contract",
    };
    expect(await listToolNames(app, updater.access_token)).not.toContain(name);
    const denied = await callTool(app, updater.access_token, name, args);
    expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);
    expect(await db.select().from(schema.projectContractTable)).toHaveLength(0);
    const write = (patch: Record<string, unknown>) =>
      callTool(app, manager.access_token, name, { projectId, ...patch });
    const partialCreation = await write({
      ...args,
      changes: { contractedMinutes: 900 },
      idempotencyKey: "incomplete-contract",
    });
    expect(partialCreation.result?.isError).toBe(true);
    const created = toolJson((await write(args)).result);
    expect(created).toMatchObject({
      contract: terms,
      recentEntries: [],
      recentEntriesVisible: false,
    });
    expect(toolJson((await write(args)).result)).toEqual(created);

    const edit = {
      changes: { contractedMinutes: 1200 },
      expected: terms,
      idempotencyKey: "edit-contract",
    };
    const staleEdit = {
      changes: { contractedMinutes: 1500 },
      expected: terms,
      idempotencyKey: "competing-contract",
    };
    const outcomes = await Promise.all([write(edit), write(staleEdit)]);
    expect(outcomes.map((outcome) => outcome.result?.isError).sort()).toEqual([
      false,
      true,
    ]);
    const winner = outcomes[0].result?.isError ? staleEdit : edit;
    const stored = toolJson(
      (
        await callTool(app, manager.access_token, "get_project_contract", {
          projectId,
        })
      ).result,
    );
    expect(stored).toMatchObject({ contract: { ...terms, ...winner.changes } });
    const staleCreate = await write({
      ...args,
      idempotencyKey: "competing-create",
    });
    expect(staleCreate.result?.isError).toBe(true);
    const [row] = await db.select().from(schema.projectContractTable);
    expect(row).toMatchObject({ ...terms, ...winner.changes });
  });

  it.each([
    [
      "create_milestone",
      "project:update",
      schema.milestoneTable,
      {
        name: "Atomic milestone",
        date: "2026-12-20T00:00:00.000Z",
        customerVisible: false,
      },
      { name: "Atomic milestone" },
    ],
    [
      "create_project_prerequisite",
      "project:update",
      schema.prerequisiteTable,
      {
        title: "Atomic prerequisite",
        ownerSide: "customer",
        dueDate: null,
        isBlocking: true,
      },
      { isBlocking: true },
    ],
    [
      "update_project_contract",
      "project:manage_settings",
      schema.projectContractTable,
      {
        changes: {
          startDate: "2026-12-01",
          endDate: "2027-02-01",
          contractedMinutes: 900,
          coverage: "12x5",
          kickoffStatus: "pending",
        },
        expected: null,
      },
      { contract: { contractedMinutes: 900 } },
    ],
    [
      "create_project",
      "project:create",
      schema.projectTable,
      {
        name: "Atomic project",
        icon: "Layout",
        slug: "ATOMIC",
        kind: "project",
      },
      { name: "Atomic project" },
    ],
  ] as const)(
    "rolls back %s when saving its replay fails",
    async (tool, capability, table, fields, result) => {
      const world = await setupWorld();
      const { app } = createApp();
      const writer = await connect(app, await personOf(world.admin.user.id), [
        capability,
      ]);
      const args = {
        ...(tool === "create_project"
          ? { workspaceId: world.workspaceId }
          : { projectId: world.project.id }),
        ...fields,
        idempotencyKey: "test-write-storage-failure",
      };
      const priorRows = await db.select().from(table);
      const failed = await withWriteReplayFailure(() =>
        callTool(app, writer.access_token, tool, args),
      );
      expect(failed.result?.isError).toBe(true);
      expect(await db.select().from(table)).toEqual(priorRows);
      const retried = await callTool(app, writer.access_token, tool, args);
      expect(toolJson(retried.result)).toMatchObject(result);
      const replay = await callTool(app, writer.access_token, tool, args);
      expect(toolJson(replay.result)).toEqual(toolJson(retried.result));
      expect(await db.select().from(table)).toHaveLength(priorRows.length + 1);
    },
  );

  it.each([
    "update_project_summary",
    "update_project_health",
    "update_milestone",
  ] as const)("rolls back %s when saving its replay fails", async (tool) => {
    const world = await setupWorld();
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const projectId = world.project.id;
    const common = { projectId, idempotencyKey: "test-write-storage-failure" };
    const editedCases = {
      update_project_summary: {
        ...common,
        changes: { objective: "Commit the project objective" },
        expected: { objective: world.project.objective },
      },
      update_project_health: {
        ...common,
        changes: { health: "green" },
        expected: { health: world.project.health },
      },
      update_milestone: {
        ...common,
        milestoneId: "",
        changes: { name: "Updated milestone", customerVisible: true },
        expected: {},
      },
    };
    if (tool === "update_milestone") {
      const milestone = toolJson(
        (
          await callTool(app, writer.access_token, "create_milestone", {
            projectId,
            idempotencyKey: "preexisting-milestone",
            name: "Original milestone",
            date: "2026-12-20T00:00:00.000Z",
            customerVisible: false,
          })
        ).result,
      ) as {
        id: string;
        name: string;
        date: string;
        reachedAt: null;
        customerVisible: boolean;
      };
      editedCases.update_milestone.milestoneId = milestone.id;
      editedCases.update_milestone.expected = {
        name: milestone.name,
        date: milestone.date,
        reachedAt: milestone.reachedAt,
        customerVisible: milestone.customerVisible,
      };
    }
    const snapshot = async () => ({
      project: await db
        .select()
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, projectId)),
      milestones: await db
        .select()
        .from(schema.milestoneTable)
        .where(eq(schema.milestoneTable.projectId, projectId)),
      audit: await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.projectId, projectId)),
    });
    const before = await snapshot();
    const write = () =>
      callTool(app, writer.access_token, tool, editedCases[tool]);
    expect((await withWriteReplayFailure(write)).result?.isError).toBe(true);
    expect(await snapshot()).toEqual(before);

    const saved = toolJson((await write()).result);
    expect(saved).toMatchObject(editedCases[tool].changes);
    expect(toolJson((await write()).result)).toEqual(saved);
    if (tool === "update_milestone") {
      const visibilityRows = (rows: typeof before.audit) =>
        rows.filter(
          (row) =>
            row.action === "milestone.visibility_changed" &&
            row.entityId === editedCases.update_milestone.milestoneId,
        );
      const afterSuccess = await snapshot();
      expect(afterSuccess.audit).toHaveLength(before.audit.length + 1);
      expect(visibilityRows(afterSuccess.audit)).toHaveLength(
        visibilityRows(before.audit).length + 1,
      );
    }

    if (tool === "update_milestone") {
      await db
        .delete(schema.milestoneTable)
        .where(
          eq(
            schema.milestoneTable.id,
            editedCases.update_milestone.milestoneId,
          ),
        );
    } else {
      await db
        .update(schema.projectTable)
        .set({ deletedAt: new Date() })
        .where(eq(schema.projectTable.id, projectId));
    }
    const replay = await write();
    expect(replay.result?.isError).toBe(true);
    expect(JSON.stringify(replay.result?.content)).toContain(
      tool === "update_milestone" ? "Milestone not found" : "Project not found",
    );
  });

  it("refuses to replay creation after a workspace Lead loses access to the live project", async () => {
    const world = await setupWorld();
    const { user } = await addCanonicalMember(world.workspaceId, "lead");
    // Workspaces can give a Lead project creation without granting reach to other projects.
    await db
      .update(schema.roleTable)
      .set({
        capabilities: sql`${schema.roleTable.capabilities} || '["project:create"]'::jsonb`,
      })
      .where(
        and(
          eq(schema.roleTable.workspaceId, world.workspaceId),
          eq(schema.roleTable.scope, "workspace"),
          eq(schema.roleTable.key, "lead"),
        ),
      );
    const { app } = createApp();
    const writer = await connect(app, await personOf(user.id), [
      "project:create",
    ]);
    const args = {
      workspaceId: world.workspaceId,
      name: "Lead-created project",
      slug: "LEADCREATED",
      kind: "project",
      icon: "Layout",
      idempotencyKey: "lead-project-create",
    };
    const create = () =>
      callTool(app, writer.access_token, "create_project", args);
    const created = toolJson((await create()).result) as { id: string };
    expect(created).toMatchObject({ slug: "LEADCREATED" });
    expect(toolJson((await create()).result)).toEqual(created);

    expect(
      await db.transaction((tx) =>
        revokeProjectCreatorGrantsForProject(tx, world.workspaceId, created.id),
      ),
    ).toBe(1);
    const denied = await create();
    expect(denied.result?.isError).toBe(true);
    expect(JSON.stringify(denied.result?.content)).toContain(
      "Project not found",
    );
    const [project] = await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, created.id));
    expect(project?.deletedAt).toBeNull();
  });

  it("creates a managed service once and enforces inheritance versions and capability", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const reader = await connect(app, person, ["project:read"]);
    const creator = await connect(app, person, [
      "project:create",
      "project:read",
      "project:manage_settings",
    ]);
    const calendar = await createCalendar({
      workspaceId: world.workspaceId,
      name: "Business hours",
      timezone: "UTC",
      windows: { mon: [{ from: 540, to: 1020 }] },
      holidays: [],
      actor: {
        actorId: world.admin.user.id,
        actorType: "person",
        apiKeyId: null,
      },
    });
    const args = {
      workspaceId: world.workspaceId,
      idempotencyKey: "managed-create",
      name: "Coverage",
      icon: "Layout",
      slug: "COVERAGE",
      kind: "managed_service",
      supportLevel: "L2",
      serviceCalendarId: calendar.id,
    };
    expect(await listToolNames(app, reader.access_token)).not.toContain(
      "create_project",
    );
    expect(
      JSON.stringify(
        await callTool(app, reader.access_token, "create_project", args),
      ),
    ).toMatch(/not found|unknown tool/i);
    const created = toolJson(
      (await callTool(app, creator.access_token, "create_project", args))
        .result,
    ) as { id: string };
    expect(created).toMatchObject({
      slug: "COVERAGE",
      kind: "managed_service",
      supportLevel: "L2",
      serviceCalendarId: calendar.id,
    });
    expect(
      toolJson(
        (await callTool(app, creator.access_token, "create_project", args))
          .result,
      ),
    ).toEqual(created);
    expect(
      await db
        .select()
        .from(schema.projectTable)
        .where(eq(schema.projectTable.slug, "COVERAGE")),
    ).toHaveLength(1);

    const projectId = created.id;
    const get = (token: string) =>
      callTool(app, token, "get_project_settings_inheritance", { projectId });
    const settings = toolJson((await get(reader.access_token)).result) as {
      projectVersion: number;
      workspaceVersion: number;
    };
    expect(settings).toMatchObject({
      serviceCalendar: { mode: "override", effectiveId: calendar.id },
    });
    const edit = {
      projectId,
      idempotencyKey: "test-write-storage-failure",
      expectedProjectVersion: settings.projectVersion,
      expectedWorkspaceVersion: settings.workspaceVersion,
      slaPolicy: { mode: "override", id: null },
    };
    const name = "update_project_settings_inheritance";
    expect(
      JSON.stringify(await callTool(app, reader.access_token, name, edit)),
    ).toMatch(/not found|unknown tool/i);
    expect(await listToolNames(app, reader.access_token)).not.toContain(name);
    const listing = await rpc(app, creator.access_token, {
      id: 1,
      method: "tools/list",
      params: {},
    });
    const catalog = (await listing.json()) as {
      result: { tools: Array<{ name: string; inputSchema: unknown }> };
    };
    expect(
      catalog.result.tools.find((tool) => tool.name === name)?.inputSchema,
    ).toMatchObject({
      type: "object",
      properties: {
        expectedProjectVersion: { type: "integer", minimum: 1 },
        expectedWorkspaceVersion: { type: "integer", minimum: 1 },
      },
      required: expect.arrayContaining([
        "projectId",
        "idempotencyKey",
        "expectedProjectVersion",
        "expectedWorkspaceVersion",
      ]),
      additionalProperties: false,
    });
    const failed = await withWriteReplayFailure(() =>
      callTool(app, creator.access_token, name, edit),
    );
    expect(failed.result?.isError).toBe(true);
    expect(toolJson((await get(reader.access_token)).result)).toEqual(settings);
    const saved = toolJson(
      (await callTool(app, creator.access_token, name, edit)).result,
    );
    expect(saved).toMatchObject({
      projectVersion: settings.projectVersion + 1,
      slaPolicy: { mode: "override", effectiveId: null },
    });
    expect(
      toolJson((await callTool(app, creator.access_token, name, edit)).result),
    ).toEqual(saved);
    const noOp = {
      ...edit,
      idempotencyKey: "same-inheritance",
      expectedProjectVersion: settings.projectVersion + 1,
    };
    const settingsAudit = () =>
      db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.projectId, projectId));
    const auditBeforeNoOp = await settingsAudit();
    expect(
      toolJson((await callTool(app, creator.access_token, name, noOp)).result),
    ).toEqual(saved);
    expect(await settingsAudit()).toEqual(auditBeforeNoOp);

    const competingEdit = {
      ...noOp,
      slaPolicy: { mode: "inherit" },
    };
    const attempts = await Promise.all(
      ["first-inheritance-writer", "second-inheritance-writer"].map(
        (idempotencyKey) =>
          callTool(app, creator.access_token, name, {
            ...competingEdit,
            idempotencyKey,
          }),
      ),
    );
    expect(attempts.filter(({ result }) => !result?.isError)).toHaveLength(1);
    const rejected = attempts.find(({ result }) => result?.isError);
    expect(JSON.stringify(rejected?.result?.content)).toContain(
      "project_settings_conflict",
    );
    expect(toolJson((await get(reader.access_token)).result)).toMatchObject({
      projectVersion: settings.projectVersion + 2,
      slaPolicy: { mode: "inherit" },
    });
    expect(
      toolJson((await callTool(app, creator.access_token, name, noOp)).result),
    ).toEqual(saved);
    const stale = await callTool(app, creator.access_token, name, {
      ...edit,
      idempotencyKey: "stale-inheritance",
      slaPolicy: { mode: "inherit" },
    });
    expect(stale.result?.isError).toBe(true);
    expect(JSON.stringify(stale.result?.content)).toContain(
      "project_settings_conflict",
    );
    const foreign = await setupWorld();
    const cross = await callTool(app, creator.access_token, "create_project", {
      ...args,
      workspaceId: foreign.workspaceId,
      slug: "FOREIGN",
      idempotencyKey: "foreign-create",
    });
    expect(cross.result?.isError).toBe(true);
    expect(
      await db
        .select()
        .from(schema.projectTable)
        .where(eq(schema.projectTable.slug, "FOREIGN")),
    ).toHaveLength(0);
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, projectId));
    const deletedInheritanceReplay = await callTool(
      app,
      creator.access_token,
      name,
      edit,
    );
    expect(deletedInheritanceReplay.result?.isError).toBe(true);
    expect(JSON.stringify(deletedInheritanceReplay.result?.content)).toContain(
      "Project not found",
    );
    const deletedReplay = await callTool(
      app,
      creator.access_token,
      "create_project",
      args,
    );
    expect(deletedReplay.result?.isError).toBe(true);
    expect(JSON.stringify(deletedReplay.result?.content)).toContain(
      "Project not found",
    );
  });

  it("applies one competing Project Lead edit and replays a bounded receipt", async () => {
    const world = await setupWorld();
    const { user } = await addMember(world.workspaceId, "member");
    const projectId = world.project.id;
    await grantProjectRole(
      user.id,
      projectId,
      BUILT_IN_ROLES.lead.capabilities,
    );
    const description = "d".repeat(270 * 1024);
    await db
      .update(schema.projectTable)
      .set({ description })
      .where(eq(schema.projectTable.id, projectId));
    const { app } = createApp();
    const updater = await connect(app, await personOf(user.id), [
      "project:update",
    ]);
    const fields = {
      projectId,
      changes: { name: "Ready for delivery", slug: "DELIVERY" },
      expected: { name: world.project.name, slug: world.project.slug },
      idempotencyKey: "test-write-storage-failure",
    };
    const write = (input: typeof fields) =>
      callTool(app, updater.access_token, "update_project", input);
    const getRow = async () => {
      const [row] = await db
        .select()
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, projectId));
      return row;
    };
    const failed = await withWriteReplayFailure(() => write(fields));
    expect(failed.result?.isError).toBe(true);
    expect(await getRow()).toMatchObject(fields.expected);
    const other = {
      ...fields,
      changes: { ...fields.changes, name: "Ready for handover" },
      idempotencyKey: "competing-field-edit",
    };
    const results = await Promise.all([write(fields), write(other)]);
    expect(
      results.filter(({ result }) => result && !result.isError),
    ).toHaveLength(1);
    const won = results[0].result?.isError ? other : fields;
    const receipt = { projectId, changedFields: ["name", "slug"] };
    expect(toolJson((await write(won)).result)).toEqual(receipt);
    const rejected = results.find(({ result }) => result?.isError);
    expect(JSON.stringify(rejected?.result?.content)).toContain(
      "Project fields changed",
    );
    expect(await getRow()).toMatchObject({ ...won.changes, description });
    const outsider = await setupWorld();
    const denied = await write({
      ...fields,
      projectId: outsider.project.id,
      idempotencyKey: "outside",
    });
    expect(denied.result?.isError).toBe(true);
    expect(JSON.stringify(denied.result?.content)).toContain(
      "Project not found",
    );
    expect(await listToolNames(app, updater.access_token)).not.toContain(
      "update_project_settings",
    );
  });

  it("retries a project edit when PostgreSQL aborts its commit with a deadlock", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const writer = await connect(app, await personOf(world.admin.user.id), [
      "project:update",
    ]);
    const projectId = world.project.id;
    const key = "test-field-edit-deadlock";
    await db.execute(sql`CREATE SEQUENCE test_field_edit_deadlock_attempt`);
    try {
      await db.execute(sql`
        CREATE FUNCTION test_field_edit_deadlock() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.key = 'test-field-edit-deadlock' AND NEW.state = 'done'
             AND nextval('test_field_edit_deadlock_attempt') = 1 THEN
            RAISE EXCEPTION 'test deadlock at transaction commit' USING ERRCODE = '40P01';
          END IF;
          RETURN NEW;
        END;
        $$`);
      await db.execute(sql`
        CREATE CONSTRAINT TRIGGER test_field_edit_deadlock
        AFTER UPDATE ON idempotency_key DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION test_field_edit_deadlock()`);
      const write = () =>
        callTool(app, writer.access_token, "update_project", {
          projectId,
          idempotencyKey: key,
          changes: { slug: "DEADLOCKRETRY" },
          expected: { slug: world.project.slug },
        });
      const first = toolJson((await write()).result);
      expect(first).toEqual({ projectId, changedFields: ["slug"] });
      expect(toolJson((await write()).result)).toEqual(first);
      const attempts = await db.execute<{ last_value: string }>(
        sql`SELECT last_value FROM test_field_edit_deadlock_attempt`,
      );
      expect(Number(attempts.rows[0]?.last_value)).toBe(2);
      expect(
        await db
          .select()
          .from(schema.projectSlugClaimTable)
          .where(eq(schema.projectSlugClaimTable.slug, "DEADLOCKRETRY")),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(schema.auditLogTable)
          .where(
            and(
              eq(schema.auditLogTable.projectId, projectId),
              eq(
                schema.auditLogTable.action,
                "project.general_settings_updated",
              ),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await db.execute(
        sql`DROP TRIGGER IF EXISTS test_field_edit_deadlock ON idempotency_key`,
      );
      await db.execute(sql`DROP FUNCTION IF EXISTS test_field_edit_deadlock()`);
      await db.execute(sql`DROP SEQUENCE test_field_edit_deadlock_attempt`);
    }
  });

  it("writes settings with a settings-only grant and rechecks it on replay", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const person = await personOf(world.admin.user.id);
    const { user } = await addCanonicalMember(world.workspaceId, "lead");
    const manager = await personOf(user.id);
    const projectId = world.project.id;
    await grantProjectRole(
      user.id,
      projectId,
      BUILT_IN_ROLES.lead.capabilities,
    );
    const writer = await connect(app, person, ["project:manage_settings"]);
    const settings = {
      projectId,
      idempotencyKey: "settings-only-grant",
      changes: {
        supportLevel: "L2",
        managerId: manager.personId,
        startDate: "2026-12-18",
        endDate: "2027-01-18",
      },
      expected: {
        supportLevel: null,
        managerId: null,
        startDate: null,
        endDate: null,
      },
    };
    const write = (input: Record<string, unknown>) =>
      callTool(app, writer.access_token, "update_project_settings", input);
    const saved = toolJson((await write(settings)).result);
    expect(saved).toEqual({
      projectId,
      changedFields: expect.arrayContaining(Object.keys(settings.changes)),
    });
    const stale = await write({
      ...settings,
      idempotencyKey: "stale-start-date",
      changes: { startDate: "2027-02-01" },
      expected: { startDate: null },
    });
    expect(stale.result?.isError).toBe(true);
    expect(JSON.stringify(stale.result?.content)).toContain(
      "Project fields changed",
    );
    const key = await createPersonalApiKey(
      { userId: person.userId },
      {
        name: "Project settings",
        capabilities: ["project:update", "project:manage_settings"],
        isMcp: false,
      },
    );
    const patch = (body: Record<string, unknown>, idempotencyKey: string) =>
      app.request(`/api/project/${projectId}/fields`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${key.key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(body),
      });
    const level = {
      changes: { supportLevel: "L3" },
      expected: { supportLevel: "L2" },
    };
    expect((await patch(level, "settings-replay")).status).toBe(200);
    expect(
      (await patch(level, "settings-replay")).headers.get(
        "idempotent-replayed",
      ),
    ).toBe("true");
    const legacyPut = (body: Record<string, unknown>, idempotencyKey: string) =>
      app.request(`/api/project/${projectId}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${key.key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(body),
      });
    expect(
      (await legacyPut({ supportLevel: "L3" }, "legacy-settings")).status,
    ).toBe(200);
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify({ project: ["update"] }) })
      .where(eq(schema.apikeyTable.id, key.id));
    expect((await patch(level, "settings-replay")).status).toBe(403);
    expect(
      (await legacyPut({ supportLevel: "L3" }, "legacy-settings")).status,
    ).toBe(403);
    expect(
      (
        await patch(
          { changes: { parentId: projectId }, expected: { parentId: null } },
          "ownership-change",
        )
      ).status,
    ).toBe(400);

    const legacyBody = {
      description: "Legacy client",
      changes: { supportLevel: null },
      expected: { supportLevel: "L3" },
    };
    const legacy = await legacyPut(legacyBody, "legacy-fields");
    expect(legacy.status).toBe(200);
    const [row] = await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId));
    expect(row).toMatchObject({
      ...settings.changes,
      description: "Legacy client",
      supportLevel: "L3",
      parentId: null,
    });
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, projectId));
    expect((await legacyPut(legacyBody, "legacy-fields")).status).toBe(404);
  });

  it("tools the grant cannot use are hidden from tools/list and refused when called", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const reader = await connect(app, await personOf(world.admin.user.id));
    const names = await listToolNames(app, reader.access_token);
    for (const hidden of [
      "create_work_item",
      "delete_work_item",
      "update_work_item",
      "bulk_create_work_items",
    ])
      expect(names).not.toContain(hidden);
    const called = await callTool(
      app,
      reader.access_token,
      "create_work_item",
      {
        idempotencyKey: "k-1",
        projectId: world.project.id,
        typeId: world.type.id,
        title: "no",
      },
    );
    expect(called.error ?? called.result?.isError).toBeTruthy();
    expect(await db.select().from(schema.workItemTable)).toHaveLength(0);
    // The read grant of a member who is not on the project sees nothing of it either way.
    const outsider = await connect(
      app,
      await personOf(world.outsiderMember.user.id),
    );
    const hiddenItem = await createItem(app, world, "Not for outsiders");
    const outcome = await callTool(
      app,
      outsider.access_token,
      "get_work_item",
      {
        key: hiddenItem.key,
      },
    );
    expect(outcome.result?.isError).toBe(true);
  });

  it("401 carries WWW-Authenticate with resource_metadata", async () => {
    const { app } = createApp();
    for (const token of [null, "tdo_not-a-real-token", "tdk_a_pasted_key"]) {
      const response = await rpc(app, token, INITIALIZE);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        'resource_metadata="http://localhost:1337/.well-known/oauth-protected-resource/api/mcp"',
      );
    }
  });

  it("GET and DELETE /api/mcp are 405", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    for (const method of ["GET", "DELETE"]) {
      const response = await app.request("/api/mcp", {
        method,
        headers: { authorization: `Bearer ${token.access_token}` },
      });
      expect(response.status).toBe(405);
    }
  });

  it("an Origin outside the allow-list is rejected with 403", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAllowedOrigins: ["https://claude.ai"] });
    const bad = await rpc(app, token.access_token, INITIALIZE, {
      origin: "https://evil.example",
    });
    expect(bad.status).toBe(403);
    const good = await rpc(app, token.access_token, INITIALIZE, {
      origin: "https://claude.ai",
    });
    expect(good.status).toBe(200);
    // No Origin at all (a non-browser client) is allowed.
    expect((await rpc(app, token.access_token, INITIALIZE)).status).toBe(200);
  });

  it("CORS has no credentials header and only the allow-listed origin", async () => {
    const { app } = createApp();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAllowedOrigins: ["https://claude.ai"] });
    const preflight = (origin: string) =>
      app.request("/api/mcp", {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      });
    const allowed = await preflight("https://claude.ai");
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "https://claude.ai",
    );
    expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();
    const denied = await preflight("https://evil.example");
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    // The closed default is untouched everywhere else.
    const other = await app.request("/api/work-items/search", {
      method: "OPTIONS",
      headers: {
        origin: "https://claude.ai",
        "access-control-request-method": "POST",
      },
    });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("MCP CORS headers are withheld when remote MCP is off, feature.mcp is off, or on the portal host", async () => {
    const { app } = createApp();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAllowedOrigins: ["https://claude.ai"] });
    const paths = [
      "/api/mcp",
      "/api/oauth/token",
      "/.well-known/oauth-protected-resource/api/mcp",
      "/.well-known/oauth-authorization-server",
    ];
    const probe = (path: string, host?: string) =>
      app.request(path, {
        method: "OPTIONS",
        headers: {
          origin: "https://claude.ai",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization",
          ...(host ? { host } : {}),
        },
      });
    const expectClosed = async (host?: string) => {
      for (const path of paths) {
        const response = await probe(path, host);
        expect(
          response.headers.get("access-control-allow-origin"),
          path,
        ).toBeNull();
        // The closed default only reflects what was asked; it never adds the MCP-specific list.
        expect(
          response.headers.get("access-control-allow-headers") ?? "",
          path,
        ).not.toMatch(/mcp-session-id/i);
        expect(
          response.headers.get("access-control-expose-headers"),
          path,
        ).toBeNull();
      }
    };
    // Open: the agent host answers the narrow block.
    expect(
      (await probe("/api/mcp")).headers.get("access-control-allow-origin"),
    ).toBe("https://claude.ai");
    // Portal host: never.
    await expectClosed("portal.localhost:5174");
    // feature.mcp off.
    await db
      .update(schema.instanceFeatureFlagTable)
      .set({ enabled: false })
      .where(eq(schema.instanceFeatureFlagTable.featureKey, "feature.mcp"));
    await expectClosed();
    await db
      .update(schema.instanceFeatureFlagTable)
      .set({ enabled: true })
      .where(eq(schema.instanceFeatureFlagTable.featureKey, "feature.mcp"));
    // Remote setting off.
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    await expectClosed();
  });

  it("a successful transport response is not cacheable", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    const response = await rpc(app, token.access_token, INITIALIZE);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("404 when the setting is off and on the portal host", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    const portal = await rpc(app, token.access_token, INITIALIZE, {
      host: "portal.localhost:5174",
    });
    expect(portal.status).toBe(404);
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    expect((await rpc(app, token.access_token, INITIALIZE)).status).toBe(404);
  });

  it("a destructive tool returns a pending action, approved only in the browser (RF4)", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const owner = await personOf(world.admin.user.id);
    const token = await connect(app, owner, WRITE_GRANT_CAPABILITIES);
    const item = await createItem(app, world, "Delete me");
    const asked = await callTool(app, token.access_token, "delete_work_item", {
      idempotencyKey: "del-1",
      key: item.key,
    });
    expect(asked.result?.isError).not.toBe(true);
    const envelope = toolJson(asked.result) as {
      status: string;
      deleted: boolean;
      pendingActionId: string;
    };
    expect(envelope.status).toBe("pending_human_approval");
    expect(envelope.deleted).toBe(false);
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);

    // The connector cannot approve its own action through the transport.
    const self = await callTool(app, token.access_token, "get_pending_action", {
      pendingActionId: envelope.pendingActionId,
    });
    expect(self.result?.isError).not.toBe(true);

    // The access token expires; the grant is still valid. The owner approves in the browser.
    await db
      .update(schema.oauthAccessTokenTable)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await rpc(app, token.access_token, INITIALIZE)).status).toBe(401);
    const approve = await approveInBrowser(
      app,
      world.admin.user,
      envelope.pendingActionId,
    );
    expect(approve.status, await approve.clone().text()).toBeLessThan(300);
    const [deleted] = await db.select().from(schema.workItemTable);
    expect(deleted?.deletedAt).toBeInstanceOf(Date);
  });

  it("a pending action is refused after the grant is revoked (RF4)", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(
      app,
      await personOf(world.admin.user.id),
      WRITE_GRANT_CAPABILITIES,
    );
    const item = await createItem(app, world, "Keep me");
    const asked = await callTool(app, token.access_token, "delete_work_item", {
      idempotencyKey: "del-2",
      key: item.key,
    });
    const envelope = toolJson(asked.result) as { pendingActionId: string };
    await revokeGrant(token.grantId, "user");
    const approve = await approveInBrowser(
      app,
      world.admin.user,
      envelope.pendingActionId,
    );
    expect(approve.status).toBeGreaterThanOrEqual(400);
    const [kept] = await db.select().from(schema.workItemTable);
    expect(kept?.deletedAt).toBeNull();
  });

  it("an idempotency key is honored across a retried tools/call", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(
      app,
      await personOf(world.admin.user.id),
      WRITE_GRANT_CAPABILITIES,
    );
    const args = {
      idempotencyKey: "create-once",
      projectId: world.project.id,
      typeId: world.type.id,
      title: "Created once",
    };
    const first = await callTool(
      app,
      token.access_token,
      "create_work_item",
      args,
    );
    const second = await callTool(
      app,
      token.access_token,
      "create_work_item",
      args,
    );
    expect(first.result?.isError, JSON.stringify(first)).not.toBe(true);
    expect(second.result?.isError).not.toBe(true);
    expect(await db.select().from(schema.workItemTable)).toHaveLength(1);
  });

  it("the audit row has origin mcp, oauthGrantId and clientId", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await callTool(app, token.access_token, "whoami");
    const [grant] = await db.select().from(schema.oauthGrantTable);
    const rows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp.request"));
    // `whoami` is one internal request, so exactly one audited call.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({
      agentOriginated: true,
      oauthGrantId: grant?.id,
      clientId: grant?.clientId,
    });
  });

  it("a 429 from the canonical per-key limit surfaces as a tool error", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    const token = await connect(app, await personOf(world.admin.user.id));
    await db
      .update(apiKeyExtensionTable)
      .set({ rateLimitPerMinute: 1 })
      .where(eq(apiKeyExtensionTable.isMcp, true));
    const first = await callTool(app, token.access_token, "whoami");
    expect(first.result?.isError).not.toBe(true);
    const second = await callTool(app, token.access_token, "whoami");
    expect(second.result?.isError).toBe(true);
    expect(JSON.stringify(second.result)).toMatch(/429|rate/i);
  });
});
