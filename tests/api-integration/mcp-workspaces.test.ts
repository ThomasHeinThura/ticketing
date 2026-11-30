import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createPersonalApiKey,
  createServiceApiKey,
} from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { seedWorkspaceBuiltInRoles } from "../../apps/api/src/workspace/built-in-roles.repository";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  callTool,
  connect,
  enableRemoteMcp,
  listToolNames,
  toolJson,
  WRITE_GRANT_CAPABILITIES,
} from "./helpers/mcp-remote";
import { addMember } from "./helpers/reach-world";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

/** Two workspaces, one person per role: nobody here is an owner or an instance administrator. */
async function world() {
  const a = await createWorkspaceMember({
    role: "owner",
    workspaceName: "Alpha",
    userName: "Alpha owner",
  });
  const b = await createWorkspaceMember({
    role: "owner",
    workspaceName: "Bravo",
    userName: "Bravo owner",
  });
  const member = await addMember(a.workspace.id, "member");
  const viewer = await addMember(a.workspace.id, "viewer");
  // The viewer also reaches Bravo; the member never does.
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: b.workspace.id,
    userId: viewer.user.id,
    role: "viewer",
    joinedAt: new Date(),
  });
  await seedWorkspaceBuiltInRoles(db, b.workspace.id);
  return { a, b, member, viewer };
}

async function keyFor(userId: string, capabilities?: string[], isMcp = true) {
  return createPersonalApiKey(
    { userId },
    {
      name: "workspace discovery",
      isMcp,
      ...(capabilities ? { capabilities } : {}),
    },
  );
}

function listWorkspaces(
  app: ReturnType<typeof createApp>["app"],
  rawKey: string,
  path = "/api/mcp/workspaces",
) {
  mockAnonymousSession();
  return app.request(path, { headers: { "x-api-key": rawKey } });
}

async function names(app: ReturnType<typeof createApp>["app"], rawKey: string) {
  const response = await listWorkspaces(app, rawKey);
  expect(response.status, await response.clone().text()).toBe(200);
  return (
    (await response.json()) as { workspaces: Array<{ name: string }> }
  ).workspaces.map((workspace) => workspace.name);
}

describe("GET /api/mcp/workspaces: the person's own RBAC, never more", () => {
  it("a member's key lists only the workspace the member belongs to", async () => {
    const { member } = await world();
    const { app } = createApp();
    const key = await keyFor(member.user.id);
    expect(await names(app, key.key)).toEqual(["Alpha"]);
  });

  it("a viewer's key lists exactly the viewer's own reachable workspaces", async () => {
    const { viewer } = await world();
    const { app } = createApp();
    const key = await keyFor(viewer.user.id);
    expect(await names(app, key.key)).toEqual(["Alpha", "Bravo"]);
  });

  it("returns exactly id and name, never members, settings or counts", async () => {
    const { member, a } = await world();
    const { app } = createApp();
    const response = await listWorkspaces(
      app,
      (await keyFor(member.user.id)).key,
    );
    const body = (await response.json()) as {
      workspaces: Array<Record<string, unknown>>;
    };
    expect(Object.keys(body)).toEqual(["workspaces"]);
    expect(body.workspaces).toEqual([{ id: a.workspace.id, name: "Alpha" }]);
    expect(Object.keys(body.workspaces[0] ?? {}).sort()).toEqual([
      "id",
      "name",
    ]);
  });

  it("filters by the key's capabilities", async () => {
    const { viewer } = await world();
    const { app } = createApp();
    const narrow = await keyFor(viewer.user.id, ["project:read"]);
    expect(await names(app, narrow.key)).toEqual([]);
  });

  it("a personal MCP key still lists its workspaces while remote MCP is off", async () => {
    const { viewer } = await world();
    const { app } = createApp();
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    const key = await keyFor(viewer.user.id);
    expect(await names(app, key.key)).toEqual(["Alpha", "Bravo"]);
  });

  it("a plain non-mcp personal key is refused", async () => {
    const { member } = await world();
    const { app } = createApp();
    const key = await keyFor(member.user.id, undefined, false);
    expect((await listWorkspaces(app, key.key)).status).toBe(403);
  });

  it("a workspace service key is refused", async () => {
    const { a } = await world();
    const { app } = createApp();
    const created = await createServiceApiKey(
      { userId: a.user.id },
      a.workspace.id,
      { name: "ci-bot", capabilities: ["workspace:read"] },
    );
    expect((await listWorkspaces(app, created.key)).status).toBe(403);
  });

  it("a session may call it too, and sees only its own workspaces", async () => {
    const { member } = await world();
    const { app } = createApp();
    mockAuthenticatedSession(member.user);
    const response = await app.request("/api/mcp/workspaces");
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { workspaces: unknown[] }).workspaces,
    ).toHaveLength(1);
  });

  it("the session-only /api/workspace list stays closed to keys", async () => {
    const { member } = await world();
    const { app } = createApp();
    const response = await listWorkspaces(
      app,
      (await keyFor(member.user.id)).key,
      "/api/workspace",
    );
    expect(response.status).toBe(403);
  });

  it("a key never reaches a workspace outside its person's reach, even with a guessed id", async () => {
    const { member, b } = await world();
    const { app } = createApp();
    const key = await keyFor(member.user.id);
    mockAnonymousSession();
    const projects = await app.request(
      `/api/project?workspaceId=${b.workspace.id}`,
      { headers: { "x-api-key": key.key } },
    );
    expect([403, 404]).toContain(projects.status);
    expect(await names(app, key.key)).not.toContain("Bravo");
  });

  it("a role downgrade or removal narrows the result on the next request", async () => {
    const { viewer, b } = await world();
    const { app } = createApp();
    const key = await keyFor(viewer.user.id);
    expect(await names(app, key.key)).toEqual(["Alpha", "Bravo"]);
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.userId, viewer.user.id),
          eq(schema.workspaceUserTable.workspaceId, b.workspace.id),
        ),
      );
    expect(await names(app, key.key)).toEqual(["Alpha"]);
  });
});

