import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { customFieldTable } from "../../apps/api/src/database/migration-schema";
import { apiKeyExtensionTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { resolveRequestIdentity } from "../../apps/api/src/permissions/resolve-request-identity";
import { addMember as addTeamMember } from "../../apps/api/src/team/repository";
import {
  deleteWorkspaceProjectListRow,
  listLiveWorkspaceProjectReachFacts,
  upsertWorkspaceProjectListRow,
  workspaceStaffMembershipExists,
} from "../../apps/api/src/user-preference/repository";
import { projectListWriteTestHooks } from "../../apps/api/src/user-preference/service";
import {
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_NULL_REVISION,
  type ProjectListPreferenceValue,
  SETTINGS_MAX_ROWS_PER_PERSON,
} from "../../apps/api/src/user-preference/whitelist";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
} from "./helpers/fixtures";
import { makeCustomField, workItemWorld } from "./helpers/p4-closeout";

type App = ReturnType<typeof createApp>["app"];

function hashApiKey(rawKey: string): string {
  return createHash("sha256")
    .update(rawKey)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function personIdOf(userId: string) {
  const person = await db.query.personTable.findFirst({
    where: eq(schema.personTable.userId, userId),
  });
  if (!person) throw new Error("person was not provisioned");
  return person.id;
}

async function rowsFor(userId: string) {
  return db
    .select()
    .from(schema.userPreferenceTable)
    .where(eq(schema.userPreferenceTable.personId, await personIdOf(userId)));
}

async function preferenceAuditCount(userId: string) {
  const rows = await db
    .select({ id: schema.auditLogTable.id })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.action, "user_preference.updated"),
        eq(schema.auditLogTable.entityId, await personIdOf(userId)),
      ),
    );
  return rows.length;
}

const patch = (app: App, body: unknown) =>
  app.request("/api/me/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const get = async (app: App) => {
  const response = await app.request("/api/me/settings");
  expect(response.status).toBe(200);
  return (await response.json()) as { settings: Record<string, unknown> };
};

describe("API integration: GET/PATCH /api/me/settings (settings-hierarchy.md ST-12..ST-16)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("requires authentication", async () => {
    mockAnonymousSession();
    const { app } = createApp();
    expect((await app.request("/api/me/settings")).status).toBe(401);
    expect((await patch(app, { density: "compact" })).status).toBe(401);
  });

  it("ST-13: round-trips density, maps it to a global row and upserts idempotently", async () => {
    const member = await createWorkspaceMember();
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    expect(await get(app)).toEqual({ settings: {} });

    expect((await patch(app, { density: "compact" })).status).toBe(200);
    const first = (await rowsFor(member.user.id))[0];
    expect(await preferenceAuditCount(member.user.id)).toBe(1);
    expect((await patch(app, { density: "compact" })).status).toBe(200);
    expect((await rowsFor(member.user.id))[0]?.updatedAt).toEqual(
      first?.updatedAt,
    );
    expect(await preferenceAuditCount(member.user.id)).toBe(1);
    const replaced = await patch(app, { density: "comfortable" });
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toEqual({
      settings: { density: "comfortable" },
    });
    expect(await preferenceAuditCount(member.user.id)).toBe(2);

    const rows = await rowsFor(member.user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scope: "global",
      scopeId: null,
      key: "density",
      value: "comfortable",
    });
    expect(await get(app)).toEqual({ settings: { density: "comfortable" } });

    // null clears the key.
    expect(await (await patch(app, { density: null })).json()).toEqual({
      settings: {},
    });
    expect(await rowsFor(member.user.id)).toHaveLength(0);
  });

  it("ST-13: returns only the caller's own rows and never a non-whitelisted row", async () => {
    const alice = await createWorkspaceMember();
    const bob = await createWorkspaceMember();
    const { app } = createApp();

    mockAuthenticatedSession(alice.user);
    await patch(app, { density: "compact" });
    mockAuthenticatedSession(bob.user);
    await patch(app, { density: "comfortable" });
    // What POST /api/views/{id}/pin stores is never served here.
    await db.insert(schema.userPreferenceTable).values({
      personId: await personIdOf(bob.user.id),
      scope: "global",
      key: "pinned_view_ids",
      value: ["secret-view"],
    });

    const bobText = await (await app.request("/api/me/settings")).text();
    expect(JSON.parse(bobText)).toEqual({
      settings: { density: "comfortable" },
    });
    expect(bobText).not.toContain("secret-view");

    mockAuthenticatedSession(alice.user);
    expect(await get(app)).toEqual({ settings: { density: "compact" } });
  });

  it("ST-15: stores layout.<projectId> as a project row and 404s for a project the caller cannot reach", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const other = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, ["work_item:read"]);
    await grantProjectRole(owner.user.id, other.project.id, ["work_item:read"]);
    const outsider = await createWorkspaceMember({ role: "owner" });
    const insider = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: insider.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const { app } = createApp();

    mockAuthenticatedSession(owner.user);
    const ok = await patch(app, {
      [`layout.${project.id}`]: "list",
      [`layout.${other.project.id}`]: "board",
      density: "compact",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      settings: {
        density: "compact",
        [`layout.${project.id}`]: "list",
        [`layout.${other.project.id}`]: "board",
      },
    });
    const layoutRow = (await rowsFor(owner.user.id)).find(
      (row) => row.scopeId === project.id,
    );
    expect(layoutRow).toMatchObject({
      scope: "project",
      scopeId: project.id,
      key: "layout",
      value: "list",
    });

    // Outsider and a workspace member without project reach: 404, nothing written.
    for (const user of [outsider.user, insider.user]) {
      mockAuthenticatedSession(user);
      const denied = await patch(app, {
        density: "compact",
        [`layout.${project.id}`]: "board",
      });
      expect(denied.status).toBe(404);
      expect(await rowsFor(user.id)).toHaveLength(0);
      expect(await get(app)).toEqual({ settings: {} });
    }
    mockAuthenticatedSession(outsider.user);
    expect(
      (await patch(app, { "layout.no-such-project": "board" })).status,
    ).toBe(404);

    // A soft-deleted project is unreachable on write and omitted on read.
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, other.project.id));
    mockAuthenticatedSession(owner.user);
    expect(
      (await patch(app, { [`layout.${other.project.id}`]: "list" })).status,
    ).toBe(404);
    expect(await get(app)).toEqual({
      settings: { density: "compact", [`layout.${project.id}`]: "list" },
    });
  });

  it("persists approved column widths per person and project, validates bounds and clears them", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, ["work_item:read"]);
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const key = `columnWidths.${project.id}`;
    expect(
      (await patch(app, { [key]: { title: 320, priority: 96 } })).status,
    ).toBe(200);
    expect(await get(app)).toEqual({
      settings: { [key]: { title: 320, priority: 96 } },
    });
    const row = (await rowsFor(owner.user.id)).find(
      (entry) => entry.key === "columnWidths",
    );
    expect(row).toMatchObject({
      scope: "project",
      scopeId: project.id,
      value: { title: 320, priority: 96 },
    });
    const auditCount = await preferenceAuditCount(owner.user.id);
    expect(
      (await patch(app, { [key]: { priority: 96, title: 320 } })).status,
    ).toBe(200);
    const unchanged = (await rowsFor(owner.user.id)).find(
      (entry) => entry.key === "columnWidths",
    );
    expect(unchanged?.updatedAt).toEqual(row?.updatedAt);
    expect(await preferenceAuditCount(owner.user.id)).toBe(auditCount);
    for (const bad of [
      { title: 63 },
      { title: 801 },
      { title: 200.5 },
      { unknown: 120 },
    ]) {
      expect((await patch(app, { [key]: bad })).status).toBe(422);
    }
    const outsider = await createWorkspaceMember();
    mockAuthenticatedSession(outsider.user);
    expect(await get(app)).toEqual({ settings: {} });
    expect((await patch(app, { [key]: { title: 240 } })).status).toBe(404);
    mockAuthenticatedSession(owner.user);
    expect((await patch(app, { [key]: null })).status).toBe(200);
    expect(await get(app)).toEqual({ settings: {} });
  });

  it("stores listGroups and columns beside layout as separate project rows and rejects bad values (VW-15, VW-19)", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, ["work_item:read"]);
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const saved = await patch(app, {
      [`layout.${project.id}`]: "table",
      [`listGroups.${project.id}`]: ["state-a", "state-b"],
      [`columns.${project.id}`]: ["key", "title", "dueDate"],
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      settings: {
        [`layout.${project.id}`]: "table",
        [`listGroups.${project.id}`]: ["state-a", "state-b"],
        [`columns.${project.id}`]: ["key", "title", "dueDate"],
      },
    });
    const rows = (await rowsFor(owner.user.id)).filter(
      (row) => row.scopeId === project.id,
    );
    expect(rows.map((row) => row.key).sort()).toEqual([
      "columns",
      "layout",
      "listGroups",
    ]);

    for (const bad of [
      { [`columns.${project.id}`]: [] },
      { [`columns.${project.id}`]: ["title", "title"] },
      { [`columns.${project.id}`]: ["cf.severity"] },
      { [`listGroups.${project.id}`]: ["a", "a"] },
      { [`listGroups.${project.id}`]: "a" },
    ]) {
      expect((await patch(app, bad)).status).toBe(422);
    }

    // Clearing one key leaves the others.
    await patch(app, { [`listGroups.${project.id}`]: null });
    expect(await get(app)).toEqual({
      settings: {
        [`layout.${project.id}`]: "table",
        [`columns.${project.id}`]: ["key", "title", "dueDate"],
      },
    });
  });

  it("persists only live custom-field columns for a reached project", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, ["work_item:read"]);
    const rows = await workItemWorld(owner.workspace.id, project.id);
    const field = await makeCustomField(owner.workspace.id, rows.type.id, {
      key: "severity",
      format: "text",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const columnsKey = `columns.${project.id}`;
    const widthsKey = `columnWidths.${project.id}`;

    const saved = await patch(app, {
      [columnsKey]: ["key", "cf.severity"],
      [widthsKey]: { "cf.severity": 220 },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({
      settings: {
        [columnsKey]: ["key", "cf.severity"],
        [widthsKey]: { "cf.severity": 220 },
      },
    });

    const unknown = await patch(app, {
      [columnsKey]: ["key", "cf.unknown_field"],
    });
    expect(unknown.status).toBe(422);

    await db
      .update(customFieldTable)
      .set({ deletedAt: new Date() })
      .where(eq(customFieldTable.id, field.id));
    expect(await get(app)).toEqual({
      settings: {
        [columnsKey]: ["key"],
        [widthsKey]: {},
      },
    });
  });

  it.each([
    ["unknown key", { accent: "red" }],
    ["theme (no specified value domain)", { theme: "dark" }],
    ["sidebar (no specified value domain)", { sidebar: "open" }],
    ["empty layout project id", { "layout.": "board" }],
    ["value outside the enum", { density: "tight" }],
    ["non-string value", { density: { a: 1 } }],
    ["layout outside the enum", { "layout.p1": "calendar" }],
    ["empty object", {}],
  ])("rejects %s with 422 and writes nothing", async (_name, body) => {
    const member = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await patch(app, body);
    expect(response.status, await response.clone().text()).toBe(422);
    expect(await rowsFor(member.user.id)).toHaveLength(0);
  });

  it("ST-14: validates every key before writing any", async () => {
    const member = await createWorkspaceMember();
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    expect(
      (await patch(app, { density: "compact", theme: "dark" })).status,
    ).toBe(422);
    expect(await rowsFor(member.user.id)).toHaveLength(0);
  });

  it("refuses PATCH from an API key with 403 session_required but lets it read", async () => {
    const member = await createWorkspaceMember({ role: "owner" });
    const rawKey = `taskdesk_test_${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      referenceId: member.user.id,
      userId: member.user.id,
      key: hashApiKey(rawKey),
      name: "settings scope test",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: JSON.stringify({ project: ["read", "update"] }),
      createdAt: now,
      updatedAt: now,
    });
    const { app } = createApp();

    const keyed = await app.request("/api/me/settings", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ density: "compact" }),
    });
    expect(keyed.status).toBe(403);
    expect(await keyed.text()).toContain("session_required");
    expect(await rowsFor(member.user.id)).toHaveLength(0);

    const keyedRead = await app.request("/api/me/settings", {
      headers: { authorization: `Bearer ${rawKey}` },
    });
    expect(keyedRead.status).toBe(200);

    mockAuthenticatedSession(member.user);
    expect((await patch(app, { density: "compact" })).status).toBe(200);
  });

  it("limits the body to 4 KiB, keys per request to 20 and stored rows per person to 500", async () => {
    const member = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectRole(member.user.id, project.id, ["work_item:read"]);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    expect((await patch(app, { density: "x".repeat(5000) })).status).toBe(413);
    const manyKeys = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [`layout.p${index}`, "board"]),
    );
    expect((await patch(app, manyKeys)).status).toBe(422);
    expect(await rowsFor(member.user.id)).toHaveLength(0);

    const personId = await personIdOf(member.user.id);
    await db.insert(schema.userPreferenceTable).values(
      Array.from({ length: 500 }, (_, index) => ({
        personId,
        scope: "project",
        scopeId: `legacy-project-${index}`,
        key: "layout",
        value: "board",
      })),
    );
    const over = await patch(app, { [`layout.${project.id}`]: "list" });
    expect(over.status).toBe(422);
    expect(await over.text()).toContain("settings_limit");

    // Replacing an existing row at the cap is still allowed.
    await db
      .update(schema.userPreferenceTable)
      .set({ scopeId: project.id })
      .where(eq(schema.userPreferenceTable.scopeId, "legacy-project-0"));
    expect(
      (await patch(app, { [`layout.${project.id}`]: "list" })).status,
    ).toBe(200);
  });

  it("returns the API's plain-text error shape for an oversized body", async () => {
    const member = await createWorkspaceMember();
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await patch(app, { density: "x".repeat(5000) });
    expect(response.status).toBe(413);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe("Payload too large");
  });

  it("rejects an over-length project id with 422", async () => {
    const member = await createWorkspaceMember();
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await patch(app, {
      [`layout.${"p".repeat(129)}`]: "list",
    });
    expect(response.status).toBe(422);
    expect(await rowsFor(member.user.id)).toHaveLength(0);
  });

  it("refuses PATCH from an impersonation session and from a scope-less key (an MCP key is an API key in this runtime)", async () => {
    const member = await createWorkspaceMember({ role: "owner" });
    const { app } = createApp();

    mockAuthenticatedSession(member.user, { impersonatedBy: "admin-user" });
    const impersonated = await patch(app, { density: "compact" });
    expect(impersonated.status).toBe(403);
    // GM-9: the default-deny impersonation guard answers first and names impersonation.
    expect(await impersonated.text()).toContain("impersonation");
    expect(await rowsFor(member.user.id)).toHaveLength(0);

    const rawKey = `taskdesk_mcp_${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      referenceId: member.user.id,
      userId: member.user.id,
      key: hashApiKey(rawKey),
      name: "mcp-style key",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: null,
      createdAt: now,
      updatedAt: now,
    });
    const keyed = await app.request("/api/me/settings", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ density: "compact" }),
    });
    expect(keyed.status).toBe(403);
    expect(await keyed.text()).toContain("session_required");
    expect(await rowsFor(member.user.id)).toHaveLength(0);
  });

  it("clears a layout with null, and lets the caller clear a stale row for a project they can no longer reach", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const lost = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, ["work_item:read"]);
    await grantProjectRole(owner.user.id, lost.project.id, ["work_item:read"]);
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    await patch(app, {
      [`layout.${project.id}`]: "list",
      [`layout.${lost.project.id}`]: "board",
    });
    // Reachable clear.
    expect(
      await (await patch(app, { [`layout.${project.id}`]: null })).json(),
    ).toEqual({
      settings: { [`layout.${lost.project.id}`]: "board" },
    });
    expect(await rowsFor(owner.user.id)).toHaveLength(1);

    // The project is soft-deleted: the row is stale and unreachable, but still clearable.
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, lost.project.id));
    expect(
      (await patch(app, { [`layout.${lost.project.id}`]: "list" })).status,
    ).toBe(404);
    const cleared = await patch(app, { [`layout.${lost.project.id}`]: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ settings: {} });
    expect(await rowsFor(owner.user.id)).toHaveLength(0);

    // Same answer for a project that never existed: nothing is revealed.
    const unknown = await patch(app, { "layout.never-existed": null });
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ settings: {} });
  });

  it("serialises one person's writes under a per-person advisory lock so the 500-row cap is exact", async () => {
    const member = await createWorkspaceMember({ role: "owner" });
    const first = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const second = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectRole(member.user.id, first.project.id, [
      "work_item:read",
    ]);
    await grantProjectRole(member.user.id, second.project.id, [
      "work_item:read",
    ]);
    const personId = await personIdOf(member.user.id);
    await db.insert(schema.userPreferenceTable).values(
      Array.from({ length: 499 }, (_, index) => ({
        personId,
        scope: "project",
        scopeId: `legacy-project-${index}`,
        key: "layout",
        value: "board",
      })),
    );
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const NAMESPACE = 699_001;
    const connectionString = process.env.TASKDESK_DATABASE_URL;
    const blocker = new Client({ connectionString });
    const observer = new Client({ connectionString });
    await Promise.all([blocker.connect(), observer.connect()]);
    let held = false;
    let responses: Promise<Response[]> | undefined;
    try {
      await blocker.query("SELECT pg_advisory_lock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = true;
      responses = Promise.all([
        patch(app, { [`layout.${first.project.id}`]: "list" }),
        patch(app, { [`layout.${second.project.id}`]: "board" }),
      ]);
      // Both writers must be queued on the person's lock before it is released.
      const deadline = Date.now() + 15_000;
      for (;;) {
        const waiting = await observer.query<{ waiting: string }>(
          "SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [NAMESPACE],
        );
        if (Number(waiting.rows[0]?.waiting) >= 2) break;
        if (Date.now() > deadline) {
          throw new Error("both writers never queued on the person lock");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = false;
      const statuses = (await responses).map((r) => r.status).sort();
      // Exactly one fits under the cap; without the lock both would pass.
      expect(statuses).toEqual([200, 422]);
      expect(await rowsFor(member.user.id)).toHaveLength(500);
    } finally {
      if (held) {
        await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          NAMESPACE,
          personId,
        ]);
      }
      await responses?.catch(() => undefined);
      await Promise.all([blocker.end(), observer.end()]);
    }
  });

  it.each([
    ["NUL", "p\u0000x"],
    ["trailing NUL", "abc\u0000"],
    ["control character", "p\u0007x"],
    ["newline", "p\nx"],
    ["space", "p x"],
    ["slash", "a/b"],
    ["non-ASCII", "pr\u00f6ject"],
  ])(
    "rejects a project id with %s with 422 on both set and clear",
    async (_name, id) => {
      const member = await createWorkspaceMember({ role: "owner" });
      mockAuthenticatedSession(member.user);
      const { app } = createApp();
      const set = await patch(app, { [`layout.${id}`]: "list" });
      expect(set.status, await set.clone().text()).toBe(422);
      const clear = await patch(app, { [`layout.${id}`]: null });
      expect(clear.status, await clear.clone().text()).toBe(422);
      expect(await rowsFor(member.user.id)).toHaveLength(0);
    },
  );
});

