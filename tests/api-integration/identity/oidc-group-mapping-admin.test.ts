import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auth } from "../../../apps/api/src/auth";
import { consumeOidcGroupMappingProof } from "../../../apps/api/src/auth/step-up-service";
import db, { schema } from "../../../apps/api/src/database";
import { encryptIdentityClientSecret } from "../../../apps/api/src/identity/client-secret";
import { projectMembershipKeys } from "../../../apps/api/src/identity/membership-projection";
import { oidcGroupMappingAdminRouter } from "../../../apps/api/src/identity/oidc-group-mapping-admin";
import * as identityRepository from "../../../apps/api/src/identity/repository";
import { createApp } from "../../../apps/api/src/index";
import { createPendingAction } from "../../../apps/api/src/pending-action/service";
import {
  ensureInternalOrganisation,
  ensureStaffPersonForUser,
} from "../../../apps/api/src/utils/seed-internal-organisation";
import * as websocket from "../../../apps/api/src/ws";
import { mockAuthenticatedSession } from "../helpers/auth";
import { csrfRequest } from "../helpers/csrf";
import { resetTestDatabase } from "../helpers/database";
import { createImpersonatingAdmin } from "../helpers/impersonator";
import { enableSecurityConfirmation } from "../helpers/step-up";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const bcrypt = apiRequire("bcryptjs") as {
  hash(value: string, rounds: number): Promise<string>;
};

const ADMIN_ID = "oidc-group-mapping-admin";
const SECOND_ADMIN_ID = "oidc-group-mapping-admin-two";
const CONNECTION_ID = "oidc-group-mapping-connection";
const WORKSPACE_ID = "oidc-group-mapping-workspace";
const WORKSPACE_ROLE_ID = "oidc-group-mapping-role";
const CUSTOMER_ORGANISATION_ID = "oidc-group-mapping-customer-org";
const CUSTOMER_ROLE_ID = "oidc-group-mapping-customer-role";
const DIRECT_ROLE_ID = "oidc-group-mapping-direct-role";
const OTHER_ROLE_ID = "oidc-group-mapping-other-role";
const OVER_CEILING_ROLE_ID = "oidc-group-mapping-over-ceiling-role";
const PASSWORD = "Oidc-group-mapping-password-83!";
const ENCRYPTION_KEY = "d4".repeat(32);
const GROUP_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GROUP_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GROUP_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const originalEncryptionKey = process.env.TASKDESK_ENCRYPTION_KEY;
const originalPreviousEncryptionKey =
  process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;

function canonicalCustomerRoleValues() {
  return {
    scope: BUILT_IN_ROLES.customer.scope,
    workspaceId: null,
    key: BUILT_IN_ROLES.customer.key,
    rank: BUILT_IN_ROLES.customer.rank,
    capabilities: [...BUILT_IN_ROLES.customer.capabilities],
    isSystem: true,
    isEditable: false,
  };
}

async function expectCanonicalCustomerRole() {
  const [role] = await db
    .select({
      scope: schema.roleTable.scope,
      workspaceId: schema.roleTable.workspaceId,
      key: schema.roleTable.key,
      rank: schema.roleTable.rank,
      capabilities: schema.roleTable.capabilities,
      isSystem: schema.roleTable.isSystem,
      isEditable: schema.roleTable.isEditable,
    })
    .from(schema.roleTable)
    .where(eq(schema.roleTable.id, CUSTOMER_ROLE_ID));
  expect(role).toEqual({
    ...canonicalCustomerRoleValues(),
  });
}

async function setupAdmin(userId = ADMIN_ID, role = "admin") {
  const [admin] = await db
    .insert(schema.userTable)
    .values({
      id: userId,
      name: "OIDC Mapping Administrator",
      email: `${userId}@example.test`,
      role,
    })
    .returning();
  if (!admin) throw new Error("OIDC mapping administrator was not created");
  await ensureStaffPersonForUser(admin.id);
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, admin.id))
    .limit(1);
  if (!person) throw new Error("OIDC mapping administrator person is missing");
  const now = new Date();
  mockAuthenticatedSession(admin);
  await db.insert(schema.sessionTable).values({
    id: `session-${userId}`,
    token: `token-${userId}`,
    userId,
    portal: "agent",
    expiresAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.accountTable).values({
    id: `account-${userId}`,
    accountId: userId,
    providerId: "credential",
    userId,
    password: await bcrypt.hash(PASSWORD, 4),
  });
  return {
    admin,
    personId: person.id,
    sessionCookie: `__Host-tdk_agent_session=token-${userId}`,
  };
}

async function setupConnection() {
  const internal = await ensureInternalOrganisation();
  await db.insert(schema.workspaceTable).values({
    id: WORKSPACE_ID,
    organisationId: internal.id,
    name: "OIDC Mapping Workspace",
    slug: "oidc-mapping-workspace",
    createdAt: new Date(),
  });
  await db.insert(schema.roleTable).values([
    {
      id: WORKSPACE_ROLE_ID,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      key: "oidc-mapping-role",
      name: "OIDC Mapping Role",
      rank: 2,
      capabilities: [],
    },
    {
      id: DIRECT_ROLE_ID,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      key: "oidc-mapping-direct-role",
      name: "Direct Grant Role",
      rank: 1,
      capabilities: [],
    },
    {
      id: OTHER_ROLE_ID,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      key: "oidc-mapping-other-role",
      name: "Other OIDC Mapping Role",
      rank: 3,
      capabilities: [],
    },
    {
      id: OVER_CEILING_ROLE_ID,
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      key: "oidc-mapping-over-ceiling-role",
      name: "Over Ceiling Role",
      rank: 9,
      capabilities: [],
    },
  ]);
  await db.insert(schema.identityConnectionTable).values({
    id: CONNECTION_ID,
    providerType: "entra",
    portalScope: "agent",
    organisationId: null,
    defaultWorkspaceId: null,
    displayName: "OIDC Mapping Test Connection",
    issuer: "https://login.microsoftonline.com/tenant/v2.0",
    tenantId: "tenant",
    clientId: "oidc-mapping-test-client",
    clientSecret: encryptIdentityClientSecret(CONNECTION_ID, "test-secret"),
    redirectUri: "http://localhost:1337/api/auth/identity/callback",
    scopes: ["openid"],
    claimMapping: {},
    domainBindings: [],
    jitPolicy: { enabled: false, required_entra_app_role: "TaskDesk.User" },
    maxRoleRank: 5,
    enabled: true,
  });
}

