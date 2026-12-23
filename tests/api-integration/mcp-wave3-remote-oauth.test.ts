import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPersonalApiKey,
  createServiceApiKey,
} from "../../apps/api/src/api-key/service";
import { getConfiguredCustomerOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { idempotencyKeyTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { makeInProcessFetch } from "../../apps/api/src/mcp-oauth/in-process-fetch";
import { revokeGrant } from "../../apps/api/src/mcp-oauth/revoke";
import { CURRENT_MCP_TOOL_CATALOG_VERSION } from "../../apps/api/src/mcp-oauth/tool-catalog";
import { markMcpTransport } from "../../apps/api/src/mcp-oauth/transport-principal";
import * as idempotencyRepository from "../../apps/api/src/middleware/idempotency.repository";
import { requireSessionOnly } from "../../apps/api/src/utils/require-session-only";
import * as invitationEmailModule from "../../apps/api/src/utils/send-workspace-invitation-email";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  callTool,
  connect,
  enableRemoteMcp,
  listToolNames,
  toolJson,
} from "./helpers/mcp-remote";
import {
  type OrganisationWorld,
  organisationWorld,
} from "./helpers/workspace-organisation-world";

const REMOTE_CAPABILITIES = [
  "workspace:read",
  "workspace:manage_settings",
  "workspace:manage_members",
  "member:invite",
  "organisation:manage",
  "sla_policy:read",
  "sla_policy:manage",
  "project:create",
] as const;

const WAVE3_TOOLS = [
  "list_service_calendars",
  "get_service_calendar",
  "create_service_calendar",
  "update_service_calendar",
  "delete_service_calendar",
  "list_sla_policies",
  "get_sla_policy",
  "create_sla_policy",
  "update_sla_policy",
  "publish_sla_policy",
  "list_teams",
  "get_team",
  "create_team",
  "update_team",
  "delete_team",
  "add_team_member",
  "remove_team_member",
  "list_workspace_labels",
  "list_project_organisations",
  "get_workspace_project_settings",
  "update_workspace_project_settings",
  "add_workspace_member",
  "invite_workspace_member",
  "create_customer_organisation",
  "update_customer_organisation",
] as const;

type App = ReturnType<typeof createApp>["app"];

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

async function connectManager(
  app: App,
  w: OrganisationWorld,
  capabilities: readonly string[] = REMOTE_CAPABILITIES,
) {
  return connect(app, await personOf(w.manager.id), [...capabilities]);
}

async function grantPrincipal(grantId: string) {
  const [grant] = await db
    .select({
      apiKeyId: schema.oauthGrantTable.apiKeyId,
      clientId: schema.oauthGrantTable.clientId,
    })
    .from(schema.oauthGrantTable)
    .where(eq(schema.oauthGrantTable.id, grantId));
  if (!grant) throw new Error("OAuth grant missing");
  return grant;
}

async function directApiForGrant(app: App, grantId: string) {
  const grant = await grantPrincipal(grantId);
  return makeInProcessFetch(app, {
    keyId: grant.apiKeyId,
    grantId,
    clientId: grant.clientId,
    clientIp: "127.0.0.1",
  });
}

async function seedCalendar(workspaceId: string, key: string) {
  const [calendar] = await db
    .insert(schema.serviceCalendarTable)
    .values({
      workspaceId,
      name: `Calendar ${key}`,
      key,
      timezone: "UTC",
      windows: { mon: [{ from: 540, to: 1020 }] },
      holidays: [],
    })
    .returning();
  if (!calendar) throw new Error("calendar fixture missing");
  return calendar;
}

async function projectSettingsVersion(workspaceId: string) {
  const [workspace] = await db
    .select({ version: schema.workspaceTable.projectSettingsVersion })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId));
  if (!workspace) throw new Error("workspace missing");
  return workspace.version;
}

function jsonHeaders(idempotencyKey?: string) {
  return {
    "content-type": "application/json",
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  };
}