function projectListPath(workspaceId: string) {
  return `/api/me/settings/workspaces/${encodeURIComponent(workspaceId)}/project-list`;
}

function getProjectList(app: App, workspaceId: string, headers?: HeadersInit) {
  return app.request(projectListPath(workspaceId), { headers });
}

function patchProjectList(
  app: App,
  workspaceId: string,
  body: unknown,
  headers?: Record<string, string>,
) {
  return app.request(projectListPath(workspaceId), {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function projectListValue(
  overrides: Partial<ProjectListPreferenceValue> = {},
): ProjectListPreferenceValue {
  return {
    sort: overrides.sort ?? "custom",
    kind: overrides.kind ?? "all",
    pinnedIds: overrides.pinnedIds ?? [],
    order: overrides.order ?? [],
  };
}

async function readProjectList(app: App, workspaceId: string) {
  const response = await getProjectList(app, workspaceId);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as {
    value: ProjectListPreferenceValue | null;
    revision: string;
  };
}

async function projectListRowFor(userId: string, workspaceId: string) {
  return (await rowsFor(userId)).find(
    (row) =>
      row.scope === "workspace" &&
      row.scopeId === workspaceId &&
      row.key === "projectList",
  );
}

async function projectListAuditRows(userId: string) {
  return db
    .select({
      workspaceId: schema.auditLogTable.workspaceId,
      after: schema.auditLogTable.after,
    })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.action, "user_preference.updated"),
        eq(schema.auditLogTable.entityId, await personIdOf(userId)),
      ),
    );
}

async function addLiveWorkspaceMember(workspaceId: string, role: string) {
  const member = await createWorkspaceMember({ role: "member" });
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: member.user.id,
    role,
    joinedAt: new Date(),
  });
  return member;
}

async function addLiveWorkspaceMemberWithoutOtherWorkspaceGrants(
  workspaceId: string,
  role: string,
) {
  const member = await addLiveWorkspaceMember(workspaceId, role);
  await db
    .delete(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, member.workspace.id),
        eq(schema.workspaceUserTable.userId, member.user.id),
      ),
    );
  return member;
}

async function deleteProjectMembership(userId: string, projectId: string) {
  await db
    .delete(schema.membershipTable)
    .where(
      and(
        eq(schema.membershipTable.personId, await personIdOf(userId)),
        eq(schema.membershipTable.scope, "project"),
        eq(schema.membershipTable.scopeId, projectId),
      ),
    );
}

async function addCanonicalWorkspaceMembership(
  userId: string,
  workspaceId: string,
  roleKey = "member",
) {
  const [role] = await db
    .select({ id: schema.roleTable.id })
    .from(schema.roleTable)
    .where(
      and(
        eq(schema.roleTable.scope, "workspace"),
        eq(schema.roleTable.workspaceId, workspaceId),
        eq(schema.roleTable.key, roleKey),
      ),
    )
    .limit(1);
  if (!role) throw new Error("workspace role fixture missing");
  return db
    .insert(schema.membershipTable)
    .values({
      personId: await personIdOf(userId),
      scope: "workspace",
      scopeId: workspaceId,
      roleId: role.id,
      seesAll: false,
    })
    .returning({ id: schema.membershipTable.id });
}

async function insertApiKey(
  userId: string,
  input: { permissions: string | null; isMcp?: boolean },
) {
  const rawKey = `taskdesk_scoped_${randomUUID()}`;
  const now = new Date();
  const [keyRow] = await db
    .insert(schema.apikeyTable)
    .values({
      referenceId: userId,
      userId,
      key: hashApiKey(rawKey),
      name: input.isMcp ? "mcp key" : "personal key",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: input.permissions,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: schema.apikeyTable.id });
  if (!keyRow) throw new Error("api key fixture missing");
  if (input.isMcp) {
    await db.insert(apiKeyExtensionTable).values({
      apikeyId: keyRow.id,
      personId: await personIdOf(userId),
      isMcp: true,
    });
  }
  return rawKey;
}