async function setupCustomerConnection() {
  await db.insert(schema.organisationTable).values({
    id: CUSTOMER_ORGANISATION_ID,
    key: "oidc-mapping-customer",
    name: "OIDC Mapping Customer",
    isInternal: false,
    portalAccess: true,
  });
  await db.insert(schema.roleTable).values({
    id: CUSTOMER_ROLE_ID,
    name: "Customer",
    ...canonicalCustomerRoleValues(),
  });
  await db.insert(schema.identityConnectionTable).values({
    id: CONNECTION_ID,
    providerType: "entra",
    portalScope: "customer",
    organisationId: CUSTOMER_ORGANISATION_ID,
    defaultWorkspaceId: null,
    displayName: "OIDC Mapping Customer Connection",
    issuer: "https://login.microsoftonline.com/tenant/v2.0",
    tenantId: "tenant",
    clientId: "oidc-mapping-customer-client",
    clientSecret: encryptIdentityClientSecret(CONNECTION_ID, "test-secret"),
    redirectUri: "http://localhost:1337/api/auth/identity/callback",
    scopes: ["openid"],
    claimMapping: {},
    domainBindings: [],
    jitPolicy: { enabled: false, required_entra_app_role: "TaskDesk.User" },
    maxRoleRank: null,
    enabled: true,
  });
}

function createMappingApp() {
  const app = createApp().app;
  const routePath =
    "/api/instance/identity-connections/{id}/oidc-group-mappings";
  if (!app.routes.some((route) => route.path === routePath))
    app.route("/api/instance", oidcGroupMappingAdminRouter);
  return app;
}

async function issueProof(
  app: ReturnType<typeof createApp>["app"],
  sessionCookie: string,
  binding: Record<string, unknown>,
) {
  const challengeResponse = await csrfRequest(
    app,
    "/api/me/step-up/challenges",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(binding),
    },
    sessionCookie,
  );
  expect(challengeResponse.status).toBe(200);
  const challenge = (await challengeResponse.json()) as {
    challengeId: string;
    nonce: string;
  };
  const proofResponse = await csrfRequest(
    app,
    "/api/me/step-up",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...binding,
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        method: "password",
        password: PASSWORD,
      }),
    },
    sessionCookie,
  );
  expect(proofResponse.status).toBe(200);
  return ((await proofResponse.json()) as { token: string }).token;
}

async function waitForBlockedPid(client: Client, blockerPid: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await client.query<{ pid: number }>(
      `
        SELECT pid
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND $1 = ANY(pg_blocking_pids(pid))
        LIMIT 1
      `,
      [blockerPid],
    );
    const pid = result.rows[0]?.pid;
    if (pid !== undefined) return pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`No PostgreSQL session blocked by pid ${blockerPid}`);
}

function createRequest(externalGroupId: string): {
  configVersion: number;
  externalGroupId: string;
  roleId: string;
  scope: "workspace";
  scopeId: string;
} {
  return {
    configVersion: 1,
    externalGroupId,
    roleId: WORKSPACE_ROLE_ID,
    scope: "workspace",
    scopeId: WORKSPACE_ID,
  };
}