async function remoteRequest(
  app: App,
  grantId: string,
  input: {
    method: string;
    path: string;
    body?: unknown;
    idempotencyKey?: string;
    ifMatch?: string;
    requestId?: string;
  },
) {
  const direct = await directApiForGrant(app, grantId);
  return direct(`http://taskdesk.test${input.path}`, {
    method: input.method,
    headers: {
      ...jsonHeaders(input.idempotencyKey),
      ...(input.ifMatch === undefined ? {} : { "if-match": input.ifMatch }),
      ...(input.requestId === undefined
        ? {}
        : { "x-request-id": input.requestId }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

async function browserRequest(
  app: App,
  w: OrganisationWorld,
  input: {
    method: string;
    path: string;
    body?: unknown;
    idempotencyKey?: string;
  },
) {
  mockAuthenticatedSession(w.manager);
  return app.request(input.path, {
    method: input.method,
    headers: jsonHeaders(input.idempotencyKey),
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

async function transportRequestOnHost(
  app: App,
  grantId: string,
  input: {
    method: string;
    path: string;
    body?: unknown;
    idempotencyKey?: string;
  },
  origin: string,
) {
  const grant = await grantPrincipal(grantId);
  const host = new URL(origin).host;
  return app.fetch(
    new Request(`${origin}${input.path}`, {
      method: input.method,
      headers: { ...jsonHeaders(input.idempotencyKey), host },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    }),
    markMcpTransport({
      keyId: grant.apiKeyId,
      grantId,
      clientId: grant.clientId,
      clientIp: "127.0.0.1",
    }),
  );
}

async function directKeyRequest(
  app: App,
  key: string,
  input: {
    method: string;
    path: string;
    body?: unknown;
    idempotencyKey?: string;
  },
) {
  mockAnonymousSession();
  return app.request(input.path, {
    method: input.method,
    headers: {
      authorization: `Bearer ${key}`,
      ...jsonHeaders(input.idempotencyKey),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

async function countRows(input: {
  action?: string;
  entityId?: string;
  organisationKey?: string;
}) {
  if (input.organisationKey !== undefined) {
    const rows = await db
      .select({ id: schema.organisationTable.id })
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.key, input.organisationKey));
    return rows.length;
  }
  const rows = await db
    .select({ id: schema.auditLogTable.id })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.action, input.action ?? ""),
        eq(schema.auditLogTable.entityId, input.entityId ?? ""),
      ),
    );
  return rows.length;
}

function addMemberInput(targetUserId: string) {
  return { userId: targetUserId, role: "member" };
}

async function postMemberDirect(
  app: App,
  grantId: string,
  workspaceId: string,
  targetUserId: string,
  key = `member-negative-${randomUUID()}`,
) {
  return remoteRequest(app, grantId, {
    method: "POST",
    path: `/api/workspace/${workspaceId}/members`,
    idempotencyKey: key,
    body: addMemberInput(targetUserId),
  });
}

async function memberTarget() {
  const target = await createWorkspaceMember({ role: "viewer" });
  return target.user;
}

async function expectAuditActor(input: {
  action: string;
  entityId: string;
  actorType: "person" | "api_key";
  actorId: string;
  apiKeyId?: string | null;
  workspaceId: string;
  traceId?: boolean;
}) {
  const rows = await db
    .select()
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.action, input.action),
        eq(schema.auditLogTable.entityId, input.entityId),
      ),
    );
  const row = rows.at(-1);
  expect(row, input.action).toMatchObject({
    actorType: input.actorType,
    actorId: input.actorId,
    apiKeyId: input.apiKeyId ?? null,
    workspaceId: input.workspaceId,
  });
  if (input.traceId === true) {
    expect(row?.traceId, input.action).toEqual(expect.any(String));
  }
}

async function runSixPositiveWrites(channel: "browser" | "remote") {
  const w = await organisationWorld();
  const { app } = createApp();
  const token = channel === "remote" ? await connectManager(app, w) : null;
  const keyId = token ? (await grantPrincipal(token.grantId)).apiKeyId : null;
  const call = (input: {
    method: string;
    path: string;
    body?: unknown;
    idempotencyKey?: string;
  }) =>
    channel === "remote" && token
      ? remoteRequest(app, token.grantId, input)
      : browserRequest(app, w, input);
  const suffix = randomUUID().slice(0, 8);

  const settingsPath = `/api/workspace/${w.workspaceId}/project-settings`;
  const read = await call({ method: "GET", path: settingsPath });
  expect(
    read.status,
    `${channel} settings read: ${await read.clone().text()}`,
  ).toBe(200);

  const calendar = await seedCalendar(w.workspaceId, `cal-${suffix}`);
  const patchSettings = await call({
    method: "PATCH",
    path: settingsPath,
    idempotencyKey: `${channel}-settings-${suffix}`,
    body: {
      expectedVersion: await projectSettingsVersion(w.workspaceId),
      defaultServiceCalendarId: calendar.id,
    },
  });
  expect(
    patchSettings.status,
    `${channel} settings write: ${await patchSettings.clone().text()}`,
  ).toBe(200);

  const target = await memberTarget();
  const addMember = await call({
    method: "POST",
    path: `/api/workspace/${w.workspaceId}/members`,
    idempotencyKey: `${channel}-member-${suffix}`,
    body: { userId: target.id, role: "member" },
  });
  expect(
    addMember.status,
    `${channel} member add: ${await addMember.clone().text()}`,
  ).toBe(200);

  const inviteEmail = `invite-${channel}-${suffix}@example.test`;
  const invite = await call({
    method: "POST",
    path: `/api/workspace/${w.workspaceId}/invitations`,
    idempotencyKey: `${channel}-invite-${suffix}`,
    body: {
      email: inviteEmail,
      role: "member",
    },
  });
  expect(
    invite.status,
    `${channel} invite: ${await invite.clone().text()}`,
  ).toBe(channel === "remote" ? 201 : 200);
  const inviteBody = (await invite.json()) as Record<string, unknown>;
  let invited: { id: string };
  if (channel === "remote") {
    expect("id" in inviteBody).toBe(false);
    expect("link" in inviteBody).toBe(false);
    const [storedInvite] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, inviteEmail),
        ),
      );
    expect(storedInvite?.id).toEqual(expect.any(String));
    if (!storedInvite) throw new Error("Expected stored invitation");
    invited = { id: storedInvite.id };
  } else {
    expect(inviteBody.id).toEqual(expect.any(String));
    invited = { id: inviteBody.id as string };
  }

  const createOrgInput = {
    method: "POST",
    path: `/api/workspace/${w.workspaceId}/customer-organisations`,
    idempotencyKey: `${channel}-org-create-${suffix}`,
    body: {
      name: `Remote Customer ${suffix}`,
      key: `remote-${suffix}`,
      defaultCustomerVisibility: "organisation",
    },
  };
  const createOrg =
    channel === "remote" && token
      ? await remoteRequest(app, token.grantId, createOrgInput)
      : await call(createOrgInput);
  expect(
    createOrg.status,
    `${channel} org create: ${await createOrg.clone().text()}`,
  ).toBe(201);
  const organisation = (
    (await createOrg.json()) as {
      data: { id: string; profileEtag: string };
    }
  ).data;

  const patchOrgInput = {
    method: "PATCH",
    path: `/api/workspace/${w.workspaceId}/customer-organisations/${organisation.id}`,
    idempotencyKey: `${channel}-org-patch-${suffix}`,
    body: {
      expectedProfileEtag: organisation.profileEtag,
      name: `Remote Customer ${suffix} Renamed`,
    },
  };
  const patchOrg =
    channel === "remote" && token
      ? await remoteRequest(app, token.grantId, patchOrgInput)
      : await call(patchOrgInput);
  expect(
    patchOrg.status,
    `${channel} org patch: ${await patchOrg.clone().text()}`,
  ).toBe(200);
  if (channel === "remote") {
    const createdAudit = await db
      .select({ traceId: schema.auditLogTable.traceId })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.action, "organisation.created"),
          eq(schema.auditLogTable.entityId, organisation.id),
        ),
      );
    const updatedAudit = await db
      .select({ traceId: schema.auditLogTable.traceId })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.action, "organisation.updated"),
          eq(schema.auditLogTable.entityId, organisation.id),
        ),
      );
    expect(createdAudit.at(-1)?.traceId).toBe(
      createOrg.headers.get("x-taskdesk-request-id"),
    );
    expect(updatedAudit.at(-1)?.traceId).toBe(
      patchOrg.headers.get("x-taskdesk-request-id"),
    );
  }

  return {
    w,
    app,
    token,
    keyId,
    target,
    invited,
    organisation,
    async expectAudits(actorType: "person" | "api_key") {
      await expectAuditActor({
        action: "workspace.project_settings_updated",
        entityId: this.w.workspaceId,
        actorType,
        actorId: this.w.manager.id,
        apiKeyId: actorType === "api_key" ? keyId : null,
        workspaceId: this.w.workspaceId,
        traceId: true,
      });
      await expectAuditActor({
        action: "membership.changed",
        entityId: target.id,
        actorType,
        actorId: this.w.manager.id,
        apiKeyId: actorType === "api_key" ? keyId : null,
        workspaceId: this.w.workspaceId,
        traceId: true,
      });
      await expectAuditActor({
        action: "invitation.sent",
        entityId: invited.id,
        actorType,
        actorId: this.w.manager.id,
        apiKeyId: actorType === "api_key" ? keyId : null,
        workspaceId: this.w.workspaceId,
        traceId: true,
      });
      for (const action of ["organisation.created", "organisation.updated"]) {
        await expectAuditActor({
          action,
          entityId: organisation.id,
          actorType,
          actorId: this.w.manager.id,
          apiKeyId: actorType === "api_key" ? keyId : null,
          workspaceId: this.w.workspaceId,
          traceId: true,
        });
      }
    },
  };
}