describe("workspace-scoped project list preferences", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("returns 401 to anonymous callers on GET and both PATCH shapes", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAnonymousSession();
    const { app } = createApp();

    expect((await getProjectList(app, owner.workspace.id)).status).toBe(401);
    expect(
      (
        await patchProjectList(app, owner.workspace.id, {
          value: projectListValue(),
        })
      ).status,
    ).toBe(401);
    expect(
      (await patchProjectList(app, owner.workspace.id, { value: null })).status,
    ).toBe(401);
  });

  it("refuses API keys and impersonation while marking successful responses private and uncached", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const value = projectListValue({ pinnedIds: [project.id] });
    const { app } = createApp();

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.mcp", enabled: true })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: true },
      });
    const scopedKey = await insertApiKey(owner.user.id, {
      permissions: JSON.stringify({ project: ["read"] }),
    });
    const scopelessKey = await insertApiKey(owner.user.id, {
      permissions: null,
    });
    const mcpKey = await insertApiKey(owner.user.id, {
      permissions: null,
      isMcp: true,
    });
    for (const rawKey of [scopedKey, scopelessKey, mcpKey]) {
      const headers = { authorization: `Bearer ${rawKey}` };
      for (const response of [
        await getProjectList(app, owner.workspace.id, headers),
        await patchProjectList(app, owner.workspace.id, { value }, headers),
        await patchProjectList(
          app,
          owner.workspace.id,
          { value: null },
          headers,
        ),
      ]) {
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.text()).toContain("session_required");
      }
    }

    const impersonator = await createWorkspaceMember({ role: "member" });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, impersonator.user.id));
    mockAuthenticatedSession(owner.user, {
      impersonatedBy: impersonator.user.id,
    });
    for (const response of [
      await getProjectList(app, owner.workspace.id),
      await patchProjectList(app, owner.workspace.id, { value }),
      await patchProjectList(app, owner.workspace.id, { value: null }),
    ]) {
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toContain("impersonation");
    }

    mockAuthenticatedSession(owner.user);
    const emptyGet = await getProjectList(app, owner.workspace.id);
    expect(emptyGet.status).toBe(200);
    expect(emptyGet.headers.get("cache-control")).toBe("private, no-store");

    const write = await patchProjectList(app, owner.workspace.id, {
      value: projectListValue({ pinnedIds: [project.id] }),
    });
    expect(write.status, await write.clone().text()).toBe(200);
    expect(write.headers.get("cache-control")).toBe("private, no-store");

    const clear = await patchProjectList(app, owner.workspace.id, {
      value: null,
    });
    expect(clear.status, await clear.clone().text()).toBe(200);
    expect(clear.headers.get("cache-control")).toBe("private, no-store");
    expect(
      await projectListRowFor(owner.user.id, owner.workspace.id),
    ).toBeUndefined();
  });

  it("marks a portal-host denial for the personal settings path", async () => {
    const { app } = createApp();

    const response = await app.request(projectListPath(randomUUID()), {
      headers: { host: "portal.localhost:5174" },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers 404 at workspace and staff boundaries without creating a row", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const { app } = createApp();
    const value = projectListValue();

    const expectDenied = async (
      user: Parameters<typeof mockAuthenticatedSession>[0],
      workspaceId: string,
    ) => {
      mockAuthenticatedSession(user);
      const deniedGet = await getProjectList(app, workspaceId);
      expect(deniedGet.status).toBe(404);
      expect(deniedGet.headers.get("cache-control")).toBe("private, no-store");
      const deniedWrite = await patchProjectList(app, workspaceId, { value });
      expect(deniedWrite.status).toBe(404);
      expect(deniedWrite.headers.get("cache-control")).toBe(
        "private, no-store",
      );
    };

    const foreignMember = await createWorkspaceMember({ role: "member" });
    await expectDenied(foreignMember.user, owner.workspace.id);
    await expectDenied(foreignMember.user, `workspace-${randomUUID()}`);

    const projectOnly = await createWorkspaceMember({ role: "member" });
    await grantProjectRole(projectOnly.user.id, project.id, ["project:read"]);
    await expectDenied(projectOnly.user, owner.workspace.id);

    const instanceAdminMember = await addLiveWorkspaceMember(
      owner.workspace.id,
      "member",
    );
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, instanceAdminMember.user.id));
    mockAuthenticatedSession({ ...instanceAdminMember.user, role: "admin" });
    expect((await getProjectList(app, owner.workspace.id)).status).toBe(200);

    const instanceAdmin = await createWorkspaceMember({ role: "member" });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, instanceAdmin.user.id));
    await expectDenied(
      { ...instanceAdmin.user, role: "admin" },
      owner.workspace.id,
    );

    const customer = await createCustomerPrincipal();
    await expectDenied(customer.user, owner.workspace.id);

    await db
      .update(schema.workspaceTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.workspaceTable.id, owner.workspace.id));
    await expectDenied(owner.user, owner.workspace.id);
  });

  it("serves the empty value to every live staff role and keeps two people in one workspace isolated", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { app } = createApp();
    const actors = new Map<
      string,
      Awaited<ReturnType<typeof createWorkspaceMember>>
    >();

    for (const role of [
      "owner",
      "admin",
      "manager",
      "lead",
      "member",
      "viewer",
    ] as const) {
      const actor =
        role === "owner"
          ? owner
          : await addLiveWorkspaceMember(owner.workspace.id, role);
      actors.set(role, actor);
      mockAuthenticatedSession(actor.user);
      const response = await getProjectList(app, owner.workspace.id);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({
        value: null,
        revision: PROJECT_LIST_NULL_REVISION,
      });
      const write = await patchProjectList(app, owner.workspace.id, {
        value: projectListValue({ sort: "name_asc" }),
      });
      expect(write.status, await write.clone().text()).toBe(200);
    }

    const member = actors.get("member");
    if (!member) throw new Error("member fixture missing");
    const { project: first } = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Isolation first",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Isolation second",
    });
    await grantProjectRole(member.user.id, first.id, ["project:read"]);
    await grantProjectRole(member.user.id, second.id, ["project:read"]);

    const ownerValue = projectListValue({
      sort: "custom",
      order: [second.id, first.id],
    });
    const memberValue = projectListValue({
      sort: "name_asc",
      pinnedIds: [first.id],
    });

    mockAuthenticatedSession(owner.user);
    expect(
      (await patchProjectList(app, owner.workspace.id, { value: ownerValue }))
        .status,
    ).toBe(200);
    mockAuthenticatedSession(member.user);
    expect(
      (await patchProjectList(app, owner.workspace.id, { value: memberValue }))
        .status,
    ).toBe(200);

    mockAuthenticatedSession(owner.user);
    expect((await readProjectList(app, owner.workspace.id)).value).toEqual(
      ownerValue,
    );
    mockAuthenticatedSession(member.user);
    expect((await readProjectList(app, owner.workspace.id)).value).toEqual(
      memberValue,
    );
    expect(
      (await projectListRowFor(owner.user.id, owner.workspace.id))?.value,
    ).toEqual(ownerValue);
    expect(
      (await projectListRowFor(member.user.id, owner.workspace.id))?.value,
    ).toEqual(memberValue);
  });

  it("keeps one person's workspace rows independent and applies see-all reach per workspace", async () => {
    const manager = await createWorkspaceMember({ role: "manager" });
    const otherOwner = await createWorkspaceMember({ role: "owner" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: otherOwner.workspace.id,
      userId: manager.user.id,
      role: "lead",
      joinedAt: new Date(),
    });
    const { project: managerProject } = await createProjectFixture({
      workspaceId: manager.workspace.id,
      name: "Manager see-all project",
    });
    const { project: restrictedProject } = await createProjectFixture({
      workspaceId: otherOwner.workspace.id,
      name: "Lead restricted project",
    });
    mockAuthenticatedSession(manager.user);
    const { app } = createApp();

    const managerValue = projectListValue({ order: [managerProject.id] });
    const managerWrite = await patchProjectList(app, manager.workspace.id, {
      value: managerValue,
    });
    expect(managerWrite.status, await managerWrite.clone().text()).toBe(200);

    const restrictedValue = projectListValue({
      sort: "name_asc",
      pinnedIds: [restrictedProject.id],
    });
    expect(
      (
        await patchProjectList(app, otherOwner.workspace.id, {
          value: restrictedValue,
        })
      ).status,
    ).toBe(404);
    expect(
      await projectListRowFor(manager.user.id, otherOwner.workspace.id),
    ).toBeUndefined();

    await grantProjectRole(manager.user.id, restrictedProject.id, [
      "project:read",
    ]);
    const restrictedWrite = await patchProjectList(
      app,
      otherOwner.workspace.id,
      { value: restrictedValue },
    );
    expect(restrictedWrite.status, await restrictedWrite.clone().text()).toBe(
      200,
    );

    expect((await readProjectList(app, manager.workspace.id)).value).toEqual(
      managerValue,
    );
    expect((await readProjectList(app, otherOwner.workspace.id)).value).toEqual(
      restrictedValue,
    );
    const rows = (await rowsFor(manager.user.id)).filter(
      (row) => row.scope === "workspace" && row.key === "projectList",
    );
    expect(rows).toHaveLength(2);
    expect(
      (await projectListRowFor(manager.user.id, manager.workspace.id))?.value,
    ).toEqual(managerValue);
    expect(
      (await projectListRowFor(manager.user.id, otherOwner.workspace.id))
        ?.value,
    ).toEqual(restrictedValue);
  });

  it.each(["lead", "member"] as const)(
    "applies canonical workspace role precedence to a restricted %s membership",
    async (role) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const actor = await addLiveWorkspaceMember(owner.workspace.id, role);
      mockAuthenticatedSession(actor.user);
      const { app } = createApp();
      expect((await getProjectList(app, owner.workspace.id)).status).toBe(200);

      const shadowed = await db
        .update(schema.roleTable)
        .set({ isSystem: false })
        .where(
          and(
            eq(schema.roleTable.workspaceId, owner.workspace.id),
            eq(schema.roleTable.scope, "workspace"),
            eq(schema.roleTable.key, role),
          ),
        )
        .returning({ id: schema.roleTable.id });
      expect(shadowed).toHaveLength(1);
      expect((await getProjectList(app, owner.workspace.id)).status).toBe(404);
      expect(
        (
          await patchProjectList(app, owner.workspace.id, {
            value: projectListValue(),
          })
        ).status,
      ).toBe(404);

      await db
        .update(schema.roleTable)
        .set({ isSystem: true })
        .where(
          and(
            eq(schema.roleTable.workspaceId, owner.workspace.id),
            eq(schema.roleTable.scope, "workspace"),
            eq(schema.roleTable.key, role),
          ),
        );
      expect((await getProjectList(app, owner.workspace.id)).status).toBe(200);
    },
  );

  it("admits direct, inherited, owner-team and see-all project reach", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { app } = createApp();

    const direct = await addLiveWorkspaceMember(workspaceId, "member");
    const inherited = await addLiveWorkspaceMember(workspaceId, "member");
    const teamReach = await addLiveWorkspaceMember(workspaceId, "member");
    const admin = await addLiveWorkspaceMember(workspaceId, "admin");
    const manager = await addLiveWorkspaceMember(workspaceId, "manager");

    const { project: directProject } = await createProjectFixture({
      workspaceId,
      name: "Direct reach project",
    });
    const { project: parent } = await createProjectFixture({
      workspaceId,
      name: "Parent reach project",
    });
    const { project: child } = await createProjectFixture({
      workspaceId,
      name: "Child reach project",
    });
    await db
      .update(schema.projectTable)
      .set({ parentId: parent.id })
      .where(eq(schema.projectTable.id, child.id));
    const { project: teamProject } = await createProjectFixture({
      workspaceId,
      name: "Owner team project",
    });
    const { project: seeAllProject } = await createProjectFixture({
      workspaceId,
      name: "Workspace see-all project",
    });

    await grantProjectRole(direct.user.id, directProject.id, ["project:read"]);
    await grantProjectRole(inherited.user.id, parent.id, ["project:read"]);

    const teamId = `team-${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.teamTable).values({
      id: teamId,
      name: "Owning team",
      workspaceId,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.teamMemberTable).values({
      id: `team-member-${randomUUID()}`,
      teamId,
      userId: teamReach.user.id,
      createdAt: now,
    });
    await db
      .update(schema.projectTable)
      .set({ ownerTeamId: teamId })
      .where(eq(schema.projectTable.id, teamProject.id));

    for (const [actor, project] of [
      [direct, directProject],
      [inherited, child],
      [teamReach, teamProject],
      [owner, seeAllProject],
      [admin, seeAllProject],
      [manager, seeAllProject],
    ] as const) {
      mockAuthenticatedSession(actor.user);
      const response = await patchProjectList(app, workspaceId, {
        value: projectListValue({ order: [project.id] }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await response.json()).value.order).toEqual([project.id]);
    }
  });

  it.each(["lead", "member"] as const)(
    "does not treat the restricted %s workspace role as project reach until a direct grant exists",
    async (role) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const actor = await addLiveWorkspaceMember(owner.workspace.id, role);
      const { project } = await createProjectFixture({
        workspaceId: owner.workspace.id,
      });
      const value = projectListValue({ order: [project.id] });
      mockAuthenticatedSession(actor.user);
      const { app } = createApp();

      const denied = await patchProjectList(app, owner.workspace.id, { value });
      expect(denied.status).toBe(404);
      expect(
        await projectListRowFor(actor.user.id, owner.workspace.id),
      ).toBeUndefined();

      await grantProjectRole(actor.user.id, project.id, ["project:read"]);
      const admitted = await patchProjectList(app, owner.workspace.id, {
        value,
      });
      expect(admitted.status, await admitted.clone().text()).toBe(200);
    },
  );

  it("round-trips an exact value and revision, stays out of aggregate settings, and never writes project positions", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { project: first } = await createProjectFixture({
      workspaceId,
      name: "Roundtrip first",
    });
    const { project: second } = await createProjectFixture({
      workspaceId,
      name: "Roundtrip second",
    });
    const { project: third } = await createProjectFixture({
      workspaceId,
      name: "Roundtrip third",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const positions = async () => {
      const rows = await db
        .select({
          id: schema.projectTable.id,
          position: schema.projectTable.position,
        })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.workspaceId, workspaceId));
      return Object.fromEntries(rows.map((row) => [row.id, row.position]));
    };
    const beforePreferencePositions = await positions();

    const value = projectListValue({
      sort: "custom",
      kind: "project",
      pinnedIds: [first.id],
      order: [second.id, third.id],
    });
    const revision = canonicalProjectListPreferenceRevision(value);
    const write = await patchProjectList(app, workspaceId, { value });
    expect(write.status, await write.clone().text()).toBe(200);
    expect(await write.json()).toEqual({ value, revision });
    expect(await readProjectList(app, workspaceId)).toEqual({
      value,
      revision,
    });
    expect(
      (await projectListRowFor(owner.user.id, workspaceId))?.value,
    ).toEqual(value);
    expect(await get(app)).toEqual({ settings: {} });
    expect(await positions()).toEqual(beforePreferencePositions);

    const reorder = await app.request(
      `/api/project/reorder?workspaceId=${workspaceId}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projects: [
            { id: third.id, position: 0 },
            { id: second.id, position: 1 },
            { id: first.id, position: 2 },
          ],
        }),
      },
    );
    expect(reorder.status, await reorder.clone().text()).toBe(200);
    expect(await positions()).toMatchObject({
      [third.id]: 0,
      [second.id]: 1,
      [first.id]: 2,
    });
    expect((await readProjectList(app, workspaceId)).value).toEqual(value);
  });

  it("reads a malformed stored value as the empty state without deleting the inert row", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const malformed = { unexpected: true, pinnedIds: "not-an-array" };
    await db.insert(schema.userPreferenceTable).values({
      personId: await personIdOf(owner.user.id),
      scope: "workspace",
      scopeId: owner.workspace.id,
      key: "projectList",
      value: malformed,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    expect(await readProjectList(app, owner.workspace.id)).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(
      (await projectListRowFor(owner.user.id, owner.workspace.id))?.value,
    ).toEqual(malformed);
  });

  it("applies ifRevision to null clears", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const value = projectListValue({ pinnedIds: [project.id] });
    const revision = canonicalProjectListPreferenceRevision(value);
    const write = await patchProjectList(app, owner.workspace.id, { value });
    expect(write.status, await write.clone().text()).toBe(200);

    const stale = await patchProjectList(app, owner.workspace.id, {
      value: null,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (await projectListRowFor(owner.user.id, owner.workspace.id))?.value,
    ).toEqual(value);
    expect(await preferenceAuditCount(owner.user.id)).toBe(1);

    const cleared = await patchProjectList(app, owner.workspace.id, {
      value: null,
      ifRevision: revision,
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(await cleared.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(
      await projectListRowFor(owner.user.id, owner.workspace.id),
    ).toBeUndefined();
    expect(await preferenceAuditCount(owner.user.id)).toBe(2);

    const repeated = await patchProjectList(app, owner.workspace.id, {
      value: null,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(repeated.status).toBe(200);
    expect(await preferenceAuditCount(owner.user.id)).toBe(2);
  });

  it("projects away archived, deleted and unreachable ids without deleting them from storage, then restores them", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: pinned } = await createProjectFixture({
      workspaceId,
      name: "Projection pinned",
    });
    const { project: orderedFirst } = await createProjectFixture({
      workspaceId,
      name: "Projection ordered first",
    });
    const { project: orderedSecond } = await createProjectFixture({
      workspaceId,
      name: "Projection ordered second",
    });
    for (const project of [pinned, orderedFirst, orderedSecond]) {
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
    }
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const storedValue = projectListValue({
      pinnedIds: [pinned.id],
      order: [orderedFirst.id, orderedSecond.id],
    });
    const storedRevision = canonicalProjectListPreferenceRevision(storedValue);
    const write = await patchProjectList(app, workspaceId, {
      value: storedValue,
    });
    expect(write.status, await write.clone().text()).toBe(200);

    const expectStoredRowUnchanged = async () => {
      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
    };
    const expectProjection = async (value: ProjectListPreferenceValue) => {
      expect(await readProjectList(app, workspaceId)).toEqual({
        value,
        revision: canonicalProjectListPreferenceRevision(value),
      });
      await expectStoredRowUnchanged();
    };

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, pinned.id));
    await expectProjection(
      projectListValue({
        order: [orderedFirst.id, orderedSecond.id],
      }),
    );

    await db
      .update(schema.projectTable)
      .set({ archivedAt: null })
      .where(eq(schema.projectTable.id, pinned.id));
    expect(await readProjectList(app, workspaceId)).toEqual({
      value: storedValue,
      revision: storedRevision,
    });

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, orderedFirst.id));
    await expectProjection(
      projectListValue({
        pinnedIds: [pinned.id],
        order: [orderedSecond.id],
      }),
    );

    await db
      .update(schema.projectTable)
      .set({ deletedAt: null })
      .where(eq(schema.projectTable.id, orderedFirst.id));
    expect(await readProjectList(app, workspaceId)).toEqual({
      value: storedValue,
      revision: storedRevision,
    });

    await deleteProjectMembership(member.user.id, orderedSecond.id);
    await expectProjection(
      projectListValue({
        pinnedIds: [pinned.id],
        order: [orderedFirst.id],
      }),
    );
    expect(await get(app)).toEqual({ settings: {} });

    await grantProjectRole(member.user.id, orderedSecond.id, ["project:read"]);
    expect(await readProjectList(app, workspaceId)).toEqual({
      value: storedValue,
      revision: storedRevision,
    });
  });

  it("rejects any unreachable referenced id as a generic 404 without mutation or identifier leakage", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: validPinned } = await createProjectFixture({
      workspaceId,
      name: "Strict valid pinned",
    });
    const { project: validOrdered } = await createProjectFixture({
      workspaceId,
      name: "Strict valid ordered",
    });
    const { project: noReach } = await createProjectFixture({
      workspaceId,
      name: "Strict no reach",
    });
    const { project: archived } = await createProjectFixture({
      workspaceId,
      name: "Strict archived",
    });
    const { project: deleted } = await createProjectFixture({
      workspaceId,
      name: "Strict deleted",
    });
    const foreignOwner = await createWorkspaceMember({ role: "owner" });
    const { project: foreign } = await createProjectFixture({
      workspaceId: foreignOwner.workspace.id,
      name: "Strict foreign",
    });

    for (const project of [validPinned, validOrdered, archived, deleted]) {
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
    }
    await grantProjectRole(member.user.id, foreign.id, ["project:read"]);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archived.id));
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, deleted.id));

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const baseValue = projectListValue({
      pinnedIds: [validPinned.id],
      order: [validOrdered.id],
    });
    const initial = await patchProjectList(app, workspaceId, {
      value: baseValue,
    });
    expect(initial.status, await initial.clone().text()).toBe(200);
    const before = await projectListRowFor(member.user.id, workspaceId);
    expect(before).toBeDefined();

    const missingId = `missing-${randomUUID()}`;
    const cases = [
      {
        id: missingId,
        place: "pinnedIds",
        labels: [missingId],
      },
      {
        id: foreign.id,
        place: "order",
        labels: [foreign.id, foreign.name],
      },
      {
        id: noReach.id,
        place: "pinnedIds",
        labels: [noReach.id, noReach.name],
      },
      {
        id: archived.id,
        place: "order",
        labels: [archived.id, archived.name, "archived"],
      },
      {
        id: deleted.id,
        place: "pinnedIds",
        labels: [deleted.id, deleted.name, "deleted"],
      },
    ] as const;

    for (const testCase of cases) {
      const value = projectListValue({
        pinnedIds:
          testCase.place === "pinnedIds"
            ? [...baseValue.pinnedIds, testCase.id]
            : baseValue.pinnedIds,
        order:
          testCase.place === "order"
            ? [...baseValue.order, testCase.id]
            : baseValue.order,
      });
      const response = await patchProjectList(app, workspaceId, { value });
      expect(response.status).toBe(404);
      const text = await response.text();
      for (const forbidden of [
        validPinned.id,
        validPinned.name,
        validOrdered.id,
        validOrdered.name,
        "workspace",
        "reach",
        "reason",
        ...testCase.labels,
      ]) {
        expect(text).not.toContain(forbidden);
      }
      const after = await projectListRowFor(member.user.id, workspaceId);
      expect(after?.value).toEqual(before?.value);
      expect(after?.updatedAt).toEqual(before?.updatedAt);
    }
    expect(await preferenceAuditCount(member.user.id)).toBe(1);
  });

  it("clears only the caller's row without workspace admission and frees its cap slot", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const other = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: memberProject } = await createProjectFixture({
      workspaceId,
      name: "Clear member project",
    });
    const { project: otherProject } = await createProjectFixture({
      workspaceId,
      name: "Clear other project",
    });
    await grantProjectRole(member.user.id, memberProject.id, ["project:read"]);
    await grantProjectRole(other.user.id, otherProject.id, ["project:read"]);
    const memberValue = projectListValue({ order: [memberProject.id] });
    const otherValue = projectListValue({ order: [otherProject.id] });
    const { app } = createApp();

    mockAuthenticatedSession(member.user);
    const memberWrite = await patchProjectList(app, workspaceId, {
      value: memberValue,
    });
    expect(memberWrite.status, await memberWrite.clone().text()).toBe(200);
    mockAuthenticatedSession(other.user);
    const otherWrite = await patchProjectList(app, workspaceId, {
      value: otherValue,
    });
    expect(otherWrite.status, await otherWrite.clone().text()).toBe(200);

    const personId = await personIdOf(member.user.id);
    await db.insert(schema.userPreferenceTable).values(
      Array.from({ length: 499 }, (_, index) => ({
        personId,
        scope: "project",
        scopeId: `clear-cap-project-${index}`,
        key: "layout",
        value: "board",
      })),
    );
    expect(await rowsFor(member.user.id)).toHaveLength(500);

    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, member.user.id),
        ),
      );
    mockAuthenticatedSession(member.user);
    expect((await getProjectList(app, workspaceId)).status).toBe(404);
    expect(
      (
        await patchProjectList(app, workspaceId, {
          value: projectListValue(),
        })
      ).status,
    ).toBe(404);

    const firstClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(firstClear.status, await firstClear.clone().text()).toBe(200);
    expect(await firstClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(firstClear.headers.get("cache-control")).toBe("private, no-store");
    expect(await rowsFor(member.user.id)).toHaveLength(499);
    expect(await preferenceAuditCount(member.user.id)).toBe(2);

    const secondClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(secondClear.status).toBe(200);
    expect(await secondClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await rowsFor(member.user.id)).toHaveLength(499);
    expect(await preferenceAuditCount(member.user.id)).toBe(2);
    expect(
      (await projectListRowFor(other.user.id, workspaceId))?.value,
    ).toEqual(otherValue);

    await db.insert(schema.workspaceUserTable).values({
      workspaceId,
      userId: member.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const reread = await getProjectList(app, workspaceId);
    expect(reread.status).toBe(200);
    expect(await reread.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect((await patch(app, { density: "compact" })).status).toBe(200);
    expect(await rowsFor(member.user.id)).toHaveLength(500);
  });

  it("uses the empty revision basis for revisioned clears after workspace admission is lost", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const nullMember = await addLiveWorkspaceMember(workspaceId, "member");
    const staleMember = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: firstProject } = await createProjectFixture({
      workspaceId,
      name: "Revisioned clear first project",
    });
    const { project: secondProject } = await createProjectFixture({
      workspaceId,
      name: "Revisioned clear second project",
    });
    await grantProjectRole(nullMember.user.id, firstProject.id, [
      "project:read",
    ]);
    await grantProjectRole(staleMember.user.id, secondProject.id, [
      "project:read",
    ]);
    const nullValue = projectListValue({ order: [firstProject.id] });
    const staleValue = projectListValue({ order: [secondProject.id] });
    const { app } = createApp();

    mockAuthenticatedSession(nullMember.user);
    const nullWrite = await patchProjectList(app, workspaceId, {
      value: nullValue,
    });
    expect(nullWrite.status, await nullWrite.clone().text()).toBe(200);
    mockAuthenticatedSession(staleMember.user);
    const staleWrite = await patchProjectList(app, workspaceId, {
      value: staleValue,
    });
    expect(staleWrite.status, await staleWrite.clone().text()).toBe(200);
    const staleRevision = ((await staleWrite.json()) as { revision: string })
      .revision;

    for (const member of [nullMember, staleMember]) {
      await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, member.user.id),
          ),
        );
    }

    mockAuthenticatedSession(staleMember.user);
    const conflict = await patchProjectList(app, workspaceId, {
      value: null,
      ifRevision: staleRevision,
    });
    expect(conflict.status).toBe(409);
    expect(
      (await projectListRowFor(staleMember.user.id, workspaceId))?.value,
    ).toEqual(staleValue);
    expect(await preferenceAuditCount(staleMember.user.id)).toBe(1);

    mockAuthenticatedSession(nullMember.user);
    const nullRevisionClear = await patchProjectList(app, workspaceId, {
      value: null,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(
      nullRevisionClear.status,
      await nullRevisionClear.clone().text(),
    ).toBe(200);
    expect(await nullRevisionClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(
      await projectListRowFor(nullMember.user.id, workspaceId),
    ).toBeUndefined();
    expect(await preferenceAuditCount(nullMember.user.id)).toBe(2);

    const repeatedClear = await patchProjectList(app, workspaceId, {
      value: null,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(repeatedClear.status).toBe(200);
    expect(await repeatedClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await preferenceAuditCount(nullMember.user.id)).toBe(2);

    const missingWorkspaceId = randomUUID();
    const missingWorkspaceClear = await patchProjectList(
      app,
      missingWorkspaceId,
      { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
    );
    expect(missingWorkspaceClear.status).toBe(200);
    expect(await missingWorkspaceClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    const missingWorkspaceConflict = await patchProjectList(
      app,
      missingWorkspaceId,
      { value: null, ifRevision: staleRevision },
    );
    expect(missingWorkspaceConflict.status).toBe(409);

    mockAuthenticatedSession(staleMember.user);
    const staleMemberClear = await patchProjectList(app, workspaceId, {
      value: null,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(staleMemberClear.status).toBe(200);
    expect(
      await projectListRowFor(staleMember.user.id, workspaceId),
    ).toBeUndefined();
  });

  it("clears without project reach while workspace membership remains", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Clear reach project",
    });
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    const { app } = createApp();

    mockAuthenticatedSession(member.user);
    const write = await patchProjectList(app, workspaceId, {
      value: projectListValue({ order: [project.id] }),
    });
    expect(write.status, await write.clone().text()).toBe(200);

    await deleteProjectMembership(member.user.id, project.id);
    expect(
      (
        await patchProjectList(app, workspaceId, {
          value: projectListValue({ order: [project.id] }),
        })
      ).status,
    ).toBe(404);
    const firstClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(firstClear.status, await firstClear.clone().text()).toBe(200);
    expect(await firstClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await preferenceAuditCount(member.user.id)).toBe(2);
    const secondClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(secondClear.status).toBe(200);
    expect(await preferenceAuditCount(member.user.id)).toBe(2);
    expect(
      await projectListRowFor(member.user.id, workspaceId),
    ).toBeUndefined();
  });

  it("enforces optimistic revisions and writes exactly one minimal audit row per real change", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: first } = await createProjectFixture({
      workspaceId,
      name: "Revision first",
    });
    const { project: second } = await createProjectFixture({
      workspaceId,
      name: "Revision second",
    });
    await grantProjectRole(member.user.id, first.id, ["project:read"]);
    await grantProjectRole(member.user.id, second.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const initialValue = projectListValue({ order: [first.id] });
    const initialRevision =
      canonicalProjectListPreferenceRevision(initialValue);
    const initialWrite = await patchProjectList(app, workspaceId, {
      value: initialValue,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(initialWrite.status, await initialWrite.clone().text()).toBe(200);
    expect(await initialWrite.json()).toEqual({
      value: initialValue,
      revision: initialRevision,
    });

    const updatedValue = projectListValue({
      pinnedIds: [first.id],
      order: [second.id],
    });
    const updatedRevision =
      canonicalProjectListPreferenceRevision(updatedValue);
    const stale = await patchProjectList(app, workspaceId, {
      value: updatedValue,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(initialValue);
    expect(await preferenceAuditCount(member.user.id)).toBe(1);

    const updated = await patchProjectList(app, workspaceId, {
      value: updatedValue,
      ifRevision: initialRevision,
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect(await updated.json()).toEqual({
      value: updatedValue,
      revision: updatedRevision,
    });
    expect(await preferenceAuditCount(member.user.id)).toBe(2);

    const beforeNoop = await projectListRowFor(member.user.id, workspaceId);
    const noop = await patchProjectList(app, workspaceId, {
      value: updatedValue,
    });
    expect(noop.status, await noop.clone().text()).toBe(200);
    expect(await noop.json()).toEqual({
      value: updatedValue,
      revision: updatedRevision,
    });
    const afterNoop = await projectListRowFor(member.user.id, workspaceId);
    expect(afterNoop?.updatedAt).toEqual(beforeNoop?.updatedAt);
    expect(await preferenceAuditCount(member.user.id)).toBe(2);

    await deleteProjectMembership(member.user.id, second.id);
    const unreachableNoop = await patchProjectList(app, workspaceId, {
      value: updatedValue,
    });
    expect(unreachableNoop.status).toBe(404);
    expect(unreachableNoop.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(updatedValue);
    expect(await preferenceAuditCount(member.user.id)).toBe(2);

    const auditRows = await projectListAuditRows(member.user.id);
    expect(auditRows).toHaveLength(2);
    for (const row of auditRows) {
      expect(row.workspaceId).toBeNull();
      expect(row.after).toEqual({ changedFields: ["projectList"] });
      const serialized = JSON.stringify(row.after);
      expect(serialized).not.toContain(first.id);
      expect(serialized).not.toContain(second.id);
    }
  });

  it("returns 404 rather than 409 when workspace admission is lost during a revision-conflict precheck", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: active } = await createProjectFixture({
      workspaceId,
      name: "Conflict active project",
    });
    const { project: hidden } = await createProjectFixture({
      workspaceId,
      name: "Conflict restored project",
    });
    await grantProjectRole(member.user.id, active.id, ["project:read"]);
    await grantProjectRole(member.user.id, hidden.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const storedValue = projectListValue({
      order: [active.id, hidden.id],
    });
    const write = await patchProjectList(app, workspaceId, {
      value: storedValue,
    });
    expect(write.status, await write.clone().text()).toBe(200);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, hidden.id));
    const read = await getProjectList(app, workspaceId);
    expect(read.status).toBe(200);
    const archivedProjection = (await read.json()) as {
      value: ProjectListPreferenceValue;
      revision: string;
    };
    expect(archivedProjection.value).toEqual(
      projectListValue({ order: [active.id] }),
    );

    let reachCheckpointCalls = 0;
    const previousBeforeReachCheck = projectListWriteTestHooks.beforeReachCheck;
    projectListWriteTestHooks.beforeReachCheck = async ({
      identity,
      workspaceId: writeWorkspaceId,
    }) => {
      reachCheckpointCalls += 1;
      if (
        writeWorkspaceId !== workspaceId ||
        identity.userId !== member.user.id
      ) {
        return;
      }
      const interference = await db.execute<{
        removed: number;
        restored: number;
      }>(sql`
        WITH removed AS (
          DELETE FROM workspace_member
          WHERE workspace_id = ${workspaceId}
            AND user_id = ${member.user.id}
          RETURNING id
        ), restored AS (
          UPDATE project
          SET archived_at = NULL
          WHERE id = ${hidden.id}
          RETURNING id
        )
        SELECT
          (SELECT count(*)::int FROM removed) AS removed,
          (SELECT count(*)::int FROM restored) AS restored
      `);
      expect(interference.rows).toEqual([{ removed: 1, restored: 1 }]);
    };
    try {
      const response = await patchProjectList(app, workspaceId, {
        value: archivedProjection.value,
        ifRevision: archivedProjection.revision,
      });
      expect(response.status, await response.clone().text()).toBe(404);
      expect(reachCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeReachCheck = previousBeforeReachCheck;
    }

    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
    expect(await preferenceAuditCount(member.user.id)).toBe(1);
  });

  it("enforces the 72 KiB body limit and the strict id/envelope validation with 413 or 422", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const workspaceId = owner.workspace.id;

    const oversized = await patchProjectList(
      app,
      workspaceId,
      JSON.stringify({ value: null, padding: "x".repeat(72 * 1024) }),
    );
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get("cache-control")).toBe("private, no-store");
    expect(oversized.headers.get("content-type")).toContain("text/plain");
    expect(await oversized.text()).toBe("Payload too large");

    const validEmpty = projectListValue();
    const invalidValues: unknown[] = [
      projectListValue({
        pinnedIds: Array.from({ length: 256 }, (_, index) => `pin${index}`),
        order: Array.from({ length: 257 }, (_, index) => `ord${index}`),
      }),
      projectListValue({ pinnedIds: ["same", "same"] }),
      projectListValue({ order: ["same", "same"] }),
      projectListValue({ pinnedIds: ["same"], order: ["same"] }),
      projectListValue({ pinnedIds: ["bad id"] }),
      projectListValue({ order: ["bad\0id"] }),
      projectListValue({ order: [`p${"x".repeat(128)}`] }),
      { ...validEmpty, extra: true },
      { ...validEmpty, sort: "unsupported" },
      { ...validEmpty, pinnedIds: "project" },
    ];

    for (const value of invalidValues) {
      const response = await patchProjectList(app, workspaceId, { value });
      expect(response.status).toBe(422);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    for (const body of [
      { value: validEmpty, unexpected: true },
      { value: validEmpty, ifRevision: 42 },
      { value: { ...validEmpty, unexpected: true } },
    ]) {
      const response = await patchProjectList(app, workspaceId, body);
      expect(response.status).toBe(422);
    }

    for (const badWorkspaceId of [
      "bad id",
      "bad\0id",
      "w".repeat(129),
      "wörkspace",
    ]) {
      expect((await getProjectList(app, badWorkspaceId)).status).toBe(422);
      expect(
        (await patchProjectList(app, badWorkspaceId, { value: validEmpty }))
          .status,
      ).toBe(422);
    }
    expect(await rowsFor(owner.user.id)).toHaveLength(0);
  });

  it.each([
    ["archived", { archivedAt: new Date() }],
    ["soft-deleted", { deletedAt: new Date() }],
  ] as const)(
    "refuses a queued write when the project is %s before admission",
    async (_label, lifecycle) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const { project } = await createProjectFixture({
        workspaceId,
        name: "Queued lifecycle project",
      });
      mockAuthenticatedSession(owner.user);
      const { app } = createApp();
      const personId = await personIdOf(owner.user.id);
      const databaseUrl = process.env.TASKDESK_DATABASE_URL;
      if (!databaseUrl) throw new Error("integration database URL missing");
      const blocker = new Client({ connectionString: databaseUrl });
      const observer = new Client({ connectionString: databaseUrl });
      await Promise.all([blocker.connect(), observer.connect()]);
      const NAMESPACE = 699_001;
      let held = false;
      let responsePromise: Promise<Response> | undefined;
      try {
        await blocker.query("SELECT pg_advisory_lock($1, hashtext($2))", [
          NAMESPACE,
          personId,
        ]);
        held = true;
        const pendingResponse = Promise.resolve(
          patchProjectList(app, workspaceId, {
            value: projectListValue({ order: [project.id] }),
          }),
        );
        responsePromise = pendingResponse;
        const deadline = Date.now() + 15_000;
        for (;;) {
          const waiting = await observer.query<{ waiting: string }>(
            "SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
            [NAMESPACE],
          );
          if (Number(waiting.rows[0]?.waiting) >= 1) break;
          if (Date.now() > deadline) {
            throw new Error("lifecycle writer never queued on the person lock");
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await db
          .update(schema.projectTable)
          .set(lifecycle)
          .where(eq(schema.projectTable.id, project.id));
        await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          NAMESPACE,
          personId,
        ]);
        held = false;

        const response = await pendingResponse;
        expect(response.status).toBe(404);
        const text = await response.text();
        expect(text).not.toContain(project.id);
        expect(text).not.toContain(project.name);
        expect(
          await projectListRowFor(owner.user.id, workspaceId),
        ).toBeUndefined();
      } finally {
        if (held) {
          await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
            NAMESPACE,
            personId,
          ]);
        }
        await responsePromise?.catch(() => undefined);
        await Promise.all([blocker.end(), observer.end()]);
      }
    },
  );

  it("serializes a queued reset against a revisioned write so exactly one wins", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { project: first } = await createProjectFixture({
      workspaceId,
      name: "Queued reset first",
    });
    const { project: second } = await createProjectFixture({
      workspaceId,
      name: "Queued reset second",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const initialValue = projectListValue({ order: [first.id] });
    const initialRevision =
      canonicalProjectListPreferenceRevision(initialValue);
    const initialWrite = await patchProjectList(app, workspaceId, {
      value: initialValue,
      ifRevision: PROJECT_LIST_NULL_REVISION,
    });
    expect(initialWrite.status, await initialWrite.clone().text()).toBe(200);
    const updatedValue = projectListValue({
      pinnedIds: [first.id],
      order: [second.id],
    });

    const personId = await personIdOf(owner.user.id);
    const databaseUrl = process.env.TASKDESK_DATABASE_URL;
    if (!databaseUrl) throw new Error("integration database URL missing");
    const blocker = new Client({ connectionString: databaseUrl });
    const observer = new Client({ connectionString: databaseUrl });
    await Promise.all([blocker.connect(), observer.connect()]);
    const NAMESPACE = 699_001;
    let held = false;
    let responses: Promise<[Response, Response]> | undefined;
    try {
      await blocker.query("SELECT pg_advisory_lock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = true;
      responses = Promise.all([
        patchProjectList(app, workspaceId, {
          value: updatedValue,
          ifRevision: initialRevision,
        }),
        patchProjectList(app, workspaceId, {
          value: null,
          ifRevision: initialRevision,
        }),
      ]);
      const deadline = Date.now() + 15_000;
      for (;;) {
        const waiting = await observer.query<{ waiting: string }>(
          "SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [NAMESPACE],
        );
        if (Number(waiting.rows[0]?.waiting) >= 2) break;
        if (Date.now() > deadline) {
          throw new Error("reset and write never queued on the person lock");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = false;

      const finished = await responses;
      expect(
        finished.map((response) => response.status).sort((a, b) => a - b),
      ).toEqual([200, 409]);
      const finalRow = await projectListRowFor(owner.user.id, workspaceId);
      if (finalRow) {
        expect(finalRow.value).toEqual(updatedValue);
      }
      expect(finalRow?.value).not.toEqual(initialValue);
      expect(await preferenceAuditCount(owner.user.id)).toBe(2);
    } finally {
      if (held) {
        await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          NAMESPACE,
          personId,
        ]);
      }
      await responses?.catch(() => undefined);
      await Promise.all([blocker.end(), observer.end()]);
    }
  });

  it("keeps the scoped read in one snapshot across an overlapping membership revoke and project restore", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: visibleProject } = await createProjectFixture({
      workspaceId,
      name: "Snapshot visible",
    });
    const { project: archivedProject } = await createProjectFixture({
      workspaceId,
      name: "Snapshot archived",
    });
    await grantProjectRole(member.user.id, visibleProject.id, ["project:read"]);
    await grantProjectRole(member.user.id, archivedProject.id, [
      "project:read",
    ]);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const write = await patchProjectList(app, workspaceId, {
      value: projectListValue({
        pinnedIds: [archivedProject.id],
        order: [visibleProject.id],
      }),
    });
    expect(write.status, await write.clone().text()).toBe(200);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archivedProject.id));

    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");

    // The read transaction takes its snapshot at the first statement. The concurrent
    // revoke + restore commit on independent connections after admission was read but
    // before the reach projection: a repeatable-read snapshot must keep both queries
    // consistent with the pre-interference state.
    const observed = await db.transaction(
      async (tx) => {
        const admitted = await workspaceStaffMembershipExists(
          tx,
          identity,
          workspaceId,
        );
        await db
          .delete(schema.workspaceUserTable)
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, workspaceId),
              eq(schema.workspaceUserTable.userId, member.user.id),
            ),
          );
        await db
          .update(schema.projectTable)
          .set({ archivedAt: null })
          .where(eq(schema.projectTable.id, archivedProject.id));
        const facts = await listLiveWorkspaceProjectReachFacts(
          identity,
          workspaceId,
          [archivedProject.id, visibleProject.id],
          tx,
        );
        return { admitted, reachableIds: facts.map((fact) => fact.id).sort() };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    expect(observed.admitted).toBe(true);
    // The restore is invisible in this snapshot: the archived pin stays projected out
    // instead of reappearing against a membership that no longer exists.
    expect(observed.reachableIds).toEqual([visibleProject.id]);

    // Control: in a fresh read-committed snapshot the restore did happen, and the
    // independent direct grant still reaches the project without workspace membership.
    const afterFacts = await listLiveWorkspaceProjectReachFacts(
      identity,
      workspaceId,
      [archivedProject.id, visibleProject.id],
    );
    expect(afterFacts.map((fact) => fact.id).sort()).toEqual(
      [archivedProject.id, visibleProject.id].sort(),
    );
  });

  it("re-proves projection stability in the final write statement when a hidden project is restored mid-write", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: active } = await createProjectFixture({
      workspaceId,
      name: "Midwrite active",
    });
    const { project: hidden } = await createProjectFixture({
      workspaceId,
      name: "Midwrite hidden",
    });
    await grantProjectRole(member.user.id, active.id, ["project:read"]);
    await grantProjectRole(member.user.id, hidden.id, ["project:read"]);
    const personId = await personIdOf(member.user.id);
    const storedValue = projectListValue({
      pinnedIds: [active.id],
      order: [hidden.id],
    });
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: storedValue,
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, hidden.id));

    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");

    // Mirrors the service order exactly: pre-check reads, then the final write
    // statement. The restore commits between them on an independent connection, so the
    // write statement's own snapshot must see it and refuse the write as a conflict.
    const verification = await db.transaction(async (tx) => {
      const preReach = await listLiveWorkspaceProjectReachFacts(
        identity,
        workspaceId,
        [active.id, hidden.id],
        tx,
      );
      expect(preReach.map((fact) => fact.id)).toEqual([active.id]);
      await db
        .update(schema.projectTable)
        .set({ archivedAt: null })
        .where(eq(schema.projectTable.id, hidden.id));
      return upsertWorkspaceProjectListRow(tx, identity, {
        personId,
        workspaceId,
        value: projectListValue({ pinnedIds: [active.id] }),
        projectIds: [active.id],
        projection: {
          visibleStoredIds: [active.id],
          hiddenStoredIds: [hidden.id],
        },
        verifyProjection: true,
        maxRowsPerPerson: SETTINGS_MAX_ROWS_PER_PERSON,
        updatedAt: new Date(),
      });
    });

    expect(verification).toEqual({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
      capOk: true,
      written: false,
    });
    // Nothing was written: the stored row still carries the now-visible ordering
    // reference a conflicting write would have discarded.
    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
  });

  it("re-proves submitted reach in the final write statement when a project is archived mid-write", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: active } = await createProjectFixture({
      workspaceId,
      name: "Midwrite submitted",
    });
    await grantProjectRole(member.user.id, active.id, ["project:read"]);
    const personId = await personIdOf(member.user.id);
    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");

    const verification = await db.transaction(async (tx) => {
      const preReach = await listLiveWorkspaceProjectReachFacts(
        identity,
        workspaceId,
        [active.id],
        tx,
      );
      expect(preReach).toHaveLength(1);
      await db
        .update(schema.projectTable)
        .set({ archivedAt: new Date() })
        .where(eq(schema.projectTable.id, active.id));
      return upsertWorkspaceProjectListRow(tx, identity, {
        personId,
        workspaceId,
        value: projectListValue({ order: [active.id] }),
        projectIds: [active.id],
        projection: { visibleStoredIds: [], hiddenStoredIds: [] },
        verifyProjection: true,
        maxRowsPerPerson: SETTINGS_MAX_ROWS_PER_PERSON,
        updatedAt: new Date(),
      });
    });

    expect(verification).toEqual({
      workspaceOk: true,
      submittedOk: false,
      projectionOk: true,
      capOk: true,
      written: false,
    });
    expect(
      await projectListRowFor(member.user.id, workspaceId),
    ).toBeUndefined();
  });

  it("re-proves projection stability in the final delete statement when a hidden project is restored mid-clear", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: active } = await createProjectFixture({
      workspaceId,
      name: "Midclear active",
    });
    const { project: hidden } = await createProjectFixture({
      workspaceId,
      name: "Midclear hidden",
    });
    await grantProjectRole(member.user.id, active.id, ["project:read"]);
    await grantProjectRole(member.user.id, hidden.id, ["project:read"]);
    const personId = await personIdOf(member.user.id);
    const storedValue = projectListValue({
      pinnedIds: [active.id],
      order: [hidden.id],
    });
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: storedValue,
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, hidden.id));

    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");

    const result = await db.transaction(async (tx) => {
      const preReach = await listLiveWorkspaceProjectReachFacts(
        identity,
        workspaceId,
        [active.id, hidden.id],
        tx,
      );
      expect(preReach.map((fact) => fact.id)).toEqual([active.id]);
      await db
        .update(schema.projectTable)
        .set({ archivedAt: null })
        .where(eq(schema.projectTable.id, hidden.id));
      return deleteWorkspaceProjectListRow(tx, identity, {
        personId,
        workspaceId,
        projection: {
          visibleStoredIds: [active.id],
          hiddenStoredIds: [hidden.id],
        },
        revisionOkWithoutWorkspace: false,
      });
    });

    expect(result).toEqual({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
      deleted: false,
    });
    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
  });

  it.each(["scalar-only", "all-hidden"] as const)(
    "keeps a zero-visible-ID revisioned clear in conflict when membership is lost mid-clear (%s)",
    async (shape) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const hiddenProject =
        shape === "all-hidden"
          ? (
              await createProjectFixture({
                workspaceId,
                name: "Zero-visible loss hidden project",
              })
            ).project
          : undefined;
      if (hiddenProject) {
        await grantProjectRole(member.user.id, hiddenProject.id, [
          "project:read",
        ]);
      }
      const storedValue = projectListValue({
        sort: "name_asc",
        pinnedIds: hiddenProject ? [hiddenProject.id] : [],
      });
      mockAuthenticatedSession(member.user);
      const { app } = createApp();
      const write = await patchProjectList(app, workspaceId, {
        value: storedValue,
      });
      expect(write.status, await write.clone().text()).toBe(200);
      if (hiddenProject) {
        await db
          .update(schema.projectTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.projectTable.id, hiddenProject.id));
      }
      const projection = await readProjectList(app, workspaceId);
      expect(projection.value).toEqual(projectListValue({ sort: "name_asc" }));
      expect(projection.revision).not.toBe(PROJECT_LIST_NULL_REVISION);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);

      const identity = await resolveRequestIdentity({
        userId: member.user.id,
      });
      if (!identity) throw new Error("member identity did not resolve");
      const personId = await personIdOf(member.user.id);
      const result = await db.transaction(async (tx) => {
        expect(
          await workspaceStaffMembershipExists(tx, identity, workspaceId),
        ).toBe(true);
        await db
          .delete(schema.workspaceUserTable)
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, workspaceId),
              eq(schema.workspaceUserTable.userId, member.user.id),
            ),
          );
        return deleteWorkspaceProjectListRow(tx, identity, {
          personId,
          workspaceId,
          projection: {
            visibleStoredIds: [],
            hiddenStoredIds: hiddenProject ? [hiddenProject.id] : [],
          },
          revisionOkWithWorkspace: true,
          revisionOkWithoutWorkspace: false,
        });
      });

      expect(result).toEqual({
        workspaceOk: false,
        submittedOk: true,
        projectionOk: false,
        deleted: false,
      });
      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
    },
  );

  it.each(["scalar-only", "all-hidden"] as const)(
    "keeps a zero-visible-ID null-revision clear in conflict when membership is restored mid-clear (%s)",
    async (shape) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const hiddenProject =
        shape === "all-hidden"
          ? (
              await createProjectFixture({
                workspaceId,
                name: "Zero-visible readmission hidden project",
              })
            ).project
          : undefined;
      if (hiddenProject) {
        await grantProjectRole(member.user.id, hiddenProject.id, [
          "project:read",
        ]);
      }
      const storedValue = projectListValue({
        sort: "name_asc",
        pinnedIds: hiddenProject ? [hiddenProject.id] : [],
      });
      mockAuthenticatedSession(member.user);
      const { app } = createApp();
      const write = await patchProjectList(app, workspaceId, {
        value: storedValue,
      });
      expect(write.status, await write.clone().text()).toBe(200);
      if (hiddenProject) {
        await db
          .update(schema.projectTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.projectTable.id, hiddenProject.id));
      }
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
      await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, member.user.id),
          ),
        );

      const identity = await resolveRequestIdentity({
        userId: member.user.id,
      });
      if (!identity) throw new Error("member identity did not resolve");
      const personId = await personIdOf(member.user.id);
      const result = await db.transaction(async (tx) => {
        expect(
          await workspaceStaffMembershipExists(tx, identity, workspaceId),
        ).toBe(false);
        await addCanonicalWorkspaceMembership(member.user.id, workspaceId);
        return deleteWorkspaceProjectListRow(tx, identity, {
          personId,
          workspaceId,
          projection: {
            visibleStoredIds: [],
            hiddenStoredIds: hiddenProject ? [hiddenProject.id] : [],
          },
          revisionOkWithWorkspace: false,
          revisionOkWithoutWorkspace: true,
        });
      });

      expect(result).toEqual({
        workspaceOk: true,
        submittedOk: true,
        projectionOk: false,
        deleted: false,
      });
      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
    },
  );

  it.each(["scalar-only", "all-hidden"] as const)(
    "returns 409 for a zero-visible-ID revisioned HTTP clear when membership is lost mid-clear (%s)",
    async (shape) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const hiddenProject =
        shape === "all-hidden"
          ? (
              await createProjectFixture({
                workspaceId,
                name: "HTTP zero-visible loss hidden project",
              })
            ).project
          : undefined;
      if (hiddenProject) {
        await grantProjectRole(member.user.id, hiddenProject.id, [
          "project:read",
        ]);
      }
      const storedValue = projectListValue({
        sort: "name_asc",
        pinnedIds: hiddenProject ? [hiddenProject.id] : [],
      });
      mockAuthenticatedSession(member.user);
      const { app } = createApp();
      const write = await patchProjectList(app, workspaceId, {
        value: storedValue,
      });
      expect(write.status, await write.clone().text()).toBe(200);
      if (hiddenProject) {
        await db
          .update(schema.projectTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.projectTable.id, hiddenProject.id));
      }
      const projection = await readProjectList(app, workspaceId);
      expect(projection.value).toEqual(projectListValue({ sort: "name_asc" }));
      expect(projection.revision).not.toBe(PROJECT_LIST_NULL_REVISION);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);

      let clearCheckpointCalls = 0;
      const previousBeforeClearDelete =
        projectListWriteTestHooks.beforeClearDelete;
      projectListWriteTestHooks.beforeClearDelete = async ({
        identity,
        workspaceId: clearWorkspaceId,
      }) => {
        clearCheckpointCalls += 1;
        if (
          clearWorkspaceId !== workspaceId ||
          identity.userId !== member.user.id
        ) {
          return;
        }
        const removed = await db
          .delete(schema.workspaceUserTable)
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, workspaceId),
              eq(schema.workspaceUserTable.userId, member.user.id),
            ),
          )
          .returning({ id: schema.workspaceUserTable.id });
        expect(removed).toHaveLength(1);
      };
      try {
        const clear = await patchProjectList(app, workspaceId, {
          value: null,
          ifRevision: projection.revision,
        });
        expect(clear.status, await clear.clone().text()).toBe(409);
        expect(clearCheckpointCalls).toBe(1);
      } finally {
        projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
      }

      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
    },
  );

  it.each(["scalar-only", "all-hidden"] as const)(
    "returns 409 for a zero-visible-ID null-revision HTTP clear when membership is restored mid-clear (%s)",
    async (shape) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const hiddenProject =
        shape === "all-hidden"
          ? (
              await createProjectFixture({
                workspaceId,
                name: "HTTP zero-visible readmission hidden project",
              })
            ).project
          : undefined;
      if (hiddenProject) {
        await grantProjectRole(member.user.id, hiddenProject.id, [
          "project:read",
        ]);
      }
      const storedValue = projectListValue({
        sort: "name_asc",
        pinnedIds: hiddenProject ? [hiddenProject.id] : [],
      });
      mockAuthenticatedSession(member.user);
      const { app } = createApp();
      const write = await patchProjectList(app, workspaceId, {
        value: storedValue,
      });
      expect(write.status, await write.clone().text()).toBe(200);
      if (hiddenProject) {
        await db
          .update(schema.projectTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.projectTable.id, hiddenProject.id));
      }
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
      await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, member.user.id),
          ),
        );

      let clearCheckpointCalls = 0;
      const previousBeforeClearDelete =
        projectListWriteTestHooks.beforeClearDelete;
      projectListWriteTestHooks.beforeClearDelete = async ({
        identity,
        workspaceId: clearWorkspaceId,
      }) => {
        clearCheckpointCalls += 1;
        if (
          clearWorkspaceId !== workspaceId ||
          identity.userId !== member.user.id
        ) {
          return;
        }
        expect(
          await addCanonicalWorkspaceMembership(member.user.id, workspaceId),
        ).toHaveLength(1);
      };
      try {
        const clear = await patchProjectList(app, workspaceId, {
          value: null,
          ifRevision: PROJECT_LIST_NULL_REVISION,
        });
        expect(clear.status, await clear.clone().text()).toBe(409);
        expect(clearCheckpointCalls).toBe(1);
      } finally {
        projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
      }

      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
      expect(await preferenceAuditCount(member.user.id)).toBe(1);
    },
  );

  it("returns 409 for a scalar null-revision HTTP clear when a legacy-only viewer readmission lands mid-clear", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMemberWithoutOtherWorkspaceGrants(
      workspaceId,
      "member",
    );
    const storedValue = projectListValue({ sort: "name_asc" });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const write = await patchProjectList(app, workspaceId, {
      value: storedValue,
    });
    expect(write.status, await write.clone().text()).toBe(200);
    expect(await preferenceAuditCount(member.user.id)).toBe(1);

    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, member.user.id),
        ),
      );
    const initialIdentity = await resolveRequestIdentity({
      userId: member.user.id,
    });
    if (!initialIdentity) throw new Error("member identity did not resolve");
    expect(
      initialIdentity.authority.filter((grant) => grant.scope === "workspace"),
    ).toEqual([]);
    const personId = await personIdOf(member.user.id);
    const canonicalMemberships = async () =>
      db
        .select({ id: schema.membershipTable.id })
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, personId),
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, workspaceId),
          ),
        );
    expect(await canonicalMemberships()).toHaveLength(0);

    let clearCheckpointCalls = 0;
    const previousBeforeClearDelete =
      projectListWriteTestHooks.beforeClearDelete;
    projectListWriteTestHooks.beforeClearDelete = async ({
      identity,
      workspaceId: clearWorkspaceId,
    }) => {
      clearCheckpointCalls += 1;
      if (
        clearWorkspaceId !== workspaceId ||
        identity.userId !== member.user.id
      ) {
        return;
      }
      expect(
        identity.authority.filter((grant) => grant.scope === "workspace"),
      ).toEqual([]);
      await db.insert(schema.workspaceUserTable).values({
        workspaceId,
        userId: member.user.id,
        role: "viewer",
        joinedAt: new Date(),
      });
    };
    try {
      const clear = await patchProjectList(app, workspaceId, {
        value: null,
        ifRevision: PROJECT_LIST_NULL_REVISION,
      });
      expect(clear.status, await clear.clone().text()).toBe(409);
      expect(clearCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
    }

    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
    expect(await preferenceAuditCount(member.user.id)).toBe(1);
    expect(await canonicalMemberships()).toHaveLength(0);
  });

  it("reads the live legacy viewer role in a direct revisioned clear and denies malformed or duplicate rows", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMemberWithoutOtherWorkspaceGrants(
      workspaceId,
      "member",
    );
    const personId = await personIdOf(member.user.id);
    const storedValue = projectListValue({ sort: "name_asc" });
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: storedValue,
    });
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, member.user.id),
        ),
      );
    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");
    expect(
      identity.authority.filter((grant) => grant.scope === "workspace"),
    ).toEqual([]);

    const rollbackProbe = new Error("rollback malformed membership probe");
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(
          sql`ALTER TABLE "workspace_member" DROP CONSTRAINT "workspace_member_role_single_value"`,
        );
        await tx.insert(schema.workspaceUserTable).values({
          workspaceId,
          userId: member.user.id,
          role: "viewer",
          joinedAt: new Date(),
        });

        const deleteWithLiveAdmission = () =>
          deleteWorkspaceProjectListRow(tx, identity, {
            personId,
            workspaceId,
            projection: { visibleStoredIds: [], hiddenStoredIds: [] },
            revisionOkWithWorkspace: false,
            revisionOkWithoutWorkspace: true,
          });
        expect(await deleteWithLiveAdmission()).toEqual({
          workspaceOk: true,
          submittedOk: true,
          projectionOk: false,
          deleted: false,
        });

        for (const malformedRole of ["viewer,member", " viewer", ""]) {
          await tx
            .update(schema.workspaceUserTable)
            .set({ role: malformedRole })
            .where(
              and(
                eq(schema.workspaceUserTable.workspaceId, workspaceId),
                eq(schema.workspaceUserTable.userId, member.user.id),
              ),
            );
          expect((await deleteWithLiveAdmission()).workspaceOk).toBe(false);
        }

        await tx
          .update(schema.workspaceUserTable)
          .set({ role: "viewer" })
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, workspaceId),
              eq(schema.workspaceUserTable.userId, member.user.id),
            ),
          );
        await tx.insert(schema.workspaceUserTable).values({
          workspaceId,
          userId: member.user.id,
          role: "viewer",
          joinedAt: new Date(),
        });
        expect((await deleteWithLiveAdmission()).workspaceOk).toBe(false);
        throw rollbackProbe;
      }),
    ).rejects.toBe(rollbackProbe);

    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
  });

  it("keeps workspace admission true in a direct revisioned clear when the live legacy role changes from member to viewer", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const personId = await personIdOf(member.user.id);
    const storedValue = projectListValue({ sort: "name_asc" });
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: storedValue,
    });
    const identity = await resolveRequestIdentity({ userId: member.user.id });
    if (!identity) throw new Error("member identity did not resolve");
    expect(
      identity.authority.some(
        (grant) => grant.scope === "workspace" && grant.roleKey === "viewer",
      ),
    ).toBe(false);

    const result = await db.transaction(async (tx) => {
      await tx
        .update(schema.workspaceUserTable)
        .set({ role: "viewer" })
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, member.user.id),
          ),
        );
      return deleteWorkspaceProjectListRow(tx, identity, {
        personId,
        workspaceId,
        projection: { visibleStoredIds: [], hiddenStoredIds: [] },
        revisionOkWithWorkspace: false,
        revisionOkWithoutWorkspace: true,
      });
    });

    expect(result).toEqual({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
      deleted: false,
    });
    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
  });

  it("deletes an unrevisioned clear even when membership is revoked mid-clear", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const personId = await personIdOf(member.user.id);
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: projectListValue(),
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    let clearCheckpointCalls = 0;
    const previousBeforeClearDelete =
      projectListWriteTestHooks.beforeClearDelete;
    projectListWriteTestHooks.beforeClearDelete = async ({
      identity,
      workspaceId: clearWorkspaceId,
    }) => {
      clearCheckpointCalls += 1;
      if (
        clearWorkspaceId !== workspaceId ||
        identity.userId !== member.user.id
      ) {
        return;
      }
      const removed = await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, member.user.id),
          ),
        )
        .returning({ id: schema.workspaceUserTable.id });
      expect(removed).toHaveLength(1);
    };
    try {
      const clear = await patchProjectList(app, workspaceId, { value: null });
      expect(clear.status, await clear.clone().text()).toBe(200);
      expect(await clear.json()).toEqual({
        value: null,
        revision: PROJECT_LIST_NULL_REVISION,
      });
      expect(clearCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
    }

    expect(
      await projectListRowFor(member.user.id, workspaceId),
    ).toBeUndefined();
  });

  it.each([
    {
      label: "empty",
      revisionOkWithoutWorkspace: true,
      projectionOk: true,
      deleted: true,
    },
    {
      label: "non-empty",
      revisionOkWithoutWorkspace: false,
      projectionOk: false,
      deleted: false,
    },
  ])(
    "uses the empty revision basis when membership is lost before a revisioned clear statement ($label revision)",
    async ({ revisionOkWithoutWorkspace, projectionOk, deleted }) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const { project } = await createProjectFixture({
        workspaceId,
        name: "Independent clear race project",
      });
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
      const personId = await personIdOf(member.user.id);
      const storedValue = projectListValue({ order: [project.id] });
      await db.insert(schema.userPreferenceTable).values({
        personId,
        scope: "workspace",
        scopeId: workspaceId,
        key: "projectList",
        value: storedValue,
      });
      const identity = await resolveRequestIdentity({
        userId: member.user.id,
      });
      if (!identity) throw new Error("member identity did not resolve");

      const result = await db.transaction(async (tx) => {
        expect(
          await workspaceStaffMembershipExists(tx, identity, workspaceId),
        ).toBe(true);
        await db
          .delete(schema.workspaceUserTable)
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, workspaceId),
              eq(schema.workspaceUserTable.userId, member.user.id),
            ),
          );
        return deleteWorkspaceProjectListRow(tx, identity, {
          personId,
          workspaceId,
          projection: {
            visibleStoredIds: [project.id],
            hiddenStoredIds: [],
          },
          revisionOkWithoutWorkspace,
        });
      });

      expect(result).toEqual({
        workspaceOk: false,
        submittedOk: true,
        projectionOk,
        deleted,
      });
      if (deleted) {
        expect(
          await projectListRowFor(member.user.id, workspaceId),
        ).toBeUndefined();
      } else {
        expect(
          (await projectListRowFor(member.user.id, workspaceId))?.value,
        ).toEqual(storedValue);
      }
    },
  );

  it("deletes an unrevisioned clear after project reach is fully lost", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: lost } = await createProjectFixture({
      workspaceId,
      name: "Clear lost project",
    });
    await grantProjectRole(member.user.id, lost.id, ["project:read"]);
    const personId = await personIdOf(member.user.id);
    await db.insert(schema.userPreferenceTable).values({
      personId,
      scope: "workspace",
      scopeId: workspaceId,
      key: "projectList",
      value: projectListValue({ order: [lost.id] }),
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, lost.id));
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const clear = await patchProjectList(app, workspaceId, { value: null });
    expect(clear.status, await clear.clone().text()).toBe(200);
    expect(await clear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(
      await projectListRowFor(member.user.id, workspaceId),
    ).toBeUndefined();
  });

  it("lets an existing row be updated and cleared while the person is at the 500-row cap", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { project } = await createProjectFixture({ workspaceId });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const initial = await patchProjectList(app, workspaceId, {
      value: projectListValue({ pinnedIds: [project.id] }),
    });
    expect(initial.status, await initial.clone().text()).toBe(200);

    const personId = await personIdOf(owner.user.id);
    await db.insert(schema.userPreferenceTable).values(
      Array.from({ length: 499 }, (_, index) => ({
        personId,
        scope: "project",
        scopeId: `cap-project-${index}`,
        key: "layout",
        value: "board",
      })),
    );
    expect(await rowsFor(owner.user.id)).toHaveLength(500);

    const updatedValue = projectListValue({
      sort: "updated_desc",
      order: [project.id],
    });
    const updated = await patchProjectList(app, workspaceId, {
      value: updatedValue,
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect((await rowsFor(owner.user.id)).length).toBe(500);

    const cleared = await patchProjectList(app, workspaceId, { value: null });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(await cleared.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await rowsFor(owner.user.id)).toHaveLength(499);
  });

  it("serializes the 500-row cap across concurrent aggregate and scoped writes", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { project: aggregateProject } = await createProjectFixture({
      workspaceId,
      name: "Cap aggregate project",
    });
    const { project: scopedProject } = await createProjectFixture({
      workspaceId,
      name: "Cap scoped project",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const personId = await personIdOf(owner.user.id);
    await db.insert(schema.userPreferenceTable).values(
      Array.from({ length: 499 }, (_, index) => ({
        personId,
        scope: "project",
        scopeId: `race-project-${index}`,
        key: "layout",
        value: "board",
      })),
    );

    const databaseUrl = process.env.TASKDESK_DATABASE_URL;
    if (!databaseUrl) throw new Error("integration database URL missing");
    const blocker = new Client({ connectionString: databaseUrl });
    const observer = new Client({ connectionString: databaseUrl });
    await Promise.all([blocker.connect(), observer.connect()]);
    const NAMESPACE = 699_001;
    let held = false;
    let responses: Promise<[Response, Response]> | undefined;
    try {
      await blocker.query("SELECT pg_advisory_lock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = true;
      responses = Promise.all([
        patch(app, { [`layout.${aggregateProject.id}`]: "list" }),
        patchProjectList(app, workspaceId, {
          value: projectListValue({ order: [scopedProject.id] }),
        }),
      ]) as Promise<[Response, Response]>;

      const deadline = Date.now() + 15_000;
      for (;;) {
        const waiting = await observer.query<{ waiting: string }>(
          "SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND NOT granted",
          [NAMESPACE],
        );
        if (Number(waiting.rows[0]?.waiting) >= 2) break;
        if (Date.now() > deadline) {
          throw new Error(
            "aggregate and scoped writers never queued on the person lock",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
        NAMESPACE,
        personId,
      ]);
      held = false;

      const finished = await responses;
      const statuses = finished
        .map((response) => response.status)
        .sort((a, b) => a - b);
      expect(statuses).toEqual([200, 422]);
      const rejected = finished.find((response) => response.status === 422);
      expect(rejected).toBeDefined();
      if (rejected) {
        expect(await rejected.text()).toContain("settings_limit");
      }
      expect(await rowsFor(owner.user.id)).toHaveLength(500);
    } finally {
      if (held) {
        await blocker.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          NAMESPACE,
          personId,
        ]);
      }
      await responses?.catch(() => undefined);
      await Promise.all([blocker.end(), observer.end()]);
    }
  });

  it("returns 409 for a revisioned clear when owner-team reach is restored before the delete", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const member = await addLiveWorkspaceMember(workspaceId, "member");
    const administrator = await addLiveWorkspaceMember(workspaceId, "admin");
    const memberPersonId = await personIdOf(member.user.id);
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Clear owner-team restoration project",
    });
    const teamId = `team-${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.teamTable).values({
      id: teamId,
      name: "Clear owner-team restoration team",
      workspaceId,
      createdAt: now,
      updatedAt: now,
    });
    await db
      .update(schema.projectTable)
      .set({ ownerTeamId: teamId })
      .where(eq(schema.projectTable.id, project.id));
    await db.insert(schema.teamMemberTable).values({
      id: `team-member-${randomUUID()}`,
      teamId,
      userId: member.user.id,
      createdAt: now,
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const storedValue = projectListValue({ pinnedIds: [project.id] });
    const write = await patchProjectList(app, workspaceId, {
      value: storedValue,
    });
    expect(write.status, await write.clone().text()).toBe(200);
    const auditCountBeforeClear = await preferenceAuditCount(member.user.id);
    expect(auditCountBeforeClear).toBe(1);
    await db
      .delete(schema.teamMemberTable)
      .where(
        and(
          eq(schema.teamMemberTable.teamId, teamId),
          eq(schema.teamMemberTable.userId, member.user.id),
        ),
      );
    const projection = await readProjectList(app, workspaceId);
    expect(projection.value).toEqual(projectListValue());
    expect(projection.revision).not.toBe(PROJECT_LIST_NULL_REVISION);

    let clearCheckpointCalls = 0;
    const previousBeforeClearDelete =
      projectListWriteTestHooks.beforeClearDelete;
    projectListWriteTestHooks.beforeClearDelete = async ({
      identity,
      workspaceId: clearWorkspaceId,
    }) => {
      clearCheckpointCalls += 1;
      if (
        clearWorkspaceId !== workspaceId ||
        identity.userId !== member.user.id
      ) {
        return;
      }
      expect(
        await addTeamMember(
          teamId,
          workspaceId,
          { personId: memberPersonId },
          { userId: administrator.user.id, actorType: "person" },
        ),
      ).toBe(true);
    };
    try {
      const clear = await patchProjectList(app, workspaceId, {
        value: null,
        ifRevision: projection.revision,
      });
      expect(clear.status, await clear.clone().text()).toBe(409);
      expect(clearCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
    }

    expect(
      (await projectListRowFor(member.user.id, workspaceId))?.value,
    ).toEqual(storedValue);
    expect(await preferenceAuditCount(member.user.id)).toBe(
      auditCountBeforeClear,
    );
  });

  it("keeps revisioned sets request-bound while persisted projection gains conflict", async () => {
    type Gain = "owner-team" | "instance-admin";

    const createOwnedProject = async (
      workspaceId: string,
      userId: string,
      initiallyMember: boolean,
    ) => {
      const { project } = await createProjectFixture({
        workspaceId,
        name: `Set ${initiallyMember ? "stored" : "submitted"} reach project`,
      });
      const teamId = `team-${randomUUID()}`;
      const now = new Date();
      await db.insert(schema.teamTable).values({
        id: teamId,
        name: "Set reach owning team",
        workspaceId,
        createdAt: now,
        updatedAt: now,
      });
      await db
        .update(schema.projectTable)
        .set({ ownerTeamId: teamId })
        .where(eq(schema.projectTable.id, project.id));
      if (initiallyMember) {
        await db.insert(schema.teamMemberTable).values({
          id: `team-member-${randomUUID()}`,
          teamId,
          userId,
          createdAt: now,
        });
      }
      return { project, teamId };
    };

    const grantMidWriteReach = async (
      gain: Gain,
      input: {
        teamId: string;
        workspaceId: string;
        userId: string;
        personId: string;
        actorUserId: string;
      },
    ) => {
      if (gain === "owner-team") {
        expect(
          await addTeamMember(
            input.teamId,
            input.workspaceId,
            { personId: input.personId },
            { userId: input.actorUserId, actorType: "person" },
          ),
        ).toBe(true);
        return;
      }
      const promoted = await db
        .update(schema.userTable)
        .set({ role: "admin" })
        .where(eq(schema.userTable.id, input.userId))
        .returning({ id: schema.userTable.id });
      expect(promoted).toHaveLength(1);
    };

    const persistedProjectionGainConflicts = async (gain: Gain) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const memberPersonId = await personIdOf(member.user.id);
      const { project, teamId } = await createOwnedProject(
        workspaceId,
        member.user.id,
        true,
      );
      mockAuthenticatedSession(member.user);
      const { app } = createApp();

      const storedValue = projectListValue({ pinnedIds: [project.id] });
      const write = await patchProjectList(app, workspaceId, {
        value: storedValue,
      });
      expect(write.status, await write.clone().text()).toBe(200);
      const auditCountBeforeWrite = await preferenceAuditCount(member.user.id);
      expect(auditCountBeforeWrite).toBe(1);
      await db
        .delete(schema.teamMemberTable)
        .where(
          and(
            eq(schema.teamMemberTable.teamId, teamId),
            eq(schema.teamMemberTable.userId, member.user.id),
          ),
        );
      const projection = await readProjectList(app, workspaceId);
      expect(projection.value).toEqual(projectListValue());

      let upsertCheckpointCalls = 0;
      const previousBeforeSetUpsert = projectListWriteTestHooks.beforeSetUpsert;
      projectListWriteTestHooks.beforeSetUpsert = async ({
        identity,
        workspaceId: writeWorkspaceId,
      }) => {
        upsertCheckpointCalls += 1;
        if (
          writeWorkspaceId !== workspaceId ||
          identity.userId !== member.user.id
        ) {
          return;
        }
        await grantMidWriteReach(gain, {
          teamId,
          workspaceId,
          userId: member.user.id,
          personId: memberPersonId,
          actorUserId: owner.user.id,
        });
      };
      try {
        const response = await patchProjectList(app, workspaceId, {
          value: projection.value,
          ifRevision: projection.revision,
        });
        expect(response.status, await response.clone().text()).toBe(409);
        expect(upsertCheckpointCalls).toBe(1);
      } finally {
        projectListWriteTestHooks.beforeSetUpsert = previousBeforeSetUpsert;
      }

      expect(
        (await projectListRowFor(member.user.id, workspaceId))?.value,
      ).toEqual(storedValue);
      expect(await preferenceAuditCount(member.user.id)).toBe(
        auditCountBeforeWrite,
      );
    };

    const requestBoundGainIsRefused = async (gain: Gain) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const memberPersonId = await personIdOf(member.user.id);
      const { project, teamId } = await createOwnedProject(
        workspaceId,
        member.user.id,
        false,
      );
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
      mockAuthenticatedSession(member.user);
      const { app } = createApp();

      let upsertCheckpointCalls = 0;
      const previousBeforeSetUpsert = projectListWriteTestHooks.beforeSetUpsert;
      projectListWriteTestHooks.beforeSetUpsert = async ({
        identity,
        workspaceId: writeWorkspaceId,
      }) => {
        upsertCheckpointCalls += 1;
        if (
          writeWorkspaceId !== workspaceId ||
          identity.userId !== member.user.id
        ) {
          return;
        }
        await deleteProjectMembership(member.user.id, project.id);
        await grantMidWriteReach(gain, {
          teamId,
          workspaceId,
          userId: member.user.id,
          personId: memberPersonId,
          actorUserId: owner.user.id,
        });
      };
      try {
        const response = await patchProjectList(app, workspaceId, {
          value: projectListValue({ order: [project.id] }),
          ifRevision: PROJECT_LIST_NULL_REVISION,
        });
        expect(response.status, await response.clone().text()).toBe(404);
        expect(upsertCheckpointCalls).toBe(1);
      } finally {
        projectListWriteTestHooks.beforeSetUpsert = previousBeforeSetUpsert;
      }

      expect(
        await projectListRowFor(member.user.id, workspaceId),
      ).toBeUndefined();
      expect(await preferenceAuditCount(member.user.id)).toBe(0);
    };

    for (const gain of ["owner-team", "instance-admin"] as const) {
      await persistedProjectionGainConflicts(gain);
      await requestBoundGainIsRefused(gain);
    }
  });

  it("refuses a non-null patch when staff suspension lands before the write statement", async () => {
    const suspendedWriteRefused = async (
      suspension: "banned" | "inactive-person",
    ) => {
      const owner = await createWorkspaceMember({ role: "owner" });
      const workspaceId = owner.workspace.id;
      const member = await addLiveWorkspaceMember(workspaceId, "member");
      const { project } = await createProjectFixture({
        workspaceId,
        name: "Suspended direct-grant project",
      });
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
      mockAuthenticatedSession(member.user);
      const { app } = createApp();

      let upsertCheckpointCalls = 0;
      const previousBeforeSetUpsert = projectListWriteTestHooks.beforeSetUpsert;
      projectListWriteTestHooks.beforeSetUpsert = async ({
        identity,
        workspaceId: writeWorkspaceId,
      }) => {
        upsertCheckpointCalls += 1;
        if (
          writeWorkspaceId !== workspaceId ||
          identity.userId !== member.user.id
        ) {
          return;
        }
        if (suspension === "banned") {
          const suspended = await db
            .update(schema.userTable)
            .set({ banned: true })
            .where(eq(schema.userTable.id, member.user.id))
            .returning({ id: schema.userTable.id });
          expect(suspended).toHaveLength(1);
        } else {
          const deactivated = await db
            .update(schema.personTable)
            .set({ active: false })
            .where(eq(schema.personTable.userId, member.user.id))
            .returning({ id: schema.personTable.id });
          expect(deactivated).toHaveLength(1);
        }
      };
      try {
        const response = await patchProjectList(app, workspaceId, {
          value: projectListValue({ order: [project.id] }),
        });
        expect(response.status, await response.clone().text()).toBe(404);
        expect(upsertCheckpointCalls).toBe(1);
      } finally {
        projectListWriteTestHooks.beforeSetUpsert = previousBeforeSetUpsert;
      }

      expect(
        await projectListRowFor(member.user.id, workspaceId),
      ).toBeUndefined();
      expect(await preferenceAuditCount(member.user.id)).toBe(0);
    };

    await suspendedWriteRefused("banned");
    await suspendedWriteRefused("inactive-person");
  });

  it("handles a legacy member-to-viewer role change with persisted clear admission and request-bound set denial", async () => {
    const expectNoCanonicalWorkspaceMembership = async (
      userId: string,
      workspaceId: string,
    ) => {
      const rows = await db
        .select({ id: schema.membershipTable.id })
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, await personIdOf(userId)),
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, workspaceId),
          ),
        );
      expect(rows).toHaveLength(0);
    };

    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;

    const clearingMember = await addLiveWorkspaceMember(workspaceId, "member");
    await expectNoCanonicalWorkspaceMembership(
      clearingMember.user.id,
      workspaceId,
    );
    mockAuthenticatedSession(clearingMember.user);
    const clearingApp = createApp().app;
    const storedValue = projectListValue({ sort: "name_asc" });
    const write = await patchProjectList(clearingApp, workspaceId, {
      value: storedValue,
    });
    expect(write.status, await write.clone().text()).toBe(200);
    const projection = await readProjectList(clearingApp, workspaceId);
    expect(projection.value).toEqual(storedValue);

    let clearCheckpointCalls = 0;
    const previousBeforeClearDelete =
      projectListWriteTestHooks.beforeClearDelete;
    projectListWriteTestHooks.beforeClearDelete = async ({
      identity,
      workspaceId: clearWorkspaceId,
    }) => {
      clearCheckpointCalls += 1;
      if (
        clearWorkspaceId !== workspaceId ||
        identity.userId !== clearingMember.user.id
      ) {
        return;
      }
      const changed = await db
        .update(schema.workspaceUserTable)
        .set({ role: "viewer" })
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, clearingMember.user.id),
          ),
        )
        .returning({ id: schema.workspaceUserTable.id });
      expect(changed).toHaveLength(1);
    };
    try {
      const clear = await patchProjectList(clearingApp, workspaceId, {
        value: null,
        ifRevision: projection.revision,
      });
      expect(clear.status, await clear.clone().text()).toBe(200);
      expect(await clear.json()).toEqual({
        value: null,
        revision: PROJECT_LIST_NULL_REVISION,
      });
      expect(clearCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeClearDelete = previousBeforeClearDelete;
    }
    expect(
      await projectListRowFor(clearingMember.user.id, workspaceId),
    ).toBeUndefined();
    expect(await preferenceAuditCount(clearingMember.user.id)).toBe(2);

    const writingMember = await addLiveWorkspaceMember(workspaceId, "member");
    await expectNoCanonicalWorkspaceMembership(
      writingMember.user.id,
      workspaceId,
    );
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Legacy role-change write project",
    });
    await grantProjectRole(writingMember.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(writingMember.user);
    const writingApp = createApp().app;

    let upsertCheckpointCalls = 0;
    const previousBeforeSetUpsert = projectListWriteTestHooks.beforeSetUpsert;
    projectListWriteTestHooks.beforeSetUpsert = async ({
      identity,
      workspaceId: writeWorkspaceId,
    }) => {
      upsertCheckpointCalls += 1;
      if (
        writeWorkspaceId !== workspaceId ||
        identity.userId !== writingMember.user.id
      ) {
        return;
      }
      const changed = await db
        .update(schema.workspaceUserTable)
        .set({ role: "viewer" })
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, writingMember.user.id),
          ),
        )
        .returning({ id: schema.workspaceUserTable.id });
      expect(changed).toHaveLength(1);
    };
    try {
      const response = await patchProjectList(writingApp, workspaceId, {
        value: projectListValue({ order: [project.id] }),
      });
      expect(response.status, await response.clone().text()).toBe(404);
      expect(upsertCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeSetUpsert = previousBeforeSetUpsert;
    }
    expect(
      await projectListRowFor(writingMember.user.id, workspaceId),
    ).toBeUndefined();
    expect(await preferenceAuditCount(writingMember.user.id)).toBe(0);
  });

  it("returns 404 before the 500-row cap refusal when write access is lost", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Cap precedence project",
    });

    const seedPersonAtCap = async (userId: string, prefix: string) => {
      const personId = await personIdOf(userId);
      await db.insert(schema.userPreferenceTable).values(
        Array.from({ length: SETTINGS_MAX_ROWS_PER_PERSON }, (_, index) => ({
          personId,
          scope: "project",
          scopeId: `${prefix}-${index}`,
          key: "layout",
          value: "board",
        })),
      );
      expect(await rowsFor(userId)).toHaveLength(SETTINGS_MAX_ROWS_PER_PERSON);
    };

    const losingMember = await addLiveWorkspaceMember(workspaceId, "member");
    await grantProjectRole(losingMember.user.id, project.id, ["project:read"]);
    await seedPersonAtCap(losingMember.user.id, "cap-loss");
    mockAuthenticatedSession(losingMember.user);
    const losingApp = createApp().app;

    let upsertCheckpointCalls = 0;
    const previousBeforeSetUpsert = projectListWriteTestHooks.beforeSetUpsert;
    projectListWriteTestHooks.beforeSetUpsert = async ({
      identity,
      workspaceId: writeWorkspaceId,
    }) => {
      upsertCheckpointCalls += 1;
      if (
        writeWorkspaceId !== workspaceId ||
        identity.userId !== losingMember.user.id
      ) {
        return;
      }
      const removed = await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, workspaceId),
            eq(schema.workspaceUserTable.userId, losingMember.user.id),
          ),
        )
        .returning({ id: schema.workspaceUserTable.id });
      expect(removed).toHaveLength(1);
    };
    try {
      const response = await patchProjectList(losingApp, workspaceId, {
        value: projectListValue({ order: [project.id] }),
      });
      expect(response.status, await response.clone().text()).toBe(404);
      expect(upsertCheckpointCalls).toBe(1);
    } finally {
      projectListWriteTestHooks.beforeSetUpsert = previousBeforeSetUpsert;
    }
    expect(
      await projectListRowFor(losingMember.user.id, workspaceId),
    ).toBeUndefined();
    expect(await rowsFor(losingMember.user.id)).toHaveLength(
      SETTINGS_MAX_ROWS_PER_PERSON,
    );
    expect(await preferenceAuditCount(losingMember.user.id)).toBe(0);

    const admittedMember = await addLiveWorkspaceMember(workspaceId, "member");
    await grantProjectRole(admittedMember.user.id, project.id, [
      "project:read",
    ]);
    await seedPersonAtCap(admittedMember.user.id, "cap-admitted");
    mockAuthenticatedSession(admittedMember.user);
    const admittedApp = createApp().app;

    const capped = await patchProjectList(admittedApp, workspaceId, {
      value: projectListValue({ order: [project.id] }),
    });
    expect(capped.status, await capped.clone().text()).toBe(422);
    expect(await capped.text()).toContain("settings_limit");
    expect(
      await projectListRowFor(admittedMember.user.id, workspaceId),
    ).toBeUndefined();
    expect(await rowsFor(admittedMember.user.id)).toHaveLength(
      SETTINGS_MAX_ROWS_PER_PERSON,
    );
    expect(await preferenceAuditCount(admittedMember.user.id)).toBe(0);
  });

  it("excludes saved-view pins from the shared 500-row cap in both writers", async () => {
    const seedCapBoundaryRows = async (
      userId: string,
      workspaceId: string,
      prefix: string,
    ) => {
      const personId = await personIdOf(userId);
      await db.insert(schema.userPreferenceTable).values([
        ...Array.from({ length: 499 }, (_, index) => ({
          personId,
          scope: "project",
          scopeId: `${prefix}-${index}`,
          key: "layout",
          value: "board",
        })),
        {
          personId,
          scope: "workspace",
          scopeId: workspaceId,
          key: "pinned_view_ids",
          value: [`${prefix}-saved-view`],
        },
      ]);
      expect(await rowsFor(userId)).toHaveLength(SETTINGS_MAX_ROWS_PER_PERSON);
    };

    const scopedOwner = await createWorkspaceMember({ role: "owner" });
    const scopedWorkspaceId = scopedOwner.workspace.id;
    const { project: scopedProject } = await createProjectFixture({
      workspaceId: scopedWorkspaceId,
      name: "Scoped cap boundary project",
    });
    await grantProjectRole(scopedOwner.user.id, scopedProject.id, [
      "project:read",
    ]);
    await seedCapBoundaryRows(
      scopedOwner.user.id,
      scopedWorkspaceId,
      "scoped-cap",
    );
    mockAuthenticatedSession(scopedOwner.user);
    const scopedApp = createApp().app;
    const scopedValue = projectListValue({ order: [scopedProject.id] });
    const scopedWrite = await patchProjectList(scopedApp, scopedWorkspaceId, {
      value: scopedValue,
    });
    expect(scopedWrite.status, await scopedWrite.clone().text()).toBe(200);
    expect(
      (await projectListRowFor(scopedOwner.user.id, scopedWorkspaceId))?.value,
    ).toEqual(scopedValue);

    const aggregateOwner = await createWorkspaceMember({ role: "owner" });
    const aggregateWorkspaceId = aggregateOwner.workspace.id;
    const { project: aggregateProject } = await createProjectFixture({
      workspaceId: aggregateWorkspaceId,
      name: "Aggregate cap boundary project",
    });
    await grantProjectRole(aggregateOwner.user.id, aggregateProject.id, [
      "work_item:read",
    ]);
    await seedCapBoundaryRows(
      aggregateOwner.user.id,
      aggregateWorkspaceId,
      "aggregate-cap",
    );
    mockAuthenticatedSession(aggregateOwner.user);
    const aggregateApp = createApp().app;

    const aggregateWrite = await patch(aggregateApp, { density: "compact" });
    expect(aggregateWrite.status, await aggregateWrite.clone().text()).toBe(
      200,
    );
    const capped = await patch(aggregateApp, {
      [`layout.${aggregateProject.id}`]: "list",
    });
    expect(capped.status, await capped.clone().text()).toBe(422);
    expect(await capped.text()).toContain("settings_limit");
  });
});