async function createMapping(
  app: ReturnType<typeof createApp>["app"],
  sessionCookie: string,
  request: {
    configVersion: number;
    externalGroupId: string;
    roleId: string;
    scope: "organisation" | "workspace";
    scopeId?: string;
    enabled?: boolean;
    externalGroupNameSnapshot?: string | null;
  },
) {
  const binding = {
    kind: "operation",
    operation: "oidc_group_mapping_create",
    connectionId: CONNECTION_ID,
    request,
  };
  const token = await issueProof(app, sessionCookie, binding);
  return csrfRequest(
    app,
    `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-taskdesk-step-up-token": token,
      },
      body: JSON.stringify(request),
    },
    sessionCookie,
  );
}

async function seedActiveMappingGrant(
  personId: string,
  mappingId: string,
  grantId: string,
) {
  const externalIdentityId = `external-${randomUUID()}`;
  await db.insert(schema.externalIdentityTable).values({
    id: externalIdentityId,
    identityConnectionId: CONNECTION_ID,
    personId,
    userId: ADMIN_ID,
    issuer: "https://login.microsoftonline.com/tenant/v2.0",
    subject: `subject-${randomUUID()}`,
    userNameSnapshot: "mapping-test@example.test",
    emailSnapshot: "mapping-test@example.test",
    active: true,
    provisionedVia: "jit",
  });
  await db.insert(schema.membershipGrantTable).values({
    id: grantId,
    personId,
    scope: "workspace",
    scopeId: WORKSPACE_ID,
    roleId: WORKSPACE_ROLE_ID,
    sourceKind: "oidc_group",
    externalIdentityId,
    identityConnectionId: CONNECTION_ID,
    oidcGroupMappingId: mappingId,
  });
  await db.transaction((tx) =>
    projectMembershipKeys(tx, [
      { personId, scope: "workspace", scopeId: WORKSPACE_ID },
    ]),
  );
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetTestDatabase();
  await enableSecurityConfirmation();
  await db.insert(schema.instanceSettingTable).values({
    id: "singleton",
    setupCompletedAt: new Date(),
  });
  process.env.TASKDESK_ENCRYPTION_KEY = ENCRYPTION_KEY;
  delete process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalEncryptionKey === undefined)
    delete process.env.TASKDESK_ENCRYPTION_KEY;
  else process.env.TASKDESK_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalPreviousEncryptionKey === undefined)
    delete process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;
  else
    process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS =
      originalPreviousEncryptionKey;
});

describe("IP-34 OIDC group mapping administration", () => {
  it("reads OIDC-only options while preserving SCIM missing-child denial", async () => {
    await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const base = `/api/instance/identity-connections/${CONNECTION_ID}`;
    const targets = await app.request(
      `${base}/oidc-group-mappings/mapping-options`,
    );
    expect(targets.status).toBe(200);
    expect(targets.headers.get("Cache-Control")).toBe("no-store");
    expect(await targets.json()).toMatchObject({
      kind: "agent_targets",
      data: expect.arrayContaining([
        { id: WORKSPACE_ID, name: "OIDC Mapping Workspace" },
      ]),
    });
    const roles = await app.request(
      `${base}/oidc-group-mappings/mapping-options?workspaceId=${WORKSPACE_ID}`,
    );
    expect(roles.status).toBe(200);
    expect(await roles.json()).toMatchObject({
      kind: "agent_roles",
      data: expect.arrayContaining([
        expect.objectContaining({ id: WORKSPACE_ROLE_ID }),
      ]),
    });
    expect((await app.request(`${base}/scim/mapping-options`)).status).toBe(
      404,
    );
    expect(
      (
        await app.request(
          `${base}/oidc-group-mappings/mapping-options?cursor=invalid`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "/api/instance/identity-connections/missing/oidc-group-mappings/mapping-options",
        )
      ).status,
    ).toBe(404);
    const nonAdmin = await setupAdmin("oidc-options-member", "member");
    mockAuthenticatedSession(nonAdmin.admin);
    expect(
      (await app.request(`${base}/oidc-group-mappings/mapping-options`)).status,
    ).toBe(403);
  });

  it("rejects explicit customer scopeId in both step-up endpoints", async () => {
    const { sessionCookie } = await setupAdmin();
    await setupCustomerConnection();
    const app = createMappingApp();
    const request = {
      configVersion: 1,
      externalGroupId: GROUP_A,
      roleId: CUSTOMER_ROLE_ID,
      scope: "organisation",
      scopeId: CUSTOMER_ORGANISATION_ID,
      enabled: true,
    };
    const challenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "oidc_group_mapping_create",
          connectionId: CONNECTION_ID,
          request,
        }),
      },
      sessionCookie,
    );
    expect(challenge.status).toBe(422);
    const proof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "oidc_group_mapping_create",
          connectionId: CONNECTION_ID,
          request,
          challengeId: "invalid",
          nonce: "n".repeat(43),
          method: "password",
          password: PASSWORD,
        }),
      },
      sessionCookie,
    );
    expect(proof.status).toBe(422);
  });

  it("IP-34 rejects persisted customer-role capability corruption on every mapping boundary", async () => {
    const { sessionCookie } = await setupAdmin();
    await setupCustomerConnection();
    const app = createMappingApp();
    const createRequest = {
      configVersion: 1,
      externalGroupId: GROUP_A,
      roleId: CUSTOMER_ROLE_ID,
      scope: "organisation" as const,
      enabled: false,
    };
    const created = await createMapping(app, sessionCookie, createRequest);
    expect(created.status).toBe(201);
    const payload = (await created.json()) as { data: { id: string } };
    const mappingId = payload.data.id;
    const enableRequest = { configVersion: 2, enabled: true };
    const enableToken = await issueProof(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId,
      request: enableRequest,
    });
    await db
      .update(schema.roleTable)
      .set({ capabilities: ["instance:admin"] })
      .where(eq(schema.roleTable.id, CUSTOMER_ROLE_ID));

    const eventIdsBeforeFailure = await db
      .select({ id: schema.provisioningEventTable.id })
      .from(schema.provisioningEventTable)
      .where(
        eq(schema.provisioningEventTable.identityConnectionId, CONNECTION_ID),
      );
    const read = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      { headers: { cookie: sessionCookie } },
    );
    expect(read.status).toBe(503);

    const enable = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${mappingId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": enableToken,
        },
        body: JSON.stringify(enableRequest),
      },
      sessionCookie,
    );
    expect(enable.status).toBe(422);
    const enableTokenHash = createHash("sha256")
      .update(Buffer.from(enableToken, "base64url"))
      .digest();
    const [enableProof] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.tokenHash, enableTokenHash));
    expect(enableProof?.state).toBe("issued");
    const [enableConsumption] = await db
      .select({ consumedAt: schema.stepUpConfirmationTable.consumedAt })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.tokenHash, enableTokenHash));
    expect(enableConsumption?.consumedAt).toBeNull();

    await db
      .update(schema.roleTable)
      .set(canonicalCustomerRoleValues())
      .where(eq(schema.roleTable.id, CUSTOMER_ROLE_ID));
    await expectCanonicalCustomerRole();
    const editRequest = {
      configVersion: 2,
      externalGroupNameSnapshot: "Customer group",
    };
    const editToken = await issueProof(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId,
      request: editRequest,
    });
    await db
      .update(schema.roleTable)
      .set({ capabilities: { malformed: true } })
      .where(eq(schema.roleTable.id, CUSTOMER_ROLE_ID));
    const edit = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${mappingId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": editToken,
        },
        body: JSON.stringify(editRequest),
      },
      sessionCookie,
    );
    expect(edit.status).toBe(422);
    const editTokenHash = createHash("sha256")
      .update(Buffer.from(editToken, "base64url"))
      .digest();
    const [editProof] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.tokenHash, editTokenHash));
    expect(editProof?.state).toBe("issued");
    const [editConsumption] = await db
      .select({ consumedAt: schema.stepUpConfirmationTable.consumedAt })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.tokenHash, editTokenHash));
    expect(editConsumption?.consumedAt).toBeNull();

    await db
      .update(schema.roleTable)
      .set({ capabilities: ["unknown:capability"] })
      .where(eq(schema.roleTable.id, CUSTOMER_ROLE_ID));
    const malformedRead = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      { headers: { cookie: sessionCookie } },
    );
    expect(malformedRead.status).toBe(503);
    const invalidCreateRequest = {
      ...createRequest,
      configVersion: 2,
      externalGroupId: GROUP_B,
    };
    const proofIdsBeforeInvalidCreate = await db
      .select({ id: schema.stepUpConfirmationTable.id })
      .from(schema.stepUpConfirmationTable);
    const invalidChallenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "oidc_group_mapping_create",
          connectionId: CONNECTION_ID,
          request: invalidCreateRequest,
        }),
      },
      sessionCookie,
    );
    expect(invalidChallenge.status).toBe(422);
    const invalidCreate = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": "unusable-step-up-token",
        },
        body: JSON.stringify(invalidCreateRequest),
      },
      sessionCookie,
    );
    expect(invalidCreate.status).toBe(422);
    expect(
      await db
        .select({ id: schema.stepUpConfirmationTable.id })
        .from(schema.stepUpConfirmationTable),
    ).toEqual(proofIdsBeforeInvalidCreate);

    expect(
      await db
        .select({ enabled: schema.oidcGroupMappingTable.enabled })
        .from(schema.oidcGroupMappingTable)
        .where(eq(schema.oidcGroupMappingTable.id, mappingId)),
    ).toEqual([{ enabled: false }]);
    expect(
      await db
        .select({ id: schema.oidcGroupMappingTable.id })
        .from(schema.oidcGroupMappingTable)
        .where(eq(schema.oidcGroupMappingTable.externalGroupId, GROUP_B)),
    ).toEqual([]);
    expect(
      await db
        .select({ id: schema.membershipGrantTable.id })
        .from(schema.membershipGrantTable)
        .where(
          eq(schema.membershipGrantTable.identityConnectionId, CONNECTION_ID),
        ),
    ).toEqual([]);
    expect(
      await db
        .select({ configVersion: schema.identityConnectionTable.configVersion })
        .from(schema.identityConnectionTable)
        .where(eq(schema.identityConnectionTable.id, CONNECTION_ID)),
    ).toEqual([{ configVersion: 2 }]);
    expect(
      await db
        .select({ id: schema.provisioningEventTable.id })
        .from(schema.provisioningEventTable)
        .where(
          eq(schema.provisioningEventTable.identityConnectionId, CONNECTION_ID),
        ),
    ).toEqual(eventIdsBeforeFailure);
  });

  it("strictly validates targets, binds PA-15 to the exact body, and creates no grant before login", async () => {
    const { personId, sessionCookie } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const request = createRequest(GROUP_A);
    const invalid = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": "unusable-step-up-token",
        },
        body: JSON.stringify({ ...request, organisationId: "attacker-choice" }),
      },
      sessionCookie,
    );
    expect(invalid.status).toBe(400);

    const tooPowerful = {
      ...request,
      roleId: OVER_CEILING_ROLE_ID,
    };
    const overCeilingChallenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "oidc_group_mapping_create",
          connectionId: CONNECTION_ID,
          request: tooPowerful,
        }),
      },
      sessionCookie,
    );
    expect(overCeilingChallenge.status).toBe(422);

    const binding = {
      kind: "operation",
      operation: "oidc_group_mapping_create",
      connectionId: CONNECTION_ID,
      request,
    };
    const token = await issueProof(app, sessionCookie, binding);
    const path = `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`;
    const altered = await csrfRequest(
      app,
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({
          ...request,
          externalGroupNameSnapshot: "Changed after proof",
        }),
      },
      sessionCookie,
    );
    expect(altered.status).toBe(403);

    // A wrong body does not consume the proof: the exact authorized body can still commit.
    const exact = await csrfRequest(
      app,
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(exact.status).toBe(201);
    const payload = (await exact.json()) as {
      configVersion: number;
      data: {
        externalGroupId: string;
        enabled: boolean;
        externalGroupNameSnapshot: string | null;
      };
    };
    expect(payload.configVersion).toBe(2);
    expect(payload.data).toMatchObject({
      externalGroupId: GROUP_A,
      enabled: true,
      externalGroupNameSnapshot: null,
    });
    const replay = await csrfRequest(
      app,
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(replay.status).toBe(409);
    const replayConsume = await db.transaction((tx) =>
      consumeOidcGroupMappingProof(tx, {
        token,
        personId,
        sessionId: `session-${ADMIN_ID}`,
        connectionId: CONNECTION_ID,
        request: {
          ...request,
          externalGroupNameSnapshot: null,
          enabled: true,
        },
        operation: "oidc_group_mapping_create",
      }),
    );
    expect(replayConsume).toBeNull();

    const foreign = await csrfRequest(
      app,
      `${path}/foreign-mapping-id`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": "unusable-step-up-token",
        },
        body: JSON.stringify({ configVersion: 2, enabled: false }),
      },
      sessionCookie,
    );
    expect(foreign.status).toBe(404);

    const listed = await app.request(path, {
      method: "GET",
      headers: { cookie: sessionCookie },
    });
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    const listBody = await listed.text();
    expect(listBody).toContain(GROUP_A);
    expect(listBody).not.toContain("test-secret");
    expect(listBody).not.toContain("clientSecret");

    const grants = await db
      .select({ id: schema.membershipGrantTable.id })
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.identityConnectionId, CONNECTION_ID),
      );
    expect(grants).toEqual([]);
  });

  it("refuses API-key and impersonation credentials on the admin routes", async () => {
    const { admin } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const rawKey = `taskdesk_test_${randomUUID()}`;
    const hashedKey = createHash("sha256")
      .update(rawKey)
      .digest()
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      referenceId: admin.id,
      userId: admin.id,
      key: hashedKey,
      name: "OIDC group mapping credential probe",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });

    const apiKeyRead = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      { headers: { "x-api-key": rawKey } },
    );
    expect(apiKeyRead.status).toBe(403);
    expect(await apiKeyRead.text()).toContain("session_required");
    const apiKeyOptions = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/mapping-options`,
      { headers: { "x-api-key": rawKey } },
    );
    expect(apiKeyOptions.status).toBe(403);
    expect(await apiKeyOptions.text()).toContain("session_required");
    const apiKeyWrite = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
      {
        method: "POST",
        headers: {
          "x-api-key": rawKey,
          "x-taskdesk-step-up-token": "unusable-step-up-token",
          "content-type": "application/json",
        },
        body: JSON.stringify(createRequest(GROUP_A)),
      },
    );
    expect(apiKeyWrite.status).toBe(403);
    expect(await apiKeyWrite.text()).toContain("session_required");

    mockAuthenticatedSession(admin, {
      impersonatedBy: await createImpersonatingAdmin(),
    });
    const impersonatedRead = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
    );
    expect(impersonatedRead.status).toBe(403);
    expect(await impersonatedRead.text()).toContain("session_required");

    const nonAdmin = await setupAdmin("oidc-group-mapping-non-admin", "member");
    mockAuthenticatedSession(nonAdmin.admin);
    const deniedAdminRead = await app.request(
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
    );
    expect(deniedAdminRead.status).toBe(403);
    const deniedChallenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "oidc_group_mapping_create",
          connectionId: CONNECTION_ID,
          request: createRequest(GROUP_A),
        }),
      },
      nonAdmin.sessionCookie,
    );
    expect(deniedChallenge.status).toBe(403);
  });

  it("IP-22 retires only the changed mapping's OIDC grants and reprojects other sources", async () => {
    const { personId, sessionCookie } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const created = await createMapping(
      app,
      sessionCookie,
      createRequest(GROUP_A),
    );
    expect(created.status).toBe(201);
    const payload = (await created.json()) as {
      data: { id: string };
      configVersion: number;
    };
    const mappingAId = payload.data.id;
    const mappingBId = "oidc-mapping-preserved-row";
    await db.insert(schema.oidcGroupMappingTable).values({
      id: mappingBId,
      identityConnectionId: CONNECTION_ID,
      externalGroupId: GROUP_B,
      roleId: OTHER_ROLE_ID,
      scope: "workspace",
      scopeId: WORKSPACE_ID,
      enabled: true,
    });
    const [identity] = await db
      .insert(schema.externalIdentityTable)
      .values({
        id: "oidc-mapping-test-external-identity",
        identityConnectionId: CONNECTION_ID,
        personId,
        userId: ADMIN_ID,
        issuer: "https://login.microsoftonline.com/tenant/v2.0",
        subject: "oidc-mapping-test-subject",
        userNameSnapshot: "mapping-test@example.test",
        emailSnapshot: "mapping-test@example.test",
        active: true,
        provisionedVia: "jit",
      })
      .returning({ id: schema.externalIdentityTable.id });
    if (!identity) throw new Error("OIDC identity fixture was not created");
    await db.insert(schema.membershipGrantTable).values([
      {
        id: "oidc-mapping-direct-grant",
        personId,
        scope: "workspace",
        scopeId: WORKSPACE_ID,
        roleId: DIRECT_ROLE_ID,
        sourceKind: "direct",
        directOrigin: "admin",
        grantedByPersonId: personId,
      },
      {
        id: "oidc-mapping-a-grant",
        personId,
        scope: "workspace",
        scopeId: WORKSPACE_ID,
        roleId: WORKSPACE_ROLE_ID,
        sourceKind: "oidc_group",
        externalIdentityId: identity.id,
        identityConnectionId: CONNECTION_ID,
        oidcGroupMappingId: mappingAId,
      },
      {
        id: "oidc-mapping-b-grant",
        personId,
        scope: "workspace",
        scopeId: WORKSPACE_ID,
        roleId: OTHER_ROLE_ID,
        sourceKind: "oidc_group",
        externalIdentityId: identity.id,
        identityConnectionId: CONNECTION_ID,
        oidcGroupMappingId: mappingBId,
      },
    ]);
    await db.transaction((tx) =>
      projectMembershipKeys(tx, [
        { personId, scope: "workspace", scopeId: WORKSPACE_ID },
      ]),
    );
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      id: "oidc-mapping-preserved-api-key",
      referenceId: ADMIN_ID,
      userId: ADMIN_ID,
      key: "oidc-mapping-preserved-api-key-hash",
      name: "OIDC mapping session-preservation fixture",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    const invalidationObservations: Array<{
      target: { userId?: string; workspaceId?: string; projectId?: string };
      revokedAt: Date | null | undefined;
    }> = [];
    const publishInvalidation = websocket.invalidateNativeAuthorization;
    const invalidationSpy = vi
      .spyOn(websocket, "invalidateNativeAuthorization")
      .mockImplementation(async (target) => {
        const [grant] = await db
          .select({ revokedAt: schema.membershipGrantTable.revokedAt })
          .from(schema.membershipGrantTable)
          .where(eq(schema.membershipGrantTable.id, "oidc-mapping-a-grant"));
        invalidationObservations.push({
          target,
          revokedAt: grant?.revokedAt,
        });
        await publishInvalidation(target);
      });

    const patchRequest = { configVersion: 2, enabled: false };
    const binding = {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId: mappingAId,
      request: patchRequest,
    };
    const token = await issueProof(app, sessionCookie, binding);
    const updated = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${mappingAId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(patchRequest),
      },
      sessionCookie,
    );
    expect(updated.status).toBe(200);
    expect(invalidationSpy.mock.calls).toEqual([[{ userId: ADMIN_ID }]]);
    expect(invalidationObservations).toEqual([
      { target: { userId: ADMIN_ID }, revokedAt: expect.any(Date) },
    ]);
    const grants = await db
      .select({
        id: schema.membershipGrantTable.id,
        sourceKind: schema.membershipGrantTable.sourceKind,
        oidcGroupMappingId: schema.membershipGrantTable.oidcGroupMappingId,
        revokedAt: schema.membershipGrantTable.revokedAt,
        revocationReason: schema.membershipGrantTable.revocationReason,
      })
      .from(schema.membershipGrantTable)
      .where(eq(schema.membershipGrantTable.personId, personId))
      .orderBy(schema.membershipGrantTable.id);
    expect(grants).toEqual([
      {
        id: "oidc-mapping-a-grant",
        sourceKind: "oidc_group",
        oidcGroupMappingId: mappingAId,
        revokedAt: expect.any(Date),
        revocationReason: "mapping_changed",
      },
      {
        id: "oidc-mapping-b-grant",
        sourceKind: "oidc_group",
        oidcGroupMappingId: mappingBId,
        revokedAt: null,
        revocationReason: null,
      },
      {
        id: "oidc-mapping-direct-grant",
        sourceKind: "direct",
        oidcGroupMappingId: null,
        revokedAt: null,
        revocationReason: null,
      },
    ]);
    const [membership] = await db
      .select({ roleId: schema.membershipTable.roleId })
      .from(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, personId),
          eq(schema.membershipTable.scope, "workspace"),
          eq(schema.membershipTable.scopeId, WORKSPACE_ID),
        ),
      );
    expect(membership?.roleId).toBe(DIRECT_ROLE_ID);
    expect(
      await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.id, `session-${ADMIN_ID}`)),
    ).toEqual([{ id: `session-${ADMIN_ID}` }]);
    expect(
      await db
        .select({ enabled: schema.apikeyTable.enabled })
        .from(schema.apikeyTable)
        .where(eq(schema.apikeyTable.id, "oidc-mapping-preserved-api-key")),
    ).toEqual([{ enabled: true }]);
    const events = await db
      .select({ kind: schema.provisioningEventTable.kind })
      .from(schema.provisioningEventTable)
      .where(
        and(
          eq(schema.provisioningEventTable.identityConnectionId, CONNECTION_ID),
          eq(schema.provisioningEventTable.kind, "group.mapping_changed"),
          sql`${schema.provisioningEventTable.detail}->>'mappingId' = ${mappingAId}`,
        ),
      );
    expect(events).toHaveLength(2);
  });

  it("terminally invalidates a calendar deletion when its OIDC mapping removes required access", async () => {
    const { sessionCookie } = await setupAdmin();
    await setupConnection();
    await db
      .update(schema.roleTable)
      .set({ capabilities: ["sla_policy:manage"] })
      .where(eq(schema.roleTable.id, WORKSPACE_ROLE_ID));
    const requesterUserId = "oidc-calendar-pending-requester";
    const [requesterUser] = await db
      .insert(schema.userTable)
      .values({
        id: requesterUserId,
        name: "OIDC pending-action requester",
        email: `${requesterUserId}@example.test`,
        role: "member",
      })
      .returning();
    if (!requesterUser)
      throw new Error("requester fixture user was not created");
    await ensureStaffPersonForUser(requesterUser.id);
    const [requesterPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, requesterUser.id));
    if (!requesterPerson)
      throw new Error("requester fixture person was not created");
    const requesterSessionId = `session-${requesterUser.id}`;
    const now = new Date();
    await db.insert(schema.sessionTable).values({
      id: requesterSessionId,
      token: `token-${requesterUser.id}`,
      userId: requesterUser.id,
      portal: "agent",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    });
    const app = createMappingApp();
    const created = await createMapping(
      app,
      sessionCookie,
      createRequest(GROUP_A),
    );
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { id: string } };
    const [externalIdentity] = await db
      .insert(schema.externalIdentityTable)
      .values({
        id: "oidc-calendar-pending-requester-identity",
        identityConnectionId: CONNECTION_ID,
        personId: requesterPerson.id,
        userId: requesterUser.id,
        issuer: "https://login.microsoftonline.com/tenant/v2.0",
        subject: requesterUser.id,
        userNameSnapshot: "oidc-pending-requester@example.test",
        emailSnapshot: "oidc-pending-requester@example.test",
        active: true,
        provisionedVia: "jit",
      })
      .returning({ id: schema.externalIdentityTable.id });
    if (!externalIdentity)
      throw new Error("requester identity was not created");
    await db.insert(schema.membershipGrantTable).values({
      id: "oidc-calendar-pending-grant",
      personId: requesterPerson.id,
      scope: "workspace",
      scopeId: WORKSPACE_ID,
      roleId: WORKSPACE_ROLE_ID,
      sourceKind: "oidc_group",
      externalIdentityId: externalIdentity.id,
      identityConnectionId: CONNECTION_ID,
      oidcGroupMappingId: data.id,
    });
    await db.transaction((tx) =>
      projectMembershipKeys(tx, [
        {
          personId: requesterPerson.id,
          scope: "workspace",
          scopeId: WORKSPACE_ID,
        },
      ]),
    );
    await db.insert(schema.serviceCalendarTable).values({
      id: "oidc-calendar-pending-target",
      workspaceId: WORKSPACE_ID,
      name: "OIDC pending-access target",
      timezone: "UTC",
      windows: {
        mon: [{ from: 540, to: 1020 }],
        tue: [{ from: 540, to: 1020 }],
        wed: [{ from: 540, to: 1020 }],
        thu: [{ from: 540, to: 1020 }],
        fri: [{ from: 540, to: 1020 }],
      },
      holidays: [],
    });
    const pending = await createPendingAction({
      requesterPersonId: requesterPerson.id,
      credentialType: "session",
      credentialId: requesterSessionId,
      origin: "web",
      action: "delete",
      routeKey: "DELETE /api/service-calendars/{id}",
      targetType: "service_calendar",
      targetIds: ["oidc-calendar-pending-target"],
      workspaceId: WORKSPACE_ID,
      projectId: null,
      organisationId: null,
      actorId: requesterUser.id,
      actorType: "person",
    });

    const disableRequest = { configVersion: 2, enabled: false };
    const disableBinding = {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId: data.id,
      request: disableRequest,
    };
    const disableToken = await issueProof(app, sessionCookie, disableBinding);
    const disabled = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${data.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": disableToken,
        },
        body: JSON.stringify(disableRequest),
      },
      sessionCookie,
    );
    expect(disabled.status).toBe(200);
    expect(
      await db.query.pendingActionTable.findFirst({
        where: eq(schema.pendingActionTable.id, pending.pendingActionId),
      }),
    ).toMatchObject({
      state: "invalidated",
      invalidationReason: "reach_lost",
    });
    const events = await db
      .select({ payload: schema.outboxTable.payload })
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "pending_action.decided"));
    expect(
      events.filter(
        ({ payload }) =>
          (payload as { payload?: { pendingActionId?: string } }).payload
            ?.pendingActionId === pending.pendingActionId,
      ),
    ).toHaveLength(1);
    expect(
      await db
        .select({ action: schema.auditLogTable.action })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.action, "pending_action.decided"),
            eq(schema.auditLogTable.entityId, pending.pendingActionId),
          ),
        ),
    ).toHaveLength(1);

    const enableRequest = { configVersion: 3, enabled: true };
    const enableBinding = {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId: data.id,
      request: enableRequest,
    };
    const enableToken = await issueProof(app, sessionCookie, enableBinding);
    const enabled = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${data.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": enableToken,
        },
        body: JSON.stringify(enableRequest),
      },
      sessionCookie,
    );
    expect(enabled.status).toBe(200);
    await db.insert(schema.membershipGrantTable).values({
      id: "oidc-calendar-restored-grant",
      personId: requesterPerson.id,
      scope: "workspace",
      scopeId: WORKSPACE_ID,
      roleId: WORKSPACE_ROLE_ID,
      sourceKind: "oidc_group",
      externalIdentityId: externalIdentity.id,
      identityConnectionId: CONNECTION_ID,
      oidcGroupMappingId: data.id,
    });
    await db.transaction((tx) =>
      projectMembershipKeys(tx, [
        {
          personId: requesterPerson.id,
          scope: "workspace",
          scopeId: WORKSPACE_ID,
        },
      ]),
    );
    expect(
      await db.query.pendingActionTable.findFirst({
        where: eq(schema.pendingActionTable.id, pending.pendingActionId),
      }),
    ).toMatchObject({ state: "invalidated", invalidationReason: "reach_lost" });
    mockAuthenticatedSession(requesterUser);
    const approvalAttempt = await csrfRequest(
      app,
      `/api/me/pending-actions/${pending.pendingActionId}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ typedName: "OIDC pending-access target" }),
      },
      `__Host-tdk_agent_session=token-${requesterUser.id}`,
    );
    expect(approvalAttempt.status).toBe(409);
  });

  it("keeps authority and cache unchanged for a display-only mapping edit", async () => {
    const { personId, sessionCookie } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const created = await createMapping(
      app,
      sessionCookie,
      createRequest(GROUP_A),
    );
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { id: string } };
    const mappingId = data.id;
    await seedActiveMappingGrant(
      personId,
      mappingId,
      "display-only-active-grant",
    );
    const invalidationSpy = vi.spyOn(
      websocket,
      "invalidateNativeAuthorization",
    );
    const patchRequest = {
      configVersion: 2,
      externalGroupNameSnapshot: "Renamed directory group",
    };
    const token = await issueProof(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId,
      request: patchRequest,
    });
    const updated = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${mappingId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(patchRequest),
      },
      sessionCookie,
    );

    expect(updated.status).toBe(200);
    expect(invalidationSpy).not.toHaveBeenCalled();
    expect(
      await db
        .select({ revokedAt: schema.membershipGrantTable.revokedAt })
        .from(schema.membershipGrantTable)
        .where(eq(schema.membershipGrantTable.id, "display-only-active-grant")),
    ).toEqual([{ revokedAt: null }]);
    expect(
      await db
        .select({ roleId: schema.membershipTable.roleId })
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, personId),
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, WORKSPACE_ID),
          ),
        ),
    ).toEqual([{ roleId: WORKSPACE_ROLE_ID }]);
  });

  it("rolls back grant retirement and publishes no invalidation when the transaction fails", async () => {
    const { personId, sessionCookie } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const created = await createMapping(
      app,
      sessionCookie,
      createRequest(GROUP_A),
    );
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { id: string } };
    const mappingId = data.id;
    await seedActiveMappingGrant(personId, mappingId, "rollback-active-grant");
    const patchRequest = { configVersion: 2, enabled: false };
    const token = await issueProof(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId,
      request: patchRequest,
    });
    const retireGrants = identityRepository.retireOidcGroupGrants;
    const retirementSpy = vi
      .spyOn(identityRepository, "retireOidcGroupGrants")
      .mockImplementation(async (tx, targetMappingId) => {
        const retired = await retireGrants(tx, targetMappingId);
        expect(retired.map(({ id }) => id)).toEqual(["rollback-active-grant"]);
        throw new Error("injected failure after grant retirement");
      });
    const invalidationSpy = vi.spyOn(
      websocket,
      "invalidateNativeAuthorization",
    );
    const response = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${mappingId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(patchRequest),
      },
      sessionCookie,
    );

    expect(retirementSpy).toHaveBeenCalledOnce();
    expect(response.status).toBe(500);
    expect(invalidationSpy).not.toHaveBeenCalled();
    expect(
      await db
        .select({ enabled: schema.oidcGroupMappingTable.enabled })
        .from(schema.oidcGroupMappingTable)
        .where(eq(schema.oidcGroupMappingTable.id, mappingId)),
    ).toEqual([{ enabled: true }]);
    expect(
      await db
        .select({ configVersion: schema.identityConnectionTable.configVersion })
        .from(schema.identityConnectionTable)
        .where(eq(schema.identityConnectionTable.id, CONNECTION_ID)),
    ).toEqual([{ configVersion: 2 }]);
    expect(
      await db
        .select({ revokedAt: schema.membershipGrantTable.revokedAt })
        .from(schema.membershipGrantTable)
        .where(eq(schema.membershipGrantTable.id, "rollback-active-grant")),
    ).toEqual([{ revokedAt: null }]);
    expect(
      await db
        .select({ roleId: schema.membershipTable.roleId })
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, personId),
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, WORKSPACE_ID),
          ),
        ),
    ).toEqual([{ roleId: WORKSPACE_ROLE_ID }]);
    expect(
      await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.id, `session-${ADMIN_ID}`)),
    ).toEqual([{ id: `session-${ADMIN_ID}` }]);
  });

  it("revalidates and updates both target anchors for a grant-empty mapping", async () => {
    const { sessionCookie } = await setupAdmin();
    await setupConnection();
    const internal = await ensureInternalOrganisation();
    const secondWorkspaceId = "oidc-group-mapping-second-workspace";
    const secondRoleId = "oidc-group-mapping-second-workspace-role";
    await db.insert(schema.workspaceTable).values({
      id: secondWorkspaceId,
      organisationId: internal.id,
      name: "OIDC Mapping Second Workspace",
      slug: "oidc-mapping-second-workspace",
      createdAt: new Date(),
    });
    await db.insert(schema.roleTable).values({
      id: secondRoleId,
      scope: "workspace",
      workspaceId: secondWorkspaceId,
      key: "oidc-mapping-second-role",
      name: "OIDC Mapping Second Role",
      rank: 2,
      capabilities: [],
    });
    const app = createMappingApp();
    const created = await createMapping(
      app,
      sessionCookie,
      createRequest(GROUP_A),
    );
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { id: string } };
    const patchRequest = {
      configVersion: 2,
      scopeId: secondWorkspaceId,
      roleId: secondRoleId,
    };
    const binding = {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId: CONNECTION_ID,
      mappingId: data.id,
      request: patchRequest,
    };
    const token = await issueProof(app, sessionCookie, binding);
    const updated = await csrfRequest(
      app,
      `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings/${data.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify(patchRequest),
      },
      sessionCookie,
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      configVersion: 3,
      data: { scopeId: secondWorkspaceId, roleId: secondRoleId },
    });
    expect(
      await db
        .select({ id: schema.membershipGrantTable.id })
        .from(schema.membershipGrantTable)
        .where(
          eq(schema.membershipGrantTable.identityConnectionId, CONNECTION_ID),
        ),
    ).toEqual([]);
  });

  it("rechecks admin authority after waiting on the connection closure lock", async () => {
    const { admin, sessionCookie } = await setupAdmin();
    await setupConnection();
    const app = createMappingApp();
    const request = createRequest(GROUP_A);
    const token = await issueProof(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_create",
      connectionId: CONNECTION_ID,
      request,
    });
    const blocker = new Client({
      connectionString: process.env.TASKDESK_DATABASE_URL,
    });
    await blocker.connect();
    let transactionOpen = false;
    let mutation: Promise<Response> | undefined;
    try {
      await blocker.query("BEGIN");
      transactionOpen = true;
      await blocker.query(
        "SELECT id FROM identity_connection WHERE id = $1 FOR UPDATE",
        [CONNECTION_ID],
      );
      const { rows } = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      const blockerPid = rows[0]?.pid;
      if (blockerPid === undefined)
        throw new Error("Could not read closure lock holder pid");

      mutation = csrfRequest(
        app,
        `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-taskdesk-step-up-token": token,
          },
          body: JSON.stringify(request),
        },
        sessionCookie,
      );
      await waitForBlockedPid(blocker, blockerPid);
      await db
        .update(schema.userTable)
        .set({ role: "member" })
        .where(eq(schema.userTable.id, admin.id));
      await blocker.query("COMMIT");
      transactionOpen = false;
      const response = await mutation;
      expect(response.status).toBe(403);
    } finally {
      if (transactionOpen) await blocker.query("ROLLBACK");
      await blocker.end();
      if (mutation) await mutation.catch(() => undefined);
    }

    const [connection] = await db
      .select({ configVersion: schema.identityConnectionTable.configVersion })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
    expect(connection?.configVersion).toBe(1);
    expect(
      await db
        .select({ id: schema.oidcGroupMappingTable.id })
        .from(schema.oidcGroupMappingTable)
        .where(
          eq(schema.oidcGroupMappingTable.identityConnectionId, CONNECTION_ID),
        ),
    ).toEqual([]);
    const tokenHash = createHash("sha256")
      .update(Buffer.from(token, "base64url"))
      .digest();
    const [proof] = await db
      .select({
        state: schema.stepUpConfirmationTable.state,
        consumedAt: schema.stepUpConfirmationTable.consumedAt,
      })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.tokenHash, tokenHash));
    expect(proof).toEqual({ state: "issued", consumedAt: null });
    expect(
      await db
        .select({ id: schema.provisioningEventTable.id })
        .from(schema.provisioningEventTable)
        .where(
          eq(schema.provisioningEventTable.identityConnectionId, CONNECTION_ID),
        ),
    ).toEqual([]);
  });

  it("IP-34 parent config CAS allows exactly one concurrent same-version create", async () => {
    const first = await setupAdmin();
    const second = await setupAdmin(SECOND_ADMIN_ID);
    await setupConnection();
    const now = new Date();
    vi.spyOn(auth.api, "getSession").mockImplementation(async (options) => {
      const cookie = new Headers(options?.headers).get("cookie") ?? "";
      const secondSession = cookie.includes(`token-${SECOND_ADMIN_ID}`);
      const selected = secondSession ? second : first;
      return {
        session: {
          id: `session-${selected.admin.id}`,
          token: `token-${selected.admin.id}`,
          userId: selected.admin.id,
          portal: "agent",
          expiresAt: new Date(now.getTime() + 60_000),
          createdAt: now,
          updatedAt: now,
          ipAddress: null,
          userAgent: null,
        },
        user: { ...selected.admin, twoFactorEnabled: false },
      } as Awaited<ReturnType<typeof auth.api.getSession>>;
    });
    const app = createMappingApp();
    const requestB = createRequest(GROUP_B);
    const requestC = createRequest(GROUP_C);
    const tokenB = await issueProof(app, first.sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_create",
      connectionId: CONNECTION_ID,
      request: requestB,
    });
    const tokenC = await issueProof(app, second.sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_create",
      connectionId: CONNECTION_ID,
      request: requestC,
    });
    const create = (request: ReturnType<typeof createRequest>, token: string) =>
      csrfRequest(
        app,
        `/api/instance/identity-connections/${CONNECTION_ID}/oidc-group-mappings`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-taskdesk-step-up-token": token,
          },
          body: JSON.stringify(request),
        },
        request === requestB ? first.sessionCookie : second.sessionCookie,
      );
    const responses = await Promise.all([
      create(requestB, tokenB),
      create(requestC, tokenC),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const [connection] = await db
      .select({ configVersion: schema.identityConnectionTable.configVersion })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
    expect(connection?.configVersion).toBe(2);
    const mappings = await db
      .select({ externalGroupId: schema.oidcGroupMappingTable.externalGroupId })
      .from(schema.oidcGroupMappingTable)
      .where(
        eq(schema.oidcGroupMappingTable.identityConnectionId, CONNECTION_ID),
      );
    expect(mappings).toHaveLength(1);
  });
});