describe("remote list_workspaces and tools follow the person's RBAC", () => {
  it("a member's and a viewer's grant each list only their own workspaces and get no tools their RBAC lacks", async () => {
    const { member, viewer, a } = await world();
    const { app } = createApp();
    const personOf = async (userId: string) => {
      const [person] = await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, userId));
      return { userId, personId: person?.id ?? "" };
    };
    const memberToken = await connect(
      app,
      await personOf(member.user.id),
      WRITE_GRANT_CAPABILITIES,
    );
    const viewerToken = await connect(
      app,
      await personOf(viewer.user.id),
      WRITE_GRANT_CAPABILITIES,
    );

    const memberList = await callTool(
      app,
      memberToken.access_token,
      "list_workspaces",
    );
    expect(toolJson(memberList.result)).toEqual({
      workspaces: [{ id: a.workspace.id, name: "Alpha" }],
    });
    const viewerList = await callTool(
      app,
      viewerToken.access_token,
      "list_workspaces",
    );
    expect(
      (
        toolJson(viewerList.result) as {
          workspaces: Array<{ name: string }>;
        }
      ).workspaces.map((workspace) => workspace.name),
    ).toEqual(["Alpha", "Bravo"]);

    // Both asked for write access, but a viewer's role holds none of it: no write tools.
    const viewerTools = await listToolNames(app, viewerToken.access_token);
    for (const writeTool of [
      "create_work_item",
      "update_work_item",
      "delete_work_item",
      "transition_work_item",
      "add_comment",
    ])
      expect(viewerTools).not.toContain(writeTool);
    expect(viewerTools).toContain("get_work_item");
    const memberTools = await listToolNames(app, memberToken.access_token);
    expect(memberTools).toContain("get_work_item");

    // A guessed workspace outside the member's reach is refused through the tools too.
    const outside = await callTool(
      app,
      memberToken.access_token,
      "list_projects",
      { workspaceId: "workspace-that-is-not-theirs" },
    );
    expect(outside.result?.isError).toBe(true);
  });

  it("a role downgrade narrows the tools and workspaces on the next request", async () => {
    const { member, a } = await world();
    const { app } = createApp();
    const [person] = await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, member.user.id));
    const token = await connect(
      app,
      { userId: member.user.id, personId: person?.id ?? "" },
      WRITE_GRANT_CAPABILITIES,
    );
    expect(await listToolNames(app, token.access_token)).toContain(
      "create_work_item",
    );
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    await seedWorkspaceBuiltInRoles(db, a.workspace.id);
    const after = await listToolNames(app, token.access_token);
    expect(after).not.toContain("create_work_item");
    expect(after).toContain("get_work_item");
    // Removed altogether: nothing is listed and the read tools disappear on the next call.
    await db
      .delete(schema.workspaceUserTable)
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    const gone = await callTool(app, token.access_token, "list_workspaces");
    expect(toolJson(gone.result)).toEqual({ workspaces: [] });
    expect(await listToolNames(app, token.access_token)).not.toContain(
      "get_work_item",
    );
  });
});
