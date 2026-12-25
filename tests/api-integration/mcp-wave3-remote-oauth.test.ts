import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPersonalApiKey,
  createServiceApiKey,
} from "../../apps/api/src/api-key/service";
import { auth, getConfiguredCustomerOrigin } from "../../apps/api/src/auth";
import { resetSharedAuthRateLimit } from "../../apps/api/src/auth/rate-limit-storage";
import db, { schema } from "../../apps/api/src/database";
import { idempotencyKeyTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import * as observability from "../../apps/api/src/instance/observability/runtime";
import { makeInProcessFetch } from "../../apps/api/src/mcp-oauth/in-process-fetch";
import { revokeGrant } from "../../apps/api/src/mcp-oauth/revoke";
import { CURRENT_MCP_TOOL_CATALOG_VERSION } from "../../apps/api/src/mcp-oauth/tool-catalog";
import { markMcpTransport } from "../../apps/api/src/mcp-oauth/transport-principal";
import { withExplicitCredentialMutation } from "../../apps/api/src/pending-action/credential-invalidation";
import { assertInviteRateLimitForUser } from "../../apps/api/src/utils/require-invite-rate-limit";
import { requireSessionOnly } from "../../apps/api/src/utils/require-session-only";
import * as invitationEmailModule from "../../apps/api/src/utils/send-workspace-invitation-email";
import { lockWorkspaceRoleAssignment } from "../../apps/api/src/workspace/workspace-role-assignment.repository";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import { createStaffUser } from "./helpers/mcp-oauth";
import {
  callTool,
  connect,
  enableRemoteMcp,
  listToolNames,
  toolJson,
} from "./helpers/mcp-remote";
import {
  captureBackendPid,
  waitForLockBlockedBy,
} from "./helpers/postgres-lock-wait";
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

async function patchMcpOAuthSettings(app: App, body: Record<string, unknown>) {
  const request = withConfiguredAgentAuthority(
    "/api/instance/mcp/oauth-settings",
    {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify(body),
    },
  );
  return app.request(request.input, request.init);
}

/** Audit rows hold a bigint sequence, which JSON cannot print. */
const auditText = (rows: unknown) =>
  JSON.stringify(rows, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );

/** Approval checks the approver's stored session, so the mocked one needs its row. */
async function persistSession(userId: string) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  await db
    .insert(schema.sessionTable)
    .values({
      id: `session-${userId}`,
      token: `token-${userId}`,
      userId,
      portal: "agent",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
}

async function approvePendingAction(
  app: App,
  w: OrganisationWorld,
  pendingActionId: string,
) {
  await persistSession(w.manager.id);
  mockAuthenticatedSession(w.manager);
  return app.request(`/api/me/pending-actions/${pendingActionId}/approve`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({}),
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
  if (channel === "remote") {
    expect(
      addMember.status,
      `${channel} member add: ${await addMember.clone().text()}`,
    ).toBe(202);
    const requested = (await addMember.json()) as {
      pendingActionId: string;
      action: string;
      summary: Record<string, unknown>;
    };
    expect(requested.action).toBe("mcp_destructive");
    const [beforeApproval] = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(beforeApproval).toBeUndefined();
    const approval = await approvePendingAction(
      app,
      w,
      requested.pendingActionId,
    );
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(await approval.json()).toMatchObject({
      id: requested.pendingActionId,
      state: "executed",
    });
  } else {
    expect(
      addMember.status,
      `${channel} member add: ${await addMember.clone().text()}`,
    ).toBe(200);
  }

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
  const inviteBody = (await invite.json()) as Record<string, unknown>;
  let invited: { id: string };
  if (channel === "remote") {
    expect(
      invite.status,
      `${channel} invite: ${JSON.stringify(inviteBody)}`,
    ).toBe(202);
    expect(inviteBody).toMatchObject({
      action: "mcp_destructive",
      summary: { email: inviteEmail, role: "member" },
    });
    const [storedInvite] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, inviteEmail),
        ),
      );
    expect(storedInvite).toBeUndefined();
    const approval = await approvePendingAction(
      app,
      w,
      inviteBody.pendingActionId as string,
    );
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(await approval.json()).toMatchObject({
      id: inviteBody.pendingActionId,
      state: "executed",
    });
    const [storedAfterApproval] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, inviteEmail),
        ),
      );
    expect(storedAfterApproval?.id).toEqual(expect.any(String));
    if (!storedAfterApproval) throw new Error("Expected approved invitation");
    invited = { id: storedAfterApproval.id };
  } else {
    expect(
      invite.status,
      `${channel} invite: ${JSON.stringify(inviteBody)}`,
    ).toBe(200);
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
        actorType: actorType === "api_key" ? "person" : actorType,
        actorId: this.w.manager.id,
        apiKeyId: actorType === "api_key" ? keyId : null,
        workspaceId: this.w.workspaceId,
        traceId: true,
      });
      await expectAuditActor({
        action: "invitation.sent",
        entityId: invited.id,
        actorType: actorType === "api_key" ? "person" : actorType,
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
  it("requires human approval before a remote membership write", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const idempotencyKey = randomUUID();
    const member = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey,
      body: { userId: target.id, role: "member" },
    });
    const requested = (await member.json()) as {
      pendingActionId: string;
      action: string;
      summary: Record<string, unknown>;
    };
    const memberships = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(member.status).toBe(202);
    expect(requested.action).toBe("mcp_destructive");
    expect(requested.summary).toMatchObject({
      kind: "workspace_member_add",
      userId: target.id,
      role: "member",
    });
    const [pending] = await db
      .select({ targetIds: schema.pendingActionTable.targetIds })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, requested.pendingActionId));
    expect(pending?.targetIds).toEqual([w.workspaceId, target.id]);
    expect(memberships).toHaveLength(0);
    const replay = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey,
      body: { userId: target.id, role: "member" },
    });
    expect(replay.status).toBe(202);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(requested);
    const changedBody = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey,
      body: { userId: target.id, role: "viewer" },
    });
    expect(changedBody.status).toBe(422);
    expect(await changedBody.text()).toContain("idempotency_key_reused");

    const approval = await approvePendingAction(
      app,
      w,
      requested.pendingActionId,
    );
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(await approval.json()).toMatchObject({
      id: requested.pendingActionId,
      state: "executed",
    });
    const approvedMembership = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(approvedMembership).toHaveLength(1);
    const replayAfterApproval = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey,
      body: { userId: target.id, role: "member" },
    });
    expect(replayAfterApproval.status).toBe(202);
    expect(replayAfterApproval.headers.get("idempotent-replayed")).toBe("true");
    expect(await replayAfterApproval.json()).toMatchObject(requested);
    await expectAuditActor({
      action: "membership.changed",
      entityId: target.id,
      actorType: "person",
      actorId: w.manager.id,
      apiKeyId: (await grantPrincipal(token.grantId)).apiKeyId,
      workspaceId: w.workspaceId,
    });
  });

  it("lets only the requester read and approve a workspace-access action", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status, await request.clone().text()).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };

    mockAuthenticatedSession(w.owner.user);
    const otherRead = await app.request(
      `/api/me/pending-actions/${action.pendingActionId}`,
    );
    expect(otherRead.status).toBe(404);
    expect(await otherRead.text()).not.toContain(target.email);
    mockAuthenticatedSession(w.owner.user);
    const otherApproval = await app.request(
      `/api/me/pending-actions/${action.pendingActionId}/approve`,
      { method: "POST", headers: jsonHeaders(), body: JSON.stringify({}) },
    );
    expect(otherApproval.status).toBe(404);
    expect(await otherApproval.text()).not.toContain(target.email);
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

    mockAuthenticatedSession(w.manager);
    const requesterRead = await app.request(
      `/api/me/pending-actions/${action.pendingActionId}`,
    );
    expect(requesterRead.status).toBe(200);
    expect(await requesterRead.text()).toContain(target.email);
    const requesterApproval = await approvePendingAction(
      app,
      w,
      action.pendingActionId,
    );
    expect(requesterApproval.status).toBe(200);
    expect(await requesterApproval.json()).toMatchObject({
      id: action.pendingActionId,
      state: "executed",
    });
  });

  it("requires human approval before a remote invitation write", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `Approval-${randomUUID()}@Example.Test`;
    const normalizedEmail = email.trim().toLowerCase();
    const idempotencyKey = randomUUID();
    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const invitation = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey,
      body: { email, role: "member" },
    });
    const requested = (await invitation.json()) as {
      pendingActionId: string;
      action: string;
      summary: Record<string, unknown>;
    };
    const invitations = await db
      .select()
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, normalizedEmail),
        ),
      );
    expect(invitation.status).toBe(202);
    expect(requested.action).toBe("mcp_destructive");
    expect(requested.summary).toMatchObject({
      kind: "workspace_invitation",
      email: normalizedEmail,
      role: "member",
      resend: false,
    });
    expect(invitations).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();

    const inviteeHash = createHash("sha256")
      .update(normalizedEmail)
      .digest("hex");
    const [pending] = await db
      .select()
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, requested.pendingActionId));
    expect(pending?.targetIds).toEqual([w.workspaceId, inviteeHash]);
    expect(pending?.payload).toMatchObject({
      workspace_id: w.workspaceId,
      mcp_workspace_access: {
        kind: "workspace_invitation",
        email: normalizedEmail,
        role: "member",
        resend: false,
      },
    });
    const duplicateRequest = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey: randomUUID(),
      body: { email, role: "member" },
    });
    expect(duplicateRequest.status).toBe(409);
    const duplicateError = await duplicateRequest.text();
    expect(duplicateError).not.toContain(email);
    expect(duplicateError).not.toContain(normalizedEmail);
    const [receipt] = await db
      .select({ responseBody: idempotencyKeyTable.responseBody })
      .from(idempotencyKeyTable)
      .where(eq(idempotencyKeyTable.key, idempotencyKey));
    expect(JSON.stringify(receipt?.responseBody)).not.toContain(
      normalizedEmail,
    );
    const replayBeforeApproval = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey,
      body: { email, role: "member" },
    });
    expect(replayBeforeApproval.status).toBe(202);
    expect(replayBeforeApproval.headers.get("idempotent-replayed")).toBe(
      "true",
    );
    expect(await replayBeforeApproval.json()).toEqual(requested);
    const requestAudit = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.action, "pending_action.requested"),
          eq(schema.auditLogTable.entityId, requested.pendingActionId),
        ),
      );
    expect(auditText(requestAudit)).not.toContain(email);
    expect(auditText(requestAudit)).not.toContain(normalizedEmail);
    const requestedEvents = await db
      .select({ payload: schema.outboxTable.payload })
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "pending_action.requested"));
    expect(JSON.stringify(requestedEvents)).not.toContain(normalizedEmail);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    sendEmail.mockRejectedValueOnce(new Error(email));
    const approval = await approvePendingAction(
      app,
      w,
      requested.pendingActionId,
    );
    expect(approval.status, await approval.clone().text()).toBe(200);
    const approvalBody = await approval.json();
    expect(approvalBody).toMatchObject({
      id: requested.pendingActionId,
      state: "executed",
    });
    expect(JSON.stringify(approvalBody)).not.toContain(email);
    expect(JSON.stringify(approvalBody)).not.toContain(normalizedEmail);
    const warnings = warn.mock.calls.flat().map(String).join(" ");
    expect(warnings).not.toContain(email);
    expect(warnings).not.toContain(normalizedEmail);
    const replayAfterApproval = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey,
      body: { email, role: "member" },
    });
    expect(replayAfterApproval.status).toBe(202);
    expect(replayAfterApproval.headers.get("idempotent-replayed")).toBe("true");
    expect(await replayAfterApproval.json()).toMatchObject(requested);
    expect(sendEmail).toHaveBeenCalledOnce();
    const lifecycleEvents = await db
      .select({
        kind: schema.outboxTable.kind,
        payload: schema.outboxTable.payload,
      })
      .from(schema.outboxTable)
      .where(
        inArray(schema.outboxTable.kind, [
          "pending_action.requested",
          "pending_action.decided",
          "pending_action.executed",
        ]),
      );
    const requestedLifecycleEvents = lifecycleEvents.filter((event) =>
      JSON.stringify(event.payload).includes(requested.pendingActionId),
    );
    expect(requestedLifecycleEvents.map((event) => event.kind).sort()).toEqual([
      "pending_action.decided",
      "pending_action.executed",
      "pending_action.requested",
    ]);
    expect(JSON.stringify(requestedLifecycleEvents)).not.toContain(email);
    expect(JSON.stringify(requestedLifecycleEvents)).not.toContain(
      normalizedEmail,
    );
    const pendingActionAudit = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, requested.pendingActionId));
    expect(auditText(pendingActionAudit)).not.toContain(email);
    expect(auditText(pendingActionAudit)).not.toContain(normalizedEmail);
    const invited = await db
      .select()
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, normalizedEmail),
        ),
      );
    expect(invited).toHaveLength(1);
    const inviteAudit = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.action, "invitation.sent"),
          eq(schema.auditLogTable.entityId, invited[0]?.id ?? ""),
        ),
      );
    expect(auditText(inviteAudit)).not.toContain(normalizedEmail);
    expect(JSON.stringify(requestedEvents)).not.toContain(normalizedEmail);
    sendEmail.mockRestore();
    warn.mockRestore();
  });

  it("rechecks the invitation abuse gate at request and approval", async () => {
    const previousCloudSetting = process.env.KANEO_CLOUD;
    process.env.KANEO_CLOUD = "true";
    try {
      const w = await organisationWorld();
      const { app } = createApp();
      const token = await connectManager(app, w);
      const blockedEmail = `guest-request-${randomUUID()}@example.test`;
      await db
        .update(schema.userTable)
        .set({ isAnonymous: true })
        .where(eq(schema.userTable.id, w.manager.id));
      const blockedRequest = await remoteRequest(app, token.grantId, {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/invitations`,
        idempotencyKey: randomUUID(),
        body: { email: blockedEmail, role: "member" },
      });
      expect(blockedRequest.status).toBe(403);
      expect(await blockedRequest.text()).not.toContain(blockedEmail);
      const blockedInvitations = await db
        .select({ id: schema.invitationTable.id })
        .from(schema.invitationTable)
        .where(eq(schema.invitationTable.email, blockedEmail));
      expect(blockedInvitations).toHaveLength(0);

      await db
        .update(schema.userTable)
        .set({ isAnonymous: false })
        .where(eq(schema.userTable.id, w.manager.id));
      const email = `guest-approval-${randomUUID()}@example.test`;
      const request = await remoteRequest(app, token.grantId, {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/invitations`,
        idempotencyKey: randomUUID(),
        body: { email, role: "member" },
      });
      expect(request.status, await request.clone().text()).toBe(202);
      const action = (await request.json()) as { pendingActionId: string };
      await db
        .update(schema.userTable)
        .set({ isAnonymous: true })
        .where(eq(schema.userTable.id, w.manager.id));

      const approval = await approvePendingAction(
        app,
        w,
        action.pendingActionId,
      );
      expect(approval.status).toBe(403);
      const approvalError = await approval.text();
      expect(approvalError).toContain("guest_invitation_forbidden");
      expect(approvalError).not.toContain(email);
      const [storedAction] = await db
        .select({
          state: schema.pendingActionTable.state,
          error: schema.pendingActionTable.error,
        })
        .from(schema.pendingActionTable)
        .where(eq(schema.pendingActionTable.id, action.pendingActionId));
      expect(storedAction?.state).toBe("pending");
      const invitations = await db
        .select({ id: schema.invitationTable.id })
        .from(schema.invitationTable)
        .where(eq(schema.invitationTable.email, email));
      expect(invitations).toHaveLength(0);
    } finally {
      if (previousCloudSetting === undefined) {
        delete process.env.KANEO_CLOUD;
      } else {
        process.env.KANEO_CLOUD = previousCloudSetting;
      }
    }
  });

  it("enforces the invitation rate limit at approval", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `rate-limited-${randomUUID()}@example.test`;
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey: randomUUID(),
      body: { email, role: "member" },
    });
    expect(request.status, await request.clone().text()).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await assertInviteRateLimitForUser(w.manager.id);
      } catch {
        break;
      }
    }

    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(429);
    const approvalText = await approval.clone().text();
    expect(approvalText).not.toContain(email);
    expect(JSON.parse(approvalText)).toMatchObject({
      code: "invitation_rate_limited",
      message: "Too many requests. Please try again later.",
    });
    expect(Number(approval.headers.get("Retry-After"))).toBeGreaterThan(0);
    const [storedAction] = await db
      .select({ state: schema.pendingActionTable.state })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, action.pendingActionId));
    expect(storedAction?.state).toBe("pending");
    const invitations = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    expect(invitations).toHaveLength(0);
  });

  it("serializes concurrent approvals and invalidates pending access writes when the OAuth grant is revoked", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const memberRequest = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey: randomUUID(),
      body: { userId: target.id, role: "member" },
    });
    expect(memberRequest.status, await memberRequest.clone().text()).toBe(202);
    const memberAction = (await memberRequest.json()) as {
      pendingActionId: string;
    };
    const concurrentApprovals = await Promise.all([
      approvePendingAction(app, w, memberAction.pendingActionId),
      approvePendingAction(app, w, memberAction.pendingActionId),
    ]);
    expect(
      concurrentApprovals.map((response) => response.status).sort(),
    ).toEqual([200, 409]);
    const memberships = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(memberships).toHaveLength(1);
    expect(
      await countRows({ action: "membership.changed", entityId: target.id }),
    ).toBe(1);

    const email = `grant-revoked-${randomUUID()}@example.test`;
    const inviteRequest = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey: randomUUID(),
      body: { email, role: "member" },
    });
    expect(inviteRequest.status, await inviteRequest.clone().text()).toBe(202);
    const inviteAction = (await inviteRequest.json()) as {
      pendingActionId: string;
    };
    await revokeGrant(token.grantId, "user");
    const [invalidated] = await db
      .select({
        state: schema.pendingActionTable.state,
        invalidationReason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, inviteAction.pendingActionId));
    expect(invalidated).toEqual({
      state: "invalidated",
      invalidationReason: "credential_revoked",
    });
    const invitations = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, email),
        ),
      );
    expect(invitations).toHaveLength(0);
  });

  it("rechecks the originating OAuth key's stored member scope before approval", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status, await request.clone().text()).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    const keyId = (await grantPrincipal(token.grantId)).apiKeyId;
    const [key] = await db
      .select({
        enabled: schema.apikeyTable.enabled,
        permissions: schema.apikeyTable.permissions,
      })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, keyId));
    if (!key?.permissions) throw new Error("OAuth key scope missing");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    const workspacePermissions = permissions.workspace;
    if (!workspacePermissions) throw new Error("OAuth workspace scope missing");
    expect(workspacePermissions).toContain("manage_members");
    await db
      .update(schema.apikeyTable)
      .set({
        permissions: JSON.stringify({
          ...permissions,
          workspace: workspacePermissions.filter(
            (permission) => permission !== "manage_members",
          ),
        }),
      })
      .where(eq(schema.apikeyTable.id, keyId));
    const [grant] = await db
      .select({ revokedAt: schema.oauthGrantTable.revokedAt })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    expect(key.enabled).toBe(true);
    expect(grant?.revokedAt).toBeNull();

    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status, await approval.clone().text()).toBe(409);
    expect(await approval.text()).toContain("pending_action_target_changed");
    const [storedAction] = await db
      .select({
        state: schema.pendingActionTable.state,
        invalidationReason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, action.pendingActionId));
    expect(storedAction).toEqual({
      state: "invalidated",
      invalidationReason: "capability_removed",
    });
    const memberships = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(memberships).toHaveLength(0);
  });

  it("rechecks the originating OAuth key's invitation scope before approval", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `scope-revoked-${randomUUID()}@example.test`;
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      idempotencyKey: randomUUID(),
      body: { email, role: "member" },
    });
    expect(request.status, await request.clone().text()).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    const keyId = (await grantPrincipal(token.grantId)).apiKeyId;
    const [key] = await db
      .select({
        enabled: schema.apikeyTable.enabled,
        permissions: schema.apikeyTable.permissions,
      })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, keyId));
    if (!key?.permissions) throw new Error("OAuth key scope missing");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    const memberPermissions = permissions.member;
    if (!memberPermissions) throw new Error("OAuth member scope missing");
    expect(memberPermissions).toContain("invite");
    await db
      .update(schema.apikeyTable)
      .set({
        permissions: JSON.stringify({
          ...permissions,
          member: memberPermissions.filter(
            (permission) => permission !== "invite",
          ),
        }),
      })
      .where(eq(schema.apikeyTable.id, keyId));
    const [grant] = await db
      .select({ revokedAt: schema.oauthGrantTable.revokedAt })
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    expect(key.enabled).toBe(true);
    expect(grant?.revokedAt).toBeNull();

    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status, await approval.clone().text()).toBe(409);
    expect(await approval.text()).not.toContain(email);
    expect(sendEmail).not.toHaveBeenCalled();
    sendEmail.mockRestore();
    const [storedAction] = await db
      .select({
        state: schema.pendingActionTable.state,
        invalidationReason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, action.pendingActionId));
    expect(storedAction).toEqual({
      state: "invalidated",
      invalidationReason: "capability_removed",
    });
    const invitations = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, email),
        ),
      );
    expect(invitations).toHaveLength(0);
  });

  it.each(["oauth_absolute_cap", "feature_mcp"] as const)(
    "invalidates an action when workspace access is removed during %s toggle and does not revive it after restoration",
    async (temporaryGate) => {
      const w = await organisationWorld();
      const { app } = createApp();
      const token = await connectManager(app, w);
      const target = await memberTarget();
      const request = await postMemberDirect(
        app,
        token.grantId,
        w.workspaceId,
        target.id,
      );
      expect(request.status).toBe(202);
      const action = (await request.json()) as { pendingActionId: string };
      let previousAbsoluteSec: number | undefined;
      if (temporaryGate === "oauth_absolute_cap") {
        const [previousSettings] = await db
          .select({
            absoluteSec: schema.instanceSettingTable.mcpOauthAbsoluteSec,
          })
          .from(schema.instanceSettingTable);
        if (!previousSettings) throw new Error("OAuth settings missing");
        previousAbsoluteSec = previousSettings.absoluteSec;
        await db
          .update(schema.oauthGrantTable)
          .set({ createdAt: new Date(Date.now() - 7200_000) })
          .where(eq(schema.oauthGrantTable.id, token.grantId));
        await db
          .update(schema.instanceSettingTable)
          .set({ mcpOauthAbsoluteSec: 3600 })
          .where(eq(schema.instanceSettingTable.id, "singleton"));
      } else {
        await db
          .update(schema.instanceFeatureFlagTable)
          .set({ enabled: false })
          .where(eq(schema.instanceFeatureFlagTable.featureKey, "feature.mcp"));
      }
      mockAuthenticatedSession(w.owner.user);
      const removed = await app.request(
        `/api/workspace/${w.workspaceId}/members/${w.manager.id}`,
        { method: "DELETE" },
      );
      expect(removed.status, await removed.clone().text()).toBe(200);
      const [stored] = await db
        .select({
          state: schema.pendingActionTable.state,
          invalidationReason: schema.pendingActionTable.invalidationReason,
        })
        .from(schema.pendingActionTable)
        .where(eq(schema.pendingActionTable.id, action.pendingActionId));
      // organisationWorld() grants sees_all outside syncWorkspaceAdminReach, so removing the
      // manager's workspace_user row revokes capability first; the action must still terminate.
      expect(stored).toEqual({
        state: "invalidated",
        invalidationReason: "capability_removed",
      });
      const restored = await app.request(
        `/api/workspace/${w.workspaceId}/members`,
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ userId: w.manager.id, role: "manager" }),
        },
      );
      expect(restored.status, await restored.clone().text()).toBe(200);
      if (temporaryGate === "oauth_absolute_cap") {
        await db
          .update(schema.instanceSettingTable)
          .set({ mcpOauthAbsoluteSec: previousAbsoluteSec })
          .where(eq(schema.instanceSettingTable.id, "singleton"));
      } else {
        await db
          .update(schema.instanceFeatureFlagTable)
          .set({ enabled: true })
          .where(eq(schema.instanceFeatureFlagTable.featureKey, "feature.mcp"));
      }
      const approval = await approvePendingAction(
        app,
        w,
        action.pendingActionId,
      );
      expect(approval.status).toBe(409);
      const members = await db
        .select()
        .from(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
            eq(schema.workspaceUserTable.userId, target.id),
          ),
        );
      expect(members).toHaveLength(0);
    },
  );

  it("refuses approval when the current OAuth absolute cap expires the grant", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    await db
      .update(schema.oauthGrantTable)
      .set({ createdAt: new Date(Date.now() - 7200_000) })
      .where(eq(schema.oauthGrantTable.id, token.grantId));
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpOauthAbsoluteSec: 3600 })
      .where(eq(schema.instanceSettingTable.id, "singleton"));
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
    const members = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(members).toHaveLength(0);
  });

  it.each([
    { capField: "absoluteSec" },
    { capField: "refreshIdleSec" },
  ] as const)(
    "serializes a $capField patch with approval waiting on the workspace lock",
    async ({ capField }) => {
      const w = await organisationWorld();
      const { app } = createApp();
      const token = await connectManager(app, w);
      const target = await memberTarget();
      const request = await postMemberDirect(
        app,
        token.grantId,
        w.workspaceId,
        target.id,
      );
      expect(request.status).toBe(202);
      const action = (await request.json()) as { pendingActionId: string };
      const capColumn =
        capField === "absoluteSec"
          ? schema.instanceSettingTable.mcpOauthAbsoluteSec
          : schema.instanceSettingTable.mcpOauthRefreshIdleSec;
      const [previousSettings] = await db
        .select({ cap: capColumn })
        .from(schema.instanceSettingTable);
      if (!previousSettings) throw new Error("OAuth settings missing");
      const expiredAt = new Date(Date.now() - 7200_000);
      await db
        .update(schema.oauthGrantTable)
        .set({ createdAt: expiredAt, lastUsedAt: expiredAt })
        .where(eq(schema.oauthGrantTable.id, token.grantId));

      let releaseWorkspaceLock!: () => void;
      const workspaceLockGate = new Promise<void>((resolve) => {
        releaseWorkspaceLock = resolve;
      });
      let workspaceLockAcquired!: () => void;
      const workspaceLockReady = new Promise<void>((resolve) => {
        workspaceLockAcquired = resolve;
      });
      let workspaceLockPid: number | undefined;
      const heldWorkspaceLock = db.transaction(async (tx) => {
        await lockWorkspaceRoleAssignment(tx, w.workspaceId);
        workspaceLockPid = await captureBackendPid(tx);
        workspaceLockAcquired();
        await workspaceLockGate;
      });
      await workspaceLockReady;

      let approvalRequest: Promise<Response> | undefined;
      let capPatchRequest: Promise<Response> | undefined;
      try {
        if (workspaceLockPid === undefined)
          throw new Error("Workspace lock backend pid missing");
        const approvalPromise = approvePendingAction(
          app,
          w,
          action.pendingActionId,
        );
        approvalRequest = approvalPromise;
        const approvalPid = await waitForLockBlockedBy(workspaceLockPid, {
          timeoutMs: 3000,
        });
        const admin = await createStaffUser("admin");
        mockAuthenticatedSession(admin.user);
        const capPatchPromise = patchMcpOAuthSettings(app, {
          [capField]: 3600,
        });
        capPatchRequest = capPatchPromise;
        await waitForLockBlockedBy(approvalPid, { timeoutMs: 3000 });

        const [beforeRelease] = await db
          .select({ cap: capColumn })
          .from(schema.instanceSettingTable);
        expect(beforeRelease?.cap).toBe(previousSettings.cap);

        releaseWorkspaceLock();
        const [approval, capPatch] = await Promise.all([
          approvalPromise,
          capPatchPromise,
        ]);
        expect(approval.status, await approval.clone().text()).toBe(200);
        expect(capPatch.status, await capPatch.clone().text()).toBe(200);
        const [afterPatch] = await db
          .select({ cap: capColumn })
          .from(schema.instanceSettingTable);
        expect(afterPatch?.cap).toBe(3600);
        const members = await db
          .select({ userId: schema.workspaceUserTable.userId })
          .from(schema.workspaceUserTable)
          .where(
            and(
              eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
              eq(schema.workspaceUserTable.userId, target.id),
            ),
          );
        expect(members).toHaveLength(1);
      } finally {
        releaseWorkspaceLock();
        await heldWorkspaceLock;
        if (approvalRequest) await approvalRequest.catch(() => undefined);
        if (capPatchRequest) await capPatchRequest.catch(() => undefined);
      }
    },
  );

  it("refuses a resend after the approved invitation is cancelled", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `stale-${randomUUID()}@example.test`;
    const initial = await browserRequest(app, w, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, role: "member" },
    });
    expect(initial.status).toBe(200);
    const [invitation] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    if (!invitation) throw new Error("invitation missing");
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, resend: true },
      idempotencyKey: randomUUID(),
    });
    expect(request.status).toBe(202);
    const receiptText = await request.text();
    expect(receiptText).not.toContain(invitation.id);
    const action = JSON.parse(receiptText) as { pendingActionId: string };
    await db
      .update(schema.invitationTable)
      .set({ status: "rejected" })
      .where(eq(schema.invitationTable.id, invitation.id));
    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    expect(rows).toHaveLength(1);
    sendEmail.mockRestore();
  });

  it("refuses a resend that expires while its row is locked", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `expiry-race-${randomUUID()}@example.test`;
    const initial = await browserRequest(app, w, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, role: "member" },
    });
    expect(initial.status).toBe(200);
    const [invitation] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    if (!invitation) throw new Error("invitation missing");
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, resend: true },
      idempotencyKey: randomUUID(),
    });
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    await persistSession(w.manager.id);
    await db
      .update(schema.invitationTable)
      .set({ expiresAt: new Date(Date.now() + 1000) })
      .where(eq(schema.invitationTable.id, invitation.id));
    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    let approval: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      await tx
        .select()
        .from(schema.invitationTable)
        .where(eq(schema.invitationTable.id, invitation.id))
        .for("update");
      approval = approvePendingAction(app, w, action.pendingActionId);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    if (!approval) throw new Error("approval not started");
    expect((await approval).status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
    sendEmail.mockRestore();
  });

  it("refuses an approved new invitation if a pending invitation appeared later", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `new-stale-${randomUUID()}@example.test`;
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, role: "member", resend: true },
      idempotencyKey: randomUUID(),
    });
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    const initial = await browserRequest(app, w, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, role: "member" },
    });
    expect(initial.status).toBe(200);
    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
    expect(sendEmail).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    expect(rows).toHaveLength(1);
    sendEmail.mockRestore();
  });

  it("sends one invitation when two approvals race", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const email = `concurrent-${randomUUID()}@example.test`;
    const request = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/invitations`,
      body: { email, role: "member" },
      idempotencyKey: randomUUID(),
    });
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    await persistSession(w.manager.id);
    const sendEmail = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const responses = await Promise.all([
      approvePendingAction(app, w, action.pendingActionId),
      approvePendingAction(app, w, action.pendingActionId),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    expect(sendEmail).toHaveBeenCalledOnce();
    const rows = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.email, email));
    expect(rows).toHaveLength(1);
    sendEmail.mockRestore();
  });

  it("reports a pending-action request audit failure after committing its receipt", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    await db.execute(
      sql.raw(
        `CREATE FUNCTION fail_pr1540_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'pending_action.requested' THEN RAISE EXCEPTION 'test audit failure'; END IF; RETURN NEW; END; $$`,
      ),
    );
    await db.execute(
      sql.raw(
        "CREATE TRIGGER fail_pr1540_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_pr1540_audit()",
      ),
    );
    const metric = vi.spyOn(observability, "recordAuditWriteFailure");
    try {
      const response = await postMemberDirect(
        app,
        token.grantId,
        w.workspaceId,
        target.id,
      );
      expect(response.status).toBe(202);
      const alerts = await db
        .select()
        .from(schema.notificationTable)
        .where(eq(schema.notificationTable.type, "audit_write_failed"));
      expect(alerts.length).toBeGreaterThan(0);
      expect(metric).toHaveBeenCalledWith("mutation");
    } finally {
      metric.mockRestore();
      await db.execute(sql.raw("DROP TRIGGER fail_pr1540_audit ON audit_log"));
      await db.execute(sql.raw("DROP FUNCTION fail_pr1540_audit()"));
    }
  });

  it("invalidates an MCP action when its OAuth key is narrowed and does not revive it", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    const keyId = (await grantPrincipal(token.grantId)).apiKeyId;
    const [key] = await db
      .select({ permissions: schema.apikeyTable.permissions })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, keyId));
    if (!key?.permissions) throw new Error("key permissions missing");
    const permissions = JSON.parse(key.permissions) as Record<string, string[]>;
    const narrow = {
      ...permissions,
      workspace: (permissions.workspace ?? []).filter(
        (item) => item !== "manage_members",
      ),
    };
    const update = (value: Record<string, string[]>) =>
      withExplicitCredentialMutation(
        { kind: "api_key", route: "/api-key/update" },
        () =>
          auth.api.updateApiKey({
            body: { keyId, userId: w.manager.id, permissions: value },
          }),
      );
    await update(narrow);
    const [stored] = await db
      .select({ state: schema.pendingActionTable.state })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, action.pendingActionId));
    expect(stored?.state).toBe("invalidated");
    await update(permissions);
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
  });

  it("refuses approval when remote OAuth is disabled", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false })
      .where(eq(schema.instanceSettingTable.id, "singleton"));
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
    const members = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(members).toHaveLength(0);
  });

  it.each(["deleted", "rank raised"])(
    "refuses approval when the target role is %s",
    async (change) => {
      const w = await organisationWorld();
      const { app } = createApp();
      const token = await connectManager(app, w);
      const target = await memberTarget();
      const key = `temporary-${randomUUID()}`;
      const [role] = await db
        .insert(schema.roleTable)
        .values({
          scope: "workspace",
          workspaceId: w.workspaceId,
          key,
          name: key,
          rank: 1,
          capabilities: [],
        })
        .returning();
      if (!role) throw new Error("role missing");
      const request = await remoteRequest(app, token.grantId, {
        method: "POST",
        path: `/api/workspace/${w.workspaceId}/members`,
        body: { userId: target.id, role: key },
        idempotencyKey: randomUUID(),
      });
      expect(request.status).toBe(202);
      const action = (await request.json()) as { pendingActionId: string };
      if (change === "deleted")
        await db
          .delete(schema.roleTable)
          .where(eq(schema.roleTable.id, role.id));
      else
        await db
          .update(schema.roleTable)
          .set({ rank: 100000 })
          .where(eq(schema.roleTable.id, role.id));
      const approval = await approvePendingAction(
        app,
        w,
        action.pendingActionId,
      );
      expect(approval.status).toBeGreaterThanOrEqual(400);
      const members = await db
        .select()
        .from(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
            eq(schema.workspaceUserTable.userId, target.id),
          ),
        );
      expect(members).toHaveLength(0);
    },
  );

  it("does not add the target twice when they join before approval", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    const joined = await browserRequest(app, w, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      body: { userId: target.id, role: "member" },
    });
    expect(joined.status).toBe(200);
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBe(409);
    const members = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(members).toHaveLength(1);
  });

  it("refuses approval after the requester is deactivated", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const target = await memberTarget();
    const request = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      target.id,
    );
    expect(request.status).toBe(202);
    const action = (await request.json()) as { pendingActionId: string };
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.userId, w.manager.id));
    const approval = await approvePendingAction(app, w, action.pendingActionId);
    expect(approval.status).toBeGreaterThanOrEqual(400);
    const members = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, target.id),
        ),
      );
    expect(members).toHaveLength(0);
  });

  it("rechecks the requester's workspace capability and reach before approval", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const demotedTarget = await memberTarget();
    const demotedRequest = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      demotedTarget.id,
    );
    expect(demotedRequest.status, await demotedRequest.clone().text()).toBe(
      202,
    );
    const demotedAction = (await demotedRequest.json()) as {
      pendingActionId: string;
    };
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const demotedApproval = await approvePendingAction(
      app,
      w,
      demotedAction.pendingActionId,
    );
    expect(demotedApproval.status).toBe(409);
    const [demotedStoredAction] = await db
      .select({
        state: schema.pendingActionTable.state,
        invalidationReason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, demotedAction.pendingActionId));
    expect(demotedStoredAction).toEqual({
      state: "invalidated",
      invalidationReason: "capability_removed",
    });
    const demotedMemberships = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, demotedTarget.id),
        ),
      );
    expect(demotedMemberships).toHaveLength(0);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "manager" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const unreachableTarget = await memberTarget();
    const unreachableRequest = await postMemberDirect(
      app,
      token.grantId,
      w.workspaceId,
      unreachableTarget.id,
    );
    expect(
      unreachableRequest.status,
      await unreachableRequest.clone().text(),
    ).toBe(202);
    const unreachableAction = (await unreachableRequest.json()) as {
      pendingActionId: string;
    };
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, w.manager.id),
        ),
      );
    const unreachableApproval = await approvePendingAction(
      app,
      w,
      unreachableAction.pendingActionId,
    );
    expect(unreachableApproval.status).toBe(409);
    const [unreachableStoredAction] = await db
      .select({
        state: schema.pendingActionTable.state,
        invalidationReason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(
        eq(schema.pendingActionTable.id, unreachableAction.pendingActionId),
      );
    expect(unreachableStoredAction).toEqual({
      state: "invalidated",
      invalidationReason: "capability_removed",
    });
    const unreachableMemberships = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, unreachableTarget.id),
        ),
      );
    expect(unreachableMemberships).toHaveLength(0);
  });

  it("does not execute after the request expires or is cancelled", async () => {
    const w = await organisationWorld();
    const { app } = createApp();
    const token = await connectManager(app, w);
    const expiredTarget = await memberTarget();
    const expiredRequest = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey: randomUUID(),
      body: { userId: expiredTarget.id, role: "member" },
    });
    const expiredAction = (await expiredRequest.json()) as {
      pendingActionId: string;
    };
    await db
      .update(schema.pendingActionTable)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.pendingActionTable.id, expiredAction.pendingActionId));
    const expiredApproval = await approvePendingAction(
      app,
      w,
      expiredAction.pendingActionId,
    );
    expect(expiredApproval.status).toBe(200);
    expect(await expiredApproval.json()).toMatchObject({
      id: expiredAction.pendingActionId,
      state: "expired",
    });

    const cancelledTarget = await memberTarget();
    const cancelledRequest = await remoteRequest(app, token.grantId, {
      method: "POST",
      path: `/api/workspace/${w.workspaceId}/members`,
      idempotencyKey: randomUUID(),
      body: { userId: cancelledTarget.id, role: "member" },
    });
    const cancelledAction = (await cancelledRequest.json()) as {
      pendingActionId: string;
    };
    mockAuthenticatedSession(w.manager);
    const cancellation = await app.request(
      `/api/me/pending-actions/${cancelledAction.pendingActionId}/cancel`,
      {
        method: "POST",
        headers: jsonHeaders(),
      },
    );
    expect(cancellation.status).toBe(200);
    const cancelledApproval = await approvePendingAction(
      app,
      w,
      cancelledAction.pendingActionId,
    );
    expect(cancelledApproval.status).toBe(409);
    const remainingMemberships = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          inArray(schema.workspaceUserTable.userId, [
            expiredTarget.id,
            cancelledTarget.id,
          ]),
        ),
      );
    expect(remainingMemberships).toHaveLength(0);
  });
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
    // The requester opens the approval page. Reading it once locked a row in a read-only
    // transaction and answered 500 for every deletion requested through MCP.
    mockAuthenticatedSession(w.manager);
    const calendarDeleteRead = await app.request(
      `/api/me/pending-actions/${calendarDelete.pendingActionId}`,
    );
    expect(
      calendarDeleteRead.status,
      await calendarDeleteRead.clone().text(),
    ).toBe(200);
    expect(await calendarDeleteRead.json()).toMatchObject({
      targetWorkspaceId: w.workspaceId,
    });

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
    const memberAction = (await callWave("add_workspace_member", {
      idempotencyKey: `wave3-member-${suffix}`,
      workspaceId: w.workspaceId,
      userId: workspaceTarget.id,
      role: "member",
    })) as { status: string; pendingActionId: string };
    expect(memberAction.status).toBe("request_recorded");
    expect(memberAction.pendingActionId).toEqual(expect.any(String));
    const membershipBeforeApproval = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, w.workspaceId),
          eq(schema.workspaceUserTable.userId, workspaceTarget.id),
        ),
      );
    expect(membershipBeforeApproval).toHaveLength(0);
    const memberApproval = await approvePendingAction(
      app,
      w,
      memberAction.pendingActionId,
    );
    expect(memberApproval.status, await memberApproval.clone().text()).toBe(
      200,
    );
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
    })) as {
      status: string;
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
    expect(invited.status).toBe("request_recorded");
    expect(invited.pendingActionId).toEqual(expect.any(String));
    expect(invited.summary).toMatchObject({
      email: waveInviteEmail,
      role: "member",
    });
    const [storedWaveInviteBeforeApproval] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, waveInviteEmail),
        ),
      );
    expect(storedWaveInviteBeforeApproval).toBeUndefined();
    const inviteApproval = await approvePendingAction(
      app,
      w,
      invited.pendingActionId,
    );
    expect(inviteApproval.status, await inviteApproval.clone().text()).toBe(
      200,
    );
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
      const approvalWrite =
        audit[0] === "membership.changed" || audit[0] === "invitation.sent";
      await expectAuditActor({
        action: audit[0],
        entityId: audit[1],
        actorType: approvalWrite ? "person" : "api_key",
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
    expect(inviteFirst.status, await inviteFirst.clone().text()).toBe(202);
    const invited = (await inviteFirst.json()) as {
      pendingActionId: string;
      action: string;
      summary: Record<string, unknown>;
    };
    expect(invited.action).toBe("mcp_destructive");
    expect(invited.summary).toMatchObject({
      kind: "workspace_invitation",
      email: invitationEmail,
      role: "member",
      resend: false,
    });
    const storedInvite = await db
      .select({ responseBody: idempotencyKeyTable.responseBody })
      .from(idempotencyKeyTable)
      .where(eq(idempotencyKeyTable.key, invitationKey));
    expect(storedInvite).toHaveLength(1);
    expect(JSON.stringify(storedInvite[0]?.responseBody)).not.toContain(
      invitationEmail,
    );
    const [pendingInvite] = await db
      .select()
      .from(schema.pendingActionTable)
      .where(eq(schema.pendingActionTable.id, invited.pendingActionId));
    const inviteeHash = createHash("sha256")
      .update(invitationEmail.trim().toLowerCase())
      .digest("hex");
    expect(pendingInvite?.targetIds).toEqual([w.workspaceId, inviteeHash]);
    const [beforeApproval] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, invitationEmail),
        ),
      );
    expect(beforeApproval).toBeUndefined();
    const inviteRepeat = await remoteRequest(
      app,
      token.grantId,
      invitationInput,
    );
    expect(inviteRepeat.status, await inviteRepeat.clone().text()).toBe(202);
    expect(inviteRepeat.headers.get("idempotent-replayed")).toBe("true");
    expect(await inviteRepeat.json()).toEqual(invited);
    const firstInviteApproval = await approvePendingAction(
      app,
      w,
      invited.pendingActionId,
    );
    expect(
      firstInviteApproval.status,
      await firstInviteApproval.clone().text(),
    ).toBe(200);
    const [approvedInvite] = await db
      .select({ id: schema.invitationTable.id })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, invitationEmail),
        ),
      );
    expect(approvedInvite?.id).toEqual(expect.any(String));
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
    expect(resendFirst.status, await resendFirst.clone().text()).toBe(202);
    const resent = (await resendFirst.json()) as {
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
    expect(resent.summary).toMatchObject({
      kind: "workspace_invitation",
      email: invitationEmail,
      role: "member",
      resend: true,
    });
    const resendReplay = await remoteRequest(app, token.grantId, resendInput);
    expect(resendReplay.status, await resendReplay.clone().text()).toBe(202);
    expect(resendReplay.headers.get("idempotent-replayed")).toBe("true");
    expect(await resendReplay.json()).toEqual(resent);
    const [beforeResendApproval] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(
        and(
          eq(schema.invitationTable.workspaceId, w.workspaceId),
          eq(schema.invitationTable.email, invitationEmail),
        ),
      );
    const resendSendSpy = vi.spyOn(
      invitationEmailModule,
      "sendNativeWorkspaceInvitationEmail",
    );
    const resendApproval = await approvePendingAction(
      app,
      w,
      resent.pendingActionId,
    );
    expect(resendApproval.status, await resendApproval.clone().text()).toBe(
      200,
    );
    expect(resendSendSpy).toHaveBeenCalledOnce();
    resendSendSpy.mockRestore();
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
    const [afterResendApproval] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    expect(afterResendApproval?.expiresAt.getTime()).toBeGreaterThan(
      beforeResendApproval?.expiresAt.getTime() ?? 0,
    );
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
    const sendSpy = vi
      .spyOn(invitationEmailModule, "sendNativeWorkspaceInvitationEmail")
      .mockRejectedValueOnce(new Error("mail provider failure"));
    const failWindowFirst = await remoteRequest(
      app,
      token.grantId,
      failWindowInput,
    );
    expect(failWindowFirst.status, await failWindowFirst.clone().text()).toBe(
      202,
    );
    const failWindowFirstBody = (await failWindowFirst.json()) as {
      pendingActionId: string;
      summary: Record<string, unknown>;
    };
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
    expect(storedFailWindow?.responseStatus).toBe(202);
    expect(
      (storedFailWindow?.expiresAt.getTime() ?? 0) - Date.now(),
    ).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(JSON.stringify(storedFailWindow?.responseBody)).not.toContain(
      invitationEmail,
    );
    expect(storedFailWindow?.responseBody).toMatchObject({
      pendingActionId: failWindowFirstBody.pendingActionId,
      action: "mcp_destructive",
    });
    const [beforeFailWindowApproval] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    expect(beforeFailWindowApproval?.expiresAt.getTime()).toBe(
      beforeFailWindow?.expiresAt.getTime(),
    );
    const failWindowApproval = await approvePendingAction(
      app,
      w,
      failWindowFirstBody.pendingActionId,
    );
    expect(
      failWindowApproval.status,
      await failWindowApproval.clone().text(),
    ).toBe(200);
    expect(await failWindowApproval.json()).toMatchObject({
      id: failWindowFirstBody.pendingActionId,
      state: "executed",
    });
    expect(sendSpy).toHaveBeenCalledOnce();
    const [afterFailWindowApproval] = await db
      .select({ expiresAt: schema.invitationTable.expiresAt })
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitationId));
    expect(afterFailWindowApproval?.expiresAt.getTime()).toBeGreaterThan(
      beforeFailWindow?.expiresAt.getTime() ?? 0,
    );
    const sendsAfterApproval = sendSpy.mock.calls.length;
    const failWindowRetry = await remoteRequest(
      app,
      token.grantId,
      failWindowInput,
    );
    expect(failWindowRetry.status, await failWindowRetry.clone().text()).toBe(
      202,
    );
    expect(failWindowRetry.headers.get("idempotent-replayed")).toBe("true");
    expect(await failWindowRetry.json()).toMatchObject(failWindowFirstBody);
    expect(sendSpy.mock.calls.length).toBe(sendsAfterApproval);
    expect(
      await countRows({ action: "invitation.sent", entityId: invitationId }),
    ).toBe(3);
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
    expect(cancelledReplay.status).toBe(202);
    expect(cancelledReplay.headers.get("idempotent-replayed")).toBe("true");
    expect(await cancelledReplay.json()).toMatchObject({
      pendingActionId: resent.pendingActionId,
      summary: { email: invitationEmail },
    });

    const changedInvite = await remoteRequest(app, token.grantId, {
      ...resendInput,
      body: { email: invitationEmail, role: "viewer", resend: true },
    });
    expect(changedInvite.status, await changedInvite.clone().text()).toBe(422);
    expect(await changedInvite.text()).toContain("idempotency_key_reused");

    // Requests and approvals above share the person's ten invitations a minute.
    await resetSharedAuthRateLimit("invite", w.manager.id, {
      window: 60,
      max: 10,
    });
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