describe("Wave 3 remote OAuth MCP session exception", () => {
  it("allows a browser session through all six reviewed routes with person audit rows", async () => {
    const result = await runSixPositiveWrites("browser");
    await result.expectAudits("person");
  });

  it("allows a scoped remote OAuth MCP transport through all six routes with api_key audit rows", async () => {
    const result = await runSixPositiveWrites("remote");
    expect(result.keyId).toEqual(expect.any(String));
    await result.expectAudits("api_key");
  });

  it("refuses every non-approved credential kind before the member-add route", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const target = await memberTarget();
    const path = `/api/workspace/${w.workspaceId}/members`;
    const body = addMemberInput(target.id);
    const expectForbidden = async (response: Response, label: string) => {
      expect(
        response.status,
        `${label}: ${await response.clone().text()}`,
      ).toBe(403);
    };
    const expectSessionDenied = async (response: Response, label: string) => {
      await expectForbidden(response, label);
      expect(await response.text(), label).toContain("session_required");
    };

    mockAuthenticatedSession(w.manager, { impersonatedBy: "instance-admin" });
    await expectForbidden(
      await app.request(path, {
        method: "POST",
        headers: jsonHeaders(`impersonated-${randomUUID()}`),
        body: JSON.stringify(body),
      }),
      "impersonation",
    );

    const keyInput = {
      name: "wave3-negative",
      capabilities: [...REMOTE_CAPABILITIES],
    };
    const restKey = await createPersonalApiKey(
      { userId: w.manager.id },
      { ...keyInput, isMcp: false },
    );
    await expectSessionDenied(
      await directKeyRequest(app, restKey.key, {
        method: "POST",
        path,
        idempotencyKey: `rest-${randomUUID()}`,
        body,
      }),
      "ordinary REST key",
    );

    const stdioKey = await createPersonalApiKey(
      { userId: w.manager.id },
      { ...keyInput, name: "wave3-negative-stdio", isMcp: true },
    );
    await expectSessionDenied(
      await directKeyRequest(app, stdioKey.key, {
        method: "POST",
        path,
        idempotencyKey: `stdio-${randomUUID()}`,
        body,
      }),
      "stdio MCP key without transport principal",
    );

    const serviceKey = await createServiceApiKey(
      { userId: w.owner.user.id },
      w.workspaceId,
      {
        name: "wave3-negative-service",
        capabilities: ["workspace:manage_members"],
      },
    );
    await expectSessionDenied(
      await directKeyRequest(app, serviceKey.key, {
        method: "POST",
        path,
        idempotencyKey: `service-${randomUUID()}`,
        body,
      }),
      "service key",
    );

    const token = await connectManager(app, w);
    const portalHostResponse = await transportRequestOnHost(
      app,
      token.grantId,
      {
        method: "POST",
        path,
        idempotencyKey: `portal-${randomUUID()}`,
        body,
      },
      getConfiguredCustomerOrigin(),
    );
    // Host routing masks every agent-only API path on the portal host before route middleware.
    // The exact session_required boundary is pinned in the focused middleware test below.
    expect(
      portalHostResponse.status,
      await portalHostResponse.clone().text(),
    ).toBe(404);

    const missingScope = await connectManager(
      app,
      w,
      REMOTE_CAPABILITIES.filter(
        (capability) => capability !== "workspace:manage_members",
      ),
    );
    const scopedOut = await postMemberDirect(
      app,
      missingScope.grantId,
      w.workspaceId,
      target.id,
    );
    expect(scopedOut.status, await scopedOut.clone().text()).toBe(403);
    expect(await scopedOut.text()).not.toContain("session_required");

    const revoked = await connectManager(app, w);
    await revokeGrant(revoked.grantId, "user");
    expect(
      (await postMemberDirect(app, revoked.grantId, w.workspaceId, target.id))
        .status,
    ).toBe(401);

    const lostReach = await connectManager(app, w);
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const denied = await postMemberDirect(
      app,
      lostReach.grantId,
      w.workspaceId,
      target.id,
    );
    expect(denied.status, await denied.clone().text()).toBe(403);
    expect(
      await db
        .select({ userId: schema.workspaceUserTable.userId })
        .from(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
            eq(schema.workspaceUserTable.userId, target.id),
          ),
        ),
    ).toEqual([]);
  });

  it("refuses the remote transport on the customer portal host at the session middleware", async () => {
    const host = new URL(getConfiguredCustomerOrigin()).host;
    const probe = new Hono<{
      Variables: {
        apiKey: { id: string; isMcp: boolean; service: boolean };
      };
    }>();
    probe.use(
      "/probe",
      async (c, next) => {
        c.set("apiKey", { id: "key-remote", isMcp: true, service: false });
        await next();
      },
      requireSessionOnly({ allowRemoteMcpOAuth: true }),
    );
    probe.get("/probe", (c) => c.json({ ok: true }));
    const response = await probe.fetch(
      new Request(`http://${host}/probe`, { headers: { host } }),
      markMcpTransport({
        keyId: "key-remote",
        grantId: "grant-remote",
        clientId: "client-remote",
        clientIp: "127.0.0.1",
      }),
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.text()).toContain("session_required");
  });

  it("keeps the adjacent administration routes browser-session-only at runtime", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const probes = [
      {
        method: "DELETE",
        path: `/api/workspace/${w.workspaceId}/members/${target.id}`,
      },
      {
        method: "PATCH",
        path: `/api/workspace/${w.workspaceId}/members/${target.id}/role`,
        body: { role: "member" },
      },
      {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/invitations/invitation-never/copy-link`,
      },
      {
        method: "GET",
        path: `/api/workspace/${w.workspaceId}/customer-organisations/manage`,
      },
      {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/customer-organisations/org-never/suspend`,
        body: { expectedProfileEtag: "etag" },
      },
      {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/customer-organisations/org-never/unsuspend`,
        body: { expectedProfileEtag: "etag" },
      },
      { method: "GET", path: `/api/workspace/${w.workspaceId}/roles` },
      {
        method: "GET",
        path: `/api/workspace/${w.workspaceId}/state-templates`,
      },
    ] as const;
    for (const probe of probes) {
      const response = await remoteRequest(app, token.grantId, {
        method: probe.method,
        path: probe.path,
        idempotencyKey: `adjacent-${randomUUID()}`,
        ...("body" in probe ? { body: probe.body } : {}),
      });
      expect(
        response.status,
        `${probe.method} ${probe.path}: ${await response.clone().text()}`,
      ).toBe(403);
    }
  });

  it("denies a cross-workspace customer organisation id", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const suffix = randomUUID().slice(0, 8);
    const [foreignOrganisation] = await db
      .insert(schema.organisationTable)
      .values({
        id: `org-cross-${suffix}`,
        key: `cross-${suffix}`,
        name: "Foreign customer",
        isInternal: false,
        portalAccess: false,
        createdByWorkspaceId: w.foreignWorkspaceId,
      })
      .returning();
    if (!foreignOrganisation) throw new Error("foreign organisation missing");
    const response = await remoteRequest(app, token.grantId, {
      method: "PATCH",
      path: `/api/workspace/${w.workspaceId}/customer-organisations/${foreignOrganisation.id}`,
      idempotencyKey: `cross-org-${suffix}`,
      body: { expectedProfileEtag: "not-the-etag", name: "Must not change" },
    });
    expect(response.status, await response.clone().text()).toBe(404);
    const [stored] = await db
      .select({ name: schema.organisationTable.name })
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, foreignOrganisation.id));
    expect(stored?.name).toBe("Foreign customer");
    expect(
      await countRows({
        action: "organisation.updated",
        entityId: foreignOrganisation.id,
      }),
    ).toBe(0);
  });

  it("keeps Wave 3 tools behind consent catalog v8 and live key capabilities", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const prior = await connectManager(app, w);
    await db
      .update(schema.oauthGrantTable)
      .set({ toolCatalogVersion: 7 })
      .where(eq(schema.oauthGrantTable.id, prior.grantId));

    const priorNames = await listToolNames(app, prior.access_token);
    for (const tool of WAVE3_TOOLS) expect(priorNames).not.toContain(tool);
    const denied = await callTool(
      app,
      prior.access_token,
      "list_service_calendars",
      { workspaceId: w.workspaceId },
    );
    expect(JSON.stringify(denied)).toMatch(/not found|unknown tool/i);

    const current = await connectManager(app, w);
    const [grant] = await db
      .select({ toolCatalogVersion: schema.oauthGrantTable.toolCatalogVersion })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, current.grantId));
    expect(grant?.toolCatalogVersion).toBe(CURRENT_MCP_TOOL_CATALOG_VERSION);
    const names = await listToolNames(app, current.access_token);
    for (const tool of WAVE3_TOOLS) expect(names).toContain(tool);
    expect(names).not.toContain("delete_sla_policy");

    const readOnly = await connectManager(app, w, [
      "workspace:read",
      "sla_policy:read",
    ]);
    const readOnlyNames = await listToolNames(app, readOnly.access_token);
    for (const tool of [
      "list_service_calendars",
      "get_service_calendar",
      "list_sla_policies",
      "get_sla_policy",
      "list_teams",
      "get_team",
      "list_workspace_labels",
    ])
      expect(readOnlyNames).toContain(tool);
    for (const tool of [
      "create_service_calendar",
      "update_service_calendar",
      "delete_service_calendar",
      "create_sla_policy",
      "update_sla_policy",
      "publish_sla_policy",
      "create_team",
      "update_team",
      "delete_team",
      "add_team_member",
      "remove_team_member",
      "list_project_organisations",
      "get_workspace_project_settings",
      "update_workspace_project_settings",
      "add_workspace_member",
      "invite_workspace_member",
      "create_customer_organisation",
      "update_customer_organisation",
    ])
      expect(readOnlyNames).not.toContain(tool);
  });

  it("runs every Wave 3 tool end to end through the remote OAuth transport", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const suffix = randomUUID().slice(0, 8);
    const callWave = async (name: string, args: Record<string, unknown>) => {
      const response = await callTool(app, token.access_token, name, args);
      expect(
        response.result?.isError,
        `${name}: ${JSON.stringify(response)}`,
      ).not.toBe(true);
      return toolJson(response.result) as never;
    };

    const windows = { mon: [{ from: 540, to: 1020 }] };
    const calendar = (await callWave("create_service_calendar", {
      idempotencyKey: `wave3-cal-create-${suffix}`,
      workspaceId: w.workspaceId,
      name: `Wave calendar ${suffix}`,
      key: `wave-cal-${suffix}`,
      timezone: "UTC",
      windows,
      holidays: [],
    })) as { id: string; version: number; name: string };
    expect(calendar.id).toEqual(expect.any(String));
    const calendarList = (await callWave("list_service_calendars", {
      workspaceId: w.workspaceId,
    })) as { data: Array<{ id: string }> };
    expect(calendarList.data.map((row) => row.id)).toContain(calendar.id);
    const calendarDetail = (await callWave("get_service_calendar", {
      serviceCalendarId: calendar.id,
    })) as { id: string; version: number };
    expect(calendarDetail.id).toBe(calendar.id);
    const updatedCalendar = (await callWave("update_service_calendar", {
      idempotencyKey: `wave3-cal-update-${suffix}`,
      serviceCalendarId: calendar.id,
      expectedVersion: calendarDetail.version,
      changes: { name: `Wave calendar ${suffix} updated` },
    })) as { name: string; version: number };
    expect(updatedCalendar.name).toContain("updated");
    const calendarRevisionKey = `wave3-cal-revision-${suffix}`;
    const calendarRevisionInput = {
      method: "PATCH",
      path: `/api/service-calendars/${calendar.id}`,
      idempotencyKey: calendarRevisionKey,
      body: { timezone: "UTC" },
      ifMatch: `"${updatedCalendar.version}"`,
    };
    const calendarRevisionFirst = await remoteRequest(
      app,
      token.grantId,
      calendarRevisionInput,
    );
    expect(calendarRevisionFirst.status).toBe(200);
    const calendarRevisionReplay = await remoteRequest(
      app,
      token.grantId,
      calendarRevisionInput,
    );
    expect(calendarRevisionReplay.status).toBe(200);
    expect(calendarRevisionReplay.headers.get("idempotent-replayed")).toBe(
      "true",
    );
    for (const ifMatch of [`"${updatedCalendar.version + 1}"`, undefined]) {
      const mismatch = await remoteRequest(app, token.grantId, {
        ...calendarRevisionInput,
        ifMatch,
      });
      expect(mismatch.status).toBe(422);
      expect(await mismatch.text()).toContain("idempotency_key_reused");
    }
    const calendarDelete = (await callWave("delete_service_calendar", {
      idempotencyKey: `wave3-cal-delete-${suffix}`,
      serviceCalendarId: calendar.id,
    })) as { status: string; pendingActionId: string };
    expect(calendarDelete.status).toBe("pending_human_approval");
    expect(calendarDelete.pendingActionId).toEqual(expect.any(String));

    const [workItemType] = await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: w.workspaceId,
        key: `wave-type-${suffix}`,
        name: "Incident",
        category: "service",
      })
      .returning();
    if (!workItemType) throw new Error("work item type fixture missing");
    const goals = (["first_response", "resolution"] as const).flatMap(
      (metric) =>
        (["low", "medium", "high", "urgent"] as const).map(
          (priority, index) => ({
            metric,
            workItemTypeId: workItemType.id,
            priority,
            targetMinutes: 60 + index * 60,
          }),
        ),
    );
    const policy = (await callWave("create_sla_policy", {
      idempotencyKey: `wave3-policy-create-${suffix}`,
      workspaceId: w.workspaceId,
      name: `Wave policy ${suffix}`,
      key: `wave-policy-${suffix}`,
      calendarId: calendar.id,
      atRiskThresholdPct: 75,
      goals,
    })) as { id: string; version: number };
    const policyList = (await callWave("list_sla_policies", {
      workspaceId: w.workspaceId,
    })) as { data: Array<{ id: string }> };
    expect(policyList.data.map((row) => row.id)).toContain(policy.id);
    const policyDetail = (await callWave("get_sla_policy", {
      slaPolicyId: policy.id,
    })) as { id: string; version: number };
    expect(policyDetail.id).toBe(policy.id);
    const updatedPolicy = (await callWave("update_sla_policy", {
      idempotencyKey: `wave3-policy-update-${suffix}`,
      slaPolicyId: policy.id,
      expectedVersion: policyDetail.version,
      changes: { description: "Wave 3 integration coverage" },
    })) as { version: number; description: string | null };
    expect(updatedPolicy.description).toBe("Wave 3 integration coverage");
    const publishedPolicy = (await callWave("publish_sla_policy", {
      idempotencyKey: `wave3-policy-publish-${suffix}`,
      slaPolicyId: policy.id,
      expectedVersion: updatedPolicy.version,
    })) as { activeVersion: { id: string } | null };
    expect(publishedPolicy.activeVersion?.id).toEqual(expect.any(String));

    const team = (await callWave("create_team", {
      idempotencyKey: `wave3-team-create-${suffix}`,
      workspaceId: w.workspaceId,
      name: `Wave team ${suffix}`,
      capacityDaysPerWeek: 4,
    })) as { id: string; name: string };
    const teamList = (await callWave("list_teams", {
      workspaceId: w.workspaceId,
    })) as { data: Array<{ id: string }> };
    expect(teamList.data.map((row) => row.id)).toContain(team.id);
    const updatedTeam = (await callWave("update_team", {
      idempotencyKey: `wave3-team-update-${suffix}`,
      teamId: team.id,
      changes: { capacityDaysPerWeek: 5 },
    })) as { capacityDaysPerWeek: number | null };
    expect(updatedTeam.capacityDaysPerWeek).toBe(5);
    const memberPerson = await personOf(w.member.id);
    await callWave("add_team_member", {
      idempotencyKey: `wave3-team-member-add-${suffix}`,
      teamId: team.id,
      personId: memberPerson.personId,
      isLead: false,
      allocationPct: 50,
    });
    const teamDetail = (await callWave("get_team", { teamId: team.id })) as {
      members: Array<{ personId: string; allocationPct: number | null }>;
    };
    expect(teamDetail.members).toEqual([
      expect.objectContaining({
        personId: memberPerson.personId,
        allocationPct: 50,
      }),
    ]);
    await callWave("remove_team_member", {
      idempotencyKey: `wave3-team-member-remove-${suffix}`,
      teamId: team.id,
      personId: memberPerson.personId,
    });
    const teamAfterRemove = (await callWave("get_team", {
      teamId: team.id,
    })) as {
      members: unknown[];
    };
    expect(teamAfterRemove.members).toEqual([]);
    const teamDelete = (await callWave("delete_team", {
      idempotencyKey: `wave3-team-delete-${suffix}`,
      teamId: team.id,
    })) as { status: string; pendingActionId: string };
    expect(teamDelete.status).toBe("pending_human_approval");
    expect(teamDelete.pendingActionId).toEqual(expect.any(String));

    const [label] = await db
      .insert(schema.labelTable)
      .values({
        workspaceId: w.workspaceId,
        key: `wave-label-${suffix}`,
        name: `Wave label ${suffix}`,
        color: "#005f73",
      })
      .returning();
    if (!label) throw new Error("label fixture missing");
    const labels = (await callWave("list_workspace_labels", {
      workspaceId: w.workspaceId,
    })) as
      | Array<{ id: string }>
      | { data?: Array<{ id: string }>; labels?: Array<{ id: string }> };
    const labelRows = Array.isArray(labels)
      ? labels
      : (labels.data ?? labels.labels ?? []);
    expect(labelRows.map((row) => row.id)).toContain(label.id);

    const [selectableOrganisation] = await db
      .insert(schema.organisationTable)
      .values({
        id: `org-select-${suffix}`,
        key: `select-${suffix}`,
        name: "Selectable customer",
        isInternal: false,
        portalAccess: false,
        createdByWorkspaceId: w.workspaceId,
      })
      .returning();
    if (!selectableOrganisation)
      throw new Error("selectable organisation fixture missing");
    const organisations = (await callWave("list_project_organisations", {
      workspaceId: w.workspaceId,
    })) as Array<{ id: string }>;
    expect(organisations.map((row) => row.id)).toContain(
      selectableOrganisation.id,
    );

    const settingsCalendar = await seedCalendar(
      w.workspaceId,
      `settings-cal-${suffix}`,
    );
    const settings = (await callWave("get_workspace_project_settings", {
      workspaceId: w.workspaceId,
    })) as { version: number; defaultServiceCalendarId: string | null };
    const updatedSettings = (await callWave(
      "update_workspace_project_settings",
      {
        idempotencyKey: `wave3-settings-${suffix}`,
        workspaceId: w.workspaceId,
        expectedVersion: settings.version,
        defaultSlaPolicyId: policy.id,
        defaultServiceCalendarId: settingsCalendar.id,
      },
    )) as {
      defaultSlaPolicyId: string | null;
      defaultServiceCalendarId: string | null;
    };
    expect(updatedSettings.defaultSlaPolicyId).toBe(policy.id);
    expect(updatedSettings.defaultServiceCalendarId).toBe(settingsCalendar.id);

    const workspaceTarget = await memberTarget();
    await callWave("add_workspace_member", {
      idempotencyKey: `wave3-member-${suffix}`,
      workspaceId: w.workspaceId,
      userId: workspaceTarget.id,
      role: "member",
    });
    const membership = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, workspaceTarget.id),
        ),
      );
    expect(membership).toHaveLength(1);

    const waveInviteEmail = `wave3-invite-${suffix}@example.test`;
    const invited = (await callWave("invite_workspace_member", {
      idempotencyKey: `wave3-invite-${suffix}`,
      workspaceId: w.workspaceId,
      email: waveInviteEmail,
      role: "member",
    })) as Record<string, unknown>;
    expect(invited.email).toBe(waveInviteEmail);
    expect("id" in invited).toBe(false);
    expect("link" in invited).toBe(false);
    const [storedWaveInvite] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, waveInviteEmail),
        ),
      );
    if (!storedWaveInvite) throw new Error("Expected stored wave3 invitation");

    const createdOrganisation = (await callWave(
      "create_customer_organisation",
      {
        idempotencyKey: `wave3-org-create-${suffix}`,
        workspaceId: w.workspaceId,
        name: `Wave customer ${suffix}`,
        key: `wave-customer-${suffix}`,
        defaultCustomerVisibility: "organisation",
      },
    )) as { data: { id: string; profileEtag: string; name: string } };
    const updatedOrganisation = (await callWave(
      "update_customer_organisation",
      {
        idempotencyKey: `wave3-org-update-${suffix}`,
        workspaceId: w.workspaceId,
        organisationId: createdOrganisation.data.id,
        expectedProfileEtag: createdOrganisation.data.profileEtag,
        name: `Wave customer ${suffix} renamed`,
      },
    )) as { data: { name: string } };
    expect(updatedOrganisation.data.name).toContain("renamed");

    for (const audit of [
      ["service_calendar.created", calendar.id],
      ["sla_policy.created", policy.id],
      ["sla_policy.published", policy.id],
      ["team.created", team.id],
      ["workspace.project_settings_updated", w.workspaceId],
      ["membership.changed", workspaceTarget.id],
      ["invitation.sent", storedWaveInvite.id],
      ["organisation.created", createdOrganisation.data.id],
      ["organisation.updated", createdOrganisation.data.id],
    ] as const) {
      await expectAuditActor({
        action: audit[0],
        entityId: audit[1],
        actorType: "api_key",
        actorId: w.manager.id,
        apiKeyId: (await grantPrincipal(token.grantId)).apiKeyId,
        workspaceId: w.workspaceId,
      });
    }
  });

  it("replays a customer-organisation write once, then reports mismatch and in-flight keys", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const suffix = randomUUID().slice(0, 8);
    const key = `org-replay-${suffix}`;
    const path = `/api/workspace/${w.workspaceId}/customer-organisations`;
    const body = {
      name: `Replay customer ${suffix}`,
      key: `replay-${suffix}`,
      defaultCustomerVisibility: "organisation",
    };
    const write = (input = body) =>
      remoteRequest(app, token.grantId, {
        method: "POST",
        path,
        idempotencyKey: key,
        body: input,
      });

    const first = await write();
    expect(first.status, await first.clone().text()).toBe(201);
    const created = ((await first.json()) as { data: { id: string } }).data;
    const replay = await write();
    expect(replay.status, await replay.clone().text()).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await replay.json()) as { data: { id: string } }).data.id).toBe(
      created.id,
    );
    expect(await countRows({ organisationKey: body.key })).toBe(1);
    expect(
      await countRows({ action: "organisation.created", entityId: created.id }),
    ).toBe(1);

    const changed = await write({ ...body, name: "Changed payload" });
    expect(changed.status, await changed.clone().text()).toBe(422);
    expect(await changed.text()).toContain("idempotency_key_reused");
    expect(await countRows({ organisationKey: body.key })).toBe(1);

    const keyId = (await grantPrincipal(token.grantId)).apiKeyId;
    await db
      .update(idempotencyKeyTable)
      .set({
        state: "in_flight",
        responseStatus: null,
        responseBody: null,
        expiresAt: new Date(Date.now() + 60_000),
      })
      .where(
        and(
          eq(idempotencyKeyTable.actorType, "api_key"),
          eq(idempotencyKeyTable.actorId, keyId),
          eq(idempotencyKeyTable.key, key),
        ),
      );
    const inFlight = await write();
    expect(inFlight.status, await inFlight.clone().text()).toBe(409);
    expect(await inFlight.text()).toContain("idempotency_key_in_flight");
    expect(await countRows({ organisationKey: body.key })).toBe(1);
  });

  it("rechecks authority before serving a replay and never replays invitation secrets", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const suffix = randomUUID().slice(0, 8);
    const key = `org-recheck-${suffix}`;
    const input = {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/customer-organisations`,
      idempotencyKey: key,
      body: {
        name: `Recheck customer ${suffix}`,
        key: `recheck-${suffix}`,
        defaultCustomerVisibility: "organisation",
      },
    };
    const first = await remoteRequest(app, token.grantId, input);
    expect(first.status, await first.clone().text()).toBe(201);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const replayAfterAuthorityLoss = await remoteRequest(
      app,
      token.grantId,
      input,
    );
    expect(
      replayAfterAuthorityLoss.status,
      await replayAfterAuthorityLoss.clone().text(),
    ).toBe(403);
    expect(
      replayAfterAuthorityLoss.headers.get("idempotent-replayed"),
    ).toBeNull();
    expect(await countRows({ organisationKey: input.body.key })).toBe(1);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "manager" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );

    const invitationKey = `invite-replay-${suffix}`;
    const invitationEmail = `repeat-${suffix}@example.test`;
    const invitationInput = {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey: invitationKey,
      body: { email: invitationEmail, role: "member" },
    };
    const inviteFirst = await remoteRequest(
      app,
      token.grantId,
      invitationInput,
    );
    expect(inviteFirst.status, await inviteFirst.clone().text()).toBe(201);
    const invited = (await inviteFirst.json()) as Record<string, unknown>;
    expect(invited).not.toHaveProperty("id");
    expect(invited).not.toHaveProperty("link");
    expect(invited).toMatchObject({
      email: invitationEmail,
      status: "pending",
    });
    const storedInvite = await db
      .select({ responseBody: idempotencyKeyTable.responseBody })
      .from(idempotencyKeyTable)
      .where(eq(idempotencyKeyTable.key, invitationKey));
    expect(storedInvite).toHaveLength(1);
    expect(storedInvite[0]?.responseBody).not.toHaveProperty("id");
    expect(storedInvite[0]?.responseBody).not.toHaveProperty("link");
    const inviteRepeat = await remoteRequest(
      app,
      token.grantId,
      invitationInput,
    );
    expect(inviteRepeat.status, await inviteRepeat.clone().text()).toBe(201);
    expect(inviteRepeat.headers.get("idempotent-replayed")).toBe("true");
    expect(await inviteRepeat.json()).toEqual(invited);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const inviteAfterAuthorityLoss = await remoteRequest(
      app,
      token.grantId,
      invitationInput,
    );
    expect(inviteAfterAuthorityLoss.status).toBe(403);
    expect(
      inviteAfterAuthorityLoss.headers.get("idempotent-replayed"),
    ).toBeNull();
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "manager" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );

    const resendKey = `invite-resend-${suffix}`;
    const resendInput = {
      ...invitationInput,
      idempotencyKey: resendKey,
      body: { email: invitationEmail, resend: true },
    };
    const resendFirst = await remoteRequest(app, token.grantId, resendInput);
    expect(resendFirst.status, await resendFirst.clone().text()).toBe(201);
    const resent = (await resendFirst.json()) as Record<string, unknown>;
    expect(resent).not.toHaveProperty("id");
    expect(resent).not.toHaveProperty("link");
    const resendReplay = await remoteRequest(app, token.grantId, resendInput);
    expect(resendReplay.status, await resendReplay.clone().text()).toBe(201);
    expect(resendReplay.headers.get("idempotent-replayed")).toBe("true");
    expect(await resendReplay.json()).toEqual(resent);
    const invitationRows = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, invitationEmail),
        ),
      );
    expect(invitationRows).toHaveLength(1);
    expect(
      await countRows({
        action: "invitation.sent",
        entityId: invitationRows[0]?.id,
      }),
    ).toBe(2);
    const invitationId = invitationRows[0]?.id;
    if (!invitationId) throw new Error("invitation fixture missing");
    const sendSpy = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const updateSpy = vi
      .spyOn(idempotencyRepository, "updateCompletedIdempotentWriteBody")
      .mockRejectedValueOnce(new Error("receipt update failed"));
    const failWindowKey = `invite-resend-fail-window-${suffix}`;
    const failWindowInput = {
      ...invitationInput,
      idempotencyKey: failWindowKey,
      body: { email: invitationEmail, resend: true },
    };
    const [beforeFailWindow] = await db
      .select({
        id: schema.invitationTable.id,
        expiresAt: schema.invitationTable.expiresAt,
      })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    expect(beforeFailWindow).toBeDefined();
    sendSpy.mockClear();
    const failWindowFirst = await remoteRequest(
      app,
      token.grantId,
      failWindowInput,
    );
    expect(failWindowFirst.status, await failWindowFirst.clone().text()).toBe(
      201,
    );
    expect(updateSpy).toHaveBeenCalledOnce();
    const failWindowFirstBody = (await failWindowFirst.json()) as Record<
      string,
      unknown
    >;
    expect(failWindowFirstBody).not.toHaveProperty("id");
    expect(failWindowFirstBody).not.toHaveProperty("link");
    const [storedFailWindow] = await db
      .select({
        state: idempotencyKeyTable.state,
        responseStatus: idempotencyKeyTable.responseStatus,
        responseBody: idempotencyKeyTable.responseBody,
        expiresAt: idempotencyKeyTable.expiresAt,
      })
      .from(idempotencyKeyTable)
      .where(eq(idempotencyKeyTable.key, failWindowKey));
    expect(storedFailWindow?.state).toBe("done");
    expect(storedFailWindow?.responseStatus).toBe(201);
    expect(
      (storedFailWindow?.expiresAt.getTime() ?? 0) - Date.now(),
    ).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(storedFailWindow?.responseBody).toMatchObject({ delivered: false });
    expect(storedFailWindow?.responseBody).not.toHaveProperty("id");
    expect(storedFailWindow?.responseBody).not.toHaveProperty("link");
    const [afterFailWindow] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    const sendsAfterFirst = sendSpy.mock.calls.length;
    const failWindowRetry = await remoteRequest(
      app,
      token.grantId,
      failWindowInput,
    );
    expect(failWindowRetry.status, await failWindowRetry.clone().text()).toBe(
      201,
    );
    expect(failWindowRetry.headers.get("idempotent-replayed")).toBe("true");
    const failWindowRetryBody = (await failWindowRetry.json()) as Record<
      string,
      unknown
    >;
    expect(failWindowRetryBody).toMatchObject({ delivered: false });
    expect(failWindowRetryBody).not.toHaveProperty("id");
    expect(failWindowRetryBody).not.toHaveProperty("link");
    expect(sendSpy.mock.calls.length).toBe(sendsAfterFirst);
    expect(
      await countRows({ action: "invitation.sent", entityId: invitationId }),
    ).toBe(3);
    const [afterRetry] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    expect(afterRetry?.expiresAt.getTime()).toBe(
      afterFailWindow?.expiresAt.getTime(),
    );
    updateSpy.mockRestore();
    sendSpy.mockRestore();

    await db
      .update(schema.invitationTable)
      .set({ status: "cancelled" })
      .where(eq(schema.invitationTable.id, invitationId));
    const cancelledReplay = await remoteRequest(
      app,
      token.grantId,
      resendInput,
    );
    expect(cancelledReplay.status).toBe(409);
    expect(cancelledReplay.headers.get("idempotent-replayed")).toBeNull();
    expect(await cancelledReplay.text()).toContain(
      "workspace_replay_result_unavailable",
    );

    const changedInvite = await remoteRequest(app, token.grantId, {
      ...resendInput,
      body: { email: invitationEmail, role: "viewer", resend: true },
    });
    expect(changedInvite.status, await changedInvite.clone().text()).toBe(422);
    expect(await changedInvite.text()).toContain("idempotency_key_reused");

    mockAuthenticatedSession(w.manager);
    const browserResponse = await app.request(
      `/api/workspace/${w.workspaceId}/invitations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": `browser-${suffix}`,
        },
        body: JSON.stringify({
          email: `browser-${suffix}@example.test`,
          role: "member",
        }),
      },
    );
    expect(browserResponse.status).toBe(200);
    const browserInvitation = (await browserResponse.json()) as Record<
      string,
      unknown
    >;
    expect(browserInvitation).toHaveProperty("id");
    expect(browserInvitation).not.toHaveProperty("link");
    expect(
      await db
        .select({ id: idempotencyKeyTable.id })
        .from(idempotencyKeyTable)
        .where(eq(idempotencyKeyTable.key, `browser-${suffix}`)),
    ).toEqual([]);
  });
});
