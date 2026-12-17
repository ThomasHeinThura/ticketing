import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Client } from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { customFieldTable } from "../../apps/api/src/database/migration-schema";
import { apiKeyExtensionTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_NULL_REVISION,
  type ProjectListPreferenceValue,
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
      expect((await getProjectList(app, workspaceId)).status).toBe(404);
      expect((await patchProjectList(app, workspaceId, { value })).status).toBe(
        404,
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

  it("clears null idempotently after workspace membership or project reach is lost", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const workspaceId = owner.workspace.id;
    const membershipLoss = await addLiveWorkspaceMember(workspaceId, "member");
    const reachLoss = await addLiveWorkspaceMember(workspaceId, "member");
    const { project: membershipProject } = await createProjectFixture({
      workspaceId,
      name: "Clear membership project",
    });
    const { project: reachProject } = await createProjectFixture({
      workspaceId,
      name: "Clear reach project",
    });
    await grantProjectRole(membershipLoss.user.id, membershipProject.id, [
      "project:read",
    ]);
    await grantProjectRole(reachLoss.user.id, reachProject.id, [
      "project:read",
    ]);
    const { app } = createApp();

    for (const [member, project] of [
      [membershipLoss, membershipProject],
      [reachLoss, reachProject],
    ] as const) {
      mockAuthenticatedSession(member.user);
      const write = await patchProjectList(app, workspaceId, {
        value: projectListValue({ order: [project.id] }),
      });
      expect(write.status, await write.clone().text()).toBe(200);
    }

    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, membershipLoss.user.id),
        ),
      );
    mockAuthenticatedSession(membershipLoss.user);
    expect((await getProjectList(app, workspaceId)).status).toBe(404);
    expect(
      (
        await patchProjectList(app, workspaceId, {
          value: projectListValue(),
        })
      ).status,
    ).toBe(404);
    const firstMembershipClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(
      firstMembershipClear.status,
      await firstMembershipClear.clone().text(),
    ).toBe(200);
    expect(await firstMembershipClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await preferenceAuditCount(membershipLoss.user.id)).toBe(2);
    const secondMembershipClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(secondMembershipClear.status).toBe(200);
    expect(await preferenceAuditCount(membershipLoss.user.id)).toBe(2);
    expect(
      await projectListRowFor(membershipLoss.user.id, workspaceId),
    ).toBeUndefined();

    await deleteProjectMembership(reachLoss.user.id, reachProject.id);
    mockAuthenticatedSession(reachLoss.user);
    expect(
      (
        await patchProjectList(app, workspaceId, {
          value: projectListValue({ order: [reachProject.id] }),
        })
      ).status,
    ).toBe(404);
    const firstReachClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(firstReachClear.status, await firstReachClear.clone().text()).toBe(
      200,
    );
    expect(await firstReachClear.json()).toEqual({
      value: null,
      revision: PROJECT_LIST_NULL_REVISION,
    });
    expect(await preferenceAuditCount(reachLoss.user.id)).toBe(2);
    const secondReachClear = await patchProjectList(app, workspaceId, {
      value: null,
    });
    expect(secondReachClear.status).toBe(200);
    expect(await preferenceAuditCount(reachLoss.user.id)).toBe(2);
    expect(
      await projectListRowFor(reachLoss.user.id, workspaceId),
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
});
