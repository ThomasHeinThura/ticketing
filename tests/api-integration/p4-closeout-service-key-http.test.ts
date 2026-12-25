/**
 * AK-7 over HTTP: a workspace service key (no person behind it) works on the workspace-level
 * routes whose legacy gates used to answer 401, within its stored capability subset only.
 * It never gains instance authority, project reach, approval rights or a person's identity.
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createServiceApiKey,
  revokeServiceApiKey,
} from "../../apps/api/src/api-key/service";
import db, { schema } from "../../apps/api/src/database";
import {
  apiKeyExtensionTable,
  webhookDeliveryTable,
  webhookTable,
} from "../../apps/api/src/database/schema";
import { transitionPersonLifecycleInTransaction } from "../../apps/api/src/identity/repository";
import { createApp } from "../../apps/api/src/index";
import { lockPendingActionLifecycle } from "../../apps/api/src/pending-action/lifecycle-invalidation";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import { makeTeam } from "./helpers/p4-closeout";

async function world(capabilities: string[]) {
  const owner = await createWorkspaceMember({ role: "owner" });
  const created = await createServiceApiKey(
    { userId: owner.user.id },
    owner.workspace.id,
    { name: "ci-bot", capabilities },
  );
  const other = await createWorkspaceMember({ role: "owner" });
  const { project } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  const team = await makeTeam(owner.workspace.id, []);
  // The key is the only credential on these requests: no session.
  mockAnonymousSession();
  const { app } = createApp();
  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        "x-api-key": created.key,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  return { owner, other, project, team, created, app, call };
}

describe("workspace service key on workspace-level routes", () => {
  beforeEach(async () => resetTestDatabase());

  it("reads its own workspace within its capability subset", async () => {
    const w = await world(["workspace:read"]);
    const own = await w.call(`/api/teams?workspaceId=${w.owner.workspace.id}`);
    expect(own.status, await own.clone().text()).toBe(200);
    const body = (await own.json()) as { id: string }[] | { teams: unknown[] };
    expect(JSON.stringify(body)).toContain(w.team.id);
  });

  it("keeps working against its stored subset after its creator is deactivated", async () => {
    const w = await world(["workspace:read"]);
    const before = await w.call(
      `/api/teams?workspaceId=${w.owner.workspace.id}`,
    );
    expect(before.status, await before.clone().text()).toBe(200);

    const [creator] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, w.owner.user.id));
    if (!creator) throw new Error("Service-key creator person missing");
    await db.transaction(async (tx) => {
      await lockPendingActionLifecycle(tx);
      await transitionPersonLifecycleInTransaction(
        tx,
        creator.id,
        false,
        "end_memberships",
        { kind: "administrative" },
      );
    });

    const after = await w.call(
      `/api/teams?workspaceId=${w.owner.workspace.id}`,
    );
    expect(after.status, await after.clone().text()).toBe(200);
    const [extension] = await db
      .select({
        capabilities: apiKeyExtensionTable.capabilities,
        disabledAt: apiKeyExtensionTable.disabledAt,
      })
      .from(apiKeyExtensionTable)
      .where(eq(apiKeyExtensionTable.apikeyId, w.created.id));
    expect(extension).toMatchObject({ capabilities: ["workspace:read"] });
    expect(extension?.disabledAt).toBeNull();
  });

  it("works the same way on another workspace-addressed family (custom fields)", async () => {
    const w = await world(["workspace:read", "custom_field:manage"]);
    const ws = w.owner.workspace.id;
    expect(
      (await w.call(`/api/custom-field-sections?workspaceId=${ws}`)).status,
    ).toBe(200);
    expect((await w.call(`/api/custom-fields?workspaceId=${ws}`)).status).toBe(
      200,
    );
    const made = await w.call("/api/custom-field-sections", {
      method: "POST",
      body: JSON.stringify({ workspaceId: ws, name: "Bot section" }),
    });
    expect(made.status, await made.clone().text()).toBe(200);
    // Holding manage on custom fields does not open the team write (workspace:manage_settings).
    const team = await w.call("/api/teams", {
      method: "POST",
      body: JSON.stringify({ workspaceId: ws, name: "Nope" }),
    });
    expect(team.status).toBe(403);
    expect(
      (await w.call(`/api/custom-fields?workspaceId=${w.other.workspace.id}`))
        .status,
    ).toBe(403);
  });

  it("refuses another workspace, a capability outside the subset, and every write it was not given", async () => {
    const w = await world(["workspace:read"]);
    const foreign = await w.call(
      `/api/teams?workspaceId=${w.other.workspace.id}`,
    );
    expect(foreign.status).toBe(403);
    // Holds read, not manage_settings: the team write is refused at the gate.
    const write = await w.call("/api/teams", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: w.owner.workspace.id,
        name: "Not allowed",
      }),
    });
    expect(write.status).toBe(403);

    const narrow = await world(["work_item:read"]);
    const noScope = await narrow.call(
      `/api/teams?workspaceId=${narrow.owner.workspace.id}`,
    );
    expect(noScope.status).toBe(403);
  });

  it("holds no project reach, no instance authority and no person routes", async () => {
    const w = await world(["workspace:read", "project:read", "work_item:read"]);
    // No project membership and no sees_all: a project route answers like a missing project.
    const project = await w.call(`/api/projects/${w.project.id}`);
    expect([403, 404]).toContain(project.status);
    // Instance routes and self routes stay refused.
    for (const path of [
      "/api/instance/users",
      "/api/instance/settings",
      "/api/me/api-keys",
      "/api/me/pending-actions",
    ]) {
      const response = await w.call(path);
      expect([401, 403, 404], path).toContain(response.status);
    }
    // A session-only self write is refused for a key.
    const prefs = await w.call("/api/notification-preferences", {
      method: "PUT",
      body: JSON.stringify({ emailEnabled: false }),
    });
    expect([401, 403]).toContain(prefs.status);
  });

  it("never opens a route that is not a capability route of its own workspace", async () => {
    // Holding capabilities is not enough where the route is membership-, self- or session-bound.
    const w = await world([
      "workspace:read",
      "workspace:manage_settings",
      "api_key:manage",
    ]);
    // Membership-gated and person-bound: refused even though the key holds api_key:manage.
    const keys = await w.call(
      `/api/workspaces/${w.owner.workspace.id}/api-keys`,
    );
    expect(keys.status).toBe(403);
    // A self route in the key's own workspace stays closed.
    const self = await w.call(
      `/api/notification-preferences/workspaces/${w.owner.workspace.id}`,
      { method: "DELETE" },
    );
    expect([401, 403]).toContain(self.status);
  });

  it("cannot request or approve a deletion (no person to approve it)", async () => {
    const w = await world(["workspace:read", "workspace:manage_settings"]);
    // Row-addressed routes need project/row reach a service key does not hold: 404, and the
    // deletion is never requested (a pending action would need an approver).
    const response = await w.call(`/api/teams/${w.team.id}`, {
      method: "DELETE",
    });
    expect([403, 404]).toContain(response.status);
    expect(
      await db
        .select({ id: schema.pendingActionTable.id })
        .from(schema.pendingActionTable),
    ).toHaveLength(0);
  });

  it("writes within its subset when the route is addressed by workspace", async () => {
    const w = await world(["workspace:read", "workspace:manage_settings"]);
    const response = await w.call("/api/teams", {
      method: "POST",
      body: JSON.stringify({
        workspaceId: w.owner.workspace.id,
        name: "Made by a bot",
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const rows = await db
      .select({ name: schema.teamTable.name })
      .from(schema.teamTable)
      .where(eq(schema.teamTable.workspaceId, w.owner.workspace.id));
    expect(rows.map((row) => row.name)).toContain("Made by a bot");
    // Attributed to the key, never to a person.
    const [audit] = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "team.created"));
    expect(audit?.actorType).toBe("api_key");
    expect(audit?.apiKeyId).toBeTruthy();
  });

  it("a revoked or unknown key stays 401", async () => {
    const w = await world(["workspace:read"]);
    const bad = await w.call(`/api/teams?workspaceId=${w.owner.workspace.id}`, {
      headers: { "x-api-key": "taskdesk_not_a_real_key" },
    });
    expect(bad.status).toBe(401);
  });
});

const HOOK_URL =
  "https://example.test/hook/path-token?token=query-token#fragment-token";
const RECEIVER_MARKER = "receiver-private-marker";
const NEW_SECRET = "whsec_integration_secret_0000000";

async function webhookWorld() {
  const w = await world(["webhook:manage"]);
  const [creator] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, w.owner.user.id));
  if (!creator) throw new Error("Service-key creator person missing");
  const hookValues = {
    url: HOOK_URL,
    secret: "test-secret",
    events: ["work_item.created"],
    createdBy: creator.id,
  };
  const [hook, foreignHook] = await db
    .insert(webhookTable)
    .values([
      {
        ...hookValues,
        workspaceId: w.owner.workspace.id,
        name: "History hook",
      },
      {
        ...hookValues,
        workspaceId: w.other.workspace.id,
        name: "Other hook",
      },
    ])
    .returning();
  if (!hook || !foreignHook) throw new Error("Webhook missing");
  const delivery = {
    webhookId: hook.id,
    workspaceId: w.owner.workspace.id,
    eventKind: "work_item.created",
    state: "delivered",
  };
  const deliveries = await db
    .insert(webhookDeliveryTable)
    .values([
      {
        ...delivery,
        eventId: "evt_project",
        source: "event",
        projectId: w.project.id,
        requestBody: { private: "project" },
        responseBody: "project response",
      },
      {
        ...delivery,
        eventId: "evt_workspace",
        source: "event",
        requestBody: { private: "workspace" },
        responseBody: "workspace response",
      },
      {
        ...delivery,
        eventId: "evt_test",
        eventKind: "webhook.test",
        source: "test",
        requestBody: { synthetic: true },
        responseBody: RECEIVER_MARKER,
      },
      {
        ...delivery,
        eventId: "evt_automation",
        eventKind: "work_item.updated",
        source: "automation",
        projectId: w.project.id,
        requestBody: { private: "automation" },
        responseBody: "automation response",
      },
    ])
    .returning();
  const header = { "x-workspace-id": w.owner.workspace.id };
  return {
    ...w,
    creator,
    hook,
    foreignHook,
    deliveries,
    header,
    list: () => w.call("/api/webhooks", { headers: header }),
    history: () => w.call(`/api/webhooks/${hook.id}/deliveries`),
  };
}

type DeliveryBody = {
  data: {
    eventId: string;
    eventKind: string;
    source: string;
    requestBody: unknown;
    responseBody: string | null;
    bodyRedacted: boolean;
  }[];
};

async function deliveriesByEvent(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  const { data } = (await response.json()) as DeliveryBody;
  expect(data).toHaveLength(4);
  return Object.fromEntries(data.map((row) => [row.eventId, row]));
}

describe("webhook history for workspace service keys", () => {
  beforeEach(async () => resetTestDatabase());

  it("withholds event bodies, receiver replies and destination tokens from a service key only", async () => {
    const w = await webhookWorld();
    const redacted = {
      bodyRedacted: true,
      requestBody: null,
      responseBody: null,
    };

    const list = await w.list();
    expect(list.status, await list.clone().text()).toBe(200);
    const listText = await list.text();
    expect(listText).not.toContain("-token");
    expect(listText).not.toContain("test-secret");
    expect(JSON.parse(listText).data).toMatchObject([
      { id: w.hook.id, url: "https://example.test" },
    ]);

    const history = await w.history();
    expect(await history.clone().text()).not.toContain(RECEIVER_MARKER);
    const rows = await deliveriesByEvent(history);
    expect(rows.evt_project).toMatchObject(redacted);
    expect(rows.evt_workspace).toMatchObject(redacted);
    expect(rows.evt_automation).toMatchObject({
      ...redacted,
      source: "event",
      eventKind: "work_item.updated",
    });
    expect(rows.evt_test).toMatchObject({
      source: "test",
      bodyRedacted: true,
      requestBody: { synthetic: true },
      responseBody: null,
    });

    mockAuthenticatedSession(w.owner.user);
    const session = (path: string) =>
      w.app.request(path, { headers: w.header });
    const sessionList = await session("/api/webhooks");
    expect(sessionList.status, await sessionList.clone().text()).toBe(200);
    expect(await sessionList.json()).toMatchObject({
      data: [{ id: w.hook.id, url: HOOK_URL }],
    });
    const sessionRows = await deliveriesByEvent(
      await session(`/api/webhooks/${w.hook.id}/deliveries`),
    );
    expect(sessionRows.evt_test).toMatchObject({
      bodyRedacted: false,
      requestBody: { synthetic: true },
      responseBody: RECEIVER_MARKER,
    });
  });

  it("enforces workspace, header and capability, and masks a foreign webhook as missing", async () => {
    const w = await webhookWorld();
    const own = w.owner.workspace.id;
    const other = w.other.workspace.id;

    const foreign = await w.call(
      `/api/webhooks/${w.foreignHook.id}/deliveries`,
    );
    const missing = await w.call("/api/webhooks/no-such-webhook/deliveries");
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await foreign.text()).toBe(await missing.text());

    const listStatus = async (headers: Record<string, string>) =>
      (await w.call("/api/webhooks", { headers })).status;
    expect(await listStatus({})).toBe(400);
    expect(await listStatus({ "x-workspace-id": "  " })).toBe(400);
    expect(await listStatus({ "x-workspace-id": other })).toBe(403);
    expect(await listStatus({ "x-workspace-id": `${own},${other}` })).toBe(403);
    const duplicated = await w.app.request("/api/webhooks", {
      headers: [
        ["x-api-key", w.created.key],
        ["x-workspace-id", own],
        ["x-workspace-id", own],
      ],
    });
    expect(duplicated.status).toBe(403);

    const narrow = await createServiceApiKey({ userId: w.owner.user.id }, own, {
      name: "narrow",
      capabilities: ["workspace:read"],
    });
    const narrowHeader = { ...w.header, "x-api-key": narrow.key };
    expect(await listStatus(narrowHeader)).toBe(403);
    expect(
      (
        await w.call(`/api/webhooks/${w.hook.id}/deliveries`, {
          headers: narrowHeader,
        })
      ).status,
    ).toBe(403);
  });

  it("refuses every write before and after creator deactivation, and revocation closes both reads", async () => {
    const w = await webhookWorld();
    const hookPath = `/api/webhooks/${w.hook.id}`;
    const mutations = [
      {
        method: "POST",
        path: "/api/webhooks",
        body: {
          name: "Bot hook",
          url: "https://example.test/new",
          secret: NEW_SECRET,
          events: ["work_item.created"],
        },
        status: 403,
        message: "session_required",
      },
      {
        method: "PATCH",
        path: hookPath,
        body: { name: "Renamed" },
        status: 403,
        message: "session_required",
      },
      {
        method: "DELETE",
        path: hookPath,
        status: 403,
        message: "session_required",
      },
      {
        method: "POST",
        path: `${hookPath}/rotate-secret`,
        body: { secret: NEW_SECRET },
        status: 403,
        message: "session_required",
      },
      {
        method: "POST",
        path: `${hookPath}/test`,
        status: 404,
        message: "Webhook not found",
      },
      {
        method: "POST",
        path: `/api/webhooks/deliveries/${w.deliveries[0]?.id}/redeliver`,
        status: 404,
        message: "Delivery not found",
      },
    ];
    const expectWritesRefused = async () => {
      for (const { method, path, body, status, message } of mutations) {
        const response = await w.call(path, {
          method,
          headers: w.header,
          body: body && JSON.stringify(body),
        });
        expect(response.status, `${method} ${path}`).toBe(status);
        expect(await response.text(), `${method} ${path}`).toContain(message);
      }
      expect(await db.select().from(webhookDeliveryTable)).toHaveLength(4);
      expect(await db.select().from(webhookTable)).toHaveLength(2);
      expect(await db.select().from(schema.pendingActionTable)).toHaveLength(0);
      const [hook] = await db
        .select()
        .from(webhookTable)
        .where(eq(webhookTable.id, w.hook.id));
      expect(hook).toMatchObject({
        name: "History hook",
        url: HOOK_URL,
        secret: "test-secret",
      });
    };

    expect((await w.list()).status).toBe(200);
    expect((await w.history()).status).toBe(200);
    await expectWritesRefused();
    await db.transaction(async (tx) => {
      await lockPendingActionLifecycle(tx);
      await transitionPersonLifecycleInTransaction(
        tx,
        w.creator.id,
        false,
        "end_memberships",
        { kind: "administrative" },
      );
    });
    await expectWritesRefused();
    expect((await w.list()).status).toBe(200);
    expect((await w.history()).status).toBe(200);

    await revokeServiceApiKey(
      { userId: w.owner.user.id },
      w.owner.workspace.id,
      w.created.id,
    );
    expect((await w.list()).status).toBe(401);
    expect((await w.history()).status).toBe(401);
  });
});
