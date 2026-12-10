import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auth,
  authForHost,
  getConfiguredAgentOrigin,
  reloadAuthConfiguration,
} from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import {
  decryptIdentityClientSecret,
  encryptIdentityClientSecret,
} from "../../apps/api/src/identity/client-secret";
import {
  bindOidcSessionProvenance,
  bindTwoFactorOidcSession,
} from "../../apps/api/src/identity/oidc-login";
import * as oidcProvider from "../../apps/api/src/identity/oidc-provider";
import * as oidcToken from "../../apps/api/src/identity/oidc-token";
import { createApp } from "../../apps/api/src/index";
import {
  ensureInternalOrganisation,
  ensureStaffPersonForUser,
} from "../../apps/api/src/utils/seed-internal-organisation";
import * as nativeAuthorization from "../../apps/api/src/ws";
import {
  mockAuthenticatedSession,
  rebindMockAuthenticatedSession,
} from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  createCredentialBoundPendingAction,
  expectCredentialInvalidationPersisted,
} from "./helpers/pending-action";
import { enableSecurityConfirmation } from "./helpers/step-up";

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const bcrypt = apiRequire("bcryptjs") as {
  hash(value: string, rounds: number): Promise<string>;
};
const { base32 } = apiRequire("@better-auth/utils/base32") as {
  base32: { decode(value: string): Uint8Array };
};
const { createOTP } = apiRequire("@better-auth/utils/otp") as {
  createOTP(secret: string): { totp(): Promise<string> };
};
const { symmetricEncrypt } = apiRequire("better-auth/crypto") as {
  symmetricEncrypt(input: { key: string; data: string }): Promise<string>;
};

vi.mock("../../apps/api/src/identity/oidc-provider", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../apps/api/src/identity/oidc-provider")
    >();
  return {
    ...actual,
    loadEntraDiscovery: vi.fn(async (tenantId: string) => ({
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      authorizationEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      jwksUri: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
    })),
    exchangeEntraCode: vi.fn(async () => ({ idToken: "opaque-test-id-token" })),
    loadEntraJwks: vi.fn(async () => ({ keys: [] })),
  };
});

vi.mock("../../apps/api/src/identity/oidc-token", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../apps/api/src/identity/oidc-token")
    >();
  return {
    ...actual,
    validateEntraIdToken: vi.fn(
      (
        _token: string,
        _jwks: unknown,
        expectation: { issuer: string; tenantId: string },
      ) => ({
        ok: true as const,
        claims: {
          iss: expectation.issuer,
          tid: expectation.tenantId,
          oid: "direct-oidc-subject",
          email: "direct-oidc@example.test",
          email_verified: true,
          name: "Direct OIDC User",
          acct: 0,
          roles: ["TaskDesk.User"],
        },
      }),
    ),
  };
});

const ENCRYPTION_KEY = "c3".repeat(32);
const PASSWORD = "Connection-admin-password-92!";
const ADMIN_ID = "connection-admin-test-user";
const TENANT_ID = "12345678-1234-4234-8234-123456789012";
const originalEncryptionKey = process.env.TASKDESK_ENCRYPTION_KEY;
const originalPreviousEncryptionKey =
  process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;

async function setupAdmin() {
  const now = new Date();
  const [admin] = await db
    .insert(schema.userTable)
    .values({
      id: ADMIN_ID,
      name: "Identity Administrator",
      email: "identity-admin@example.test",
      role: "admin",
    })
    .returning();
  if (!admin) throw new Error("Identity administrator fixture was not created");
  await ensureStaffPersonForUser(admin.id);
  const [person] = await db
    .select({
      id: schema.personTable.id,
      organisationId: schema.personTable.organisationId,
    })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, admin.id))
    .limit(1);
  if (!person) throw new Error("Identity administrator person was not created");
  const sessionSpy = mockAuthenticatedSession(admin);
  await db.insert(schema.sessionTable).values({
    id: `session-${admin.id}`,
    token: `token-${admin.id}`,
    userId: admin.id,
    portal: "agent",
    expiresAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.accountTable).values({
    id: `account-${admin.id}`,
    accountId: admin.id,
    providerId: "credential",
    userId: admin.id,
    password: await bcrypt.hash(PASSWORD, 4),
  });
  return {
    admin,
    person,
    sessionCookie: `__Host-tdk_agent_session=token-${admin.id}`,
    sessionSpy,
  };
}

async function createConnection(id: string, enabled: boolean) {
  const [adminPerson] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, ADMIN_ID))
    .limit(1);
  if (!adminPerson) throw new Error("Identity administrator person is missing");
  await db.insert(schema.identityConnectionTable).values({
    id,
    providerType: "entra",
    portalScope: "agent",
    organisationId: null,
    defaultWorkspaceId: null,
    displayName: `Connection ${id}`,
    issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
    tenantId: TENANT_ID,
    clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    clientSecret: encryptIdentityClientSecret(id, "stored-secret-for-test"),
    redirectUri: "http://localhost:1337/api/auth/identity/callback",
    scopes: ["openid", "profile"],
    claimMapping: { version: 1, displayName: "name" },
    domainBindings: [],
    jitPolicy: {
      enabled: false,
      default_role_id: null,
      required_entra_app_role: "TaskDesk.User",
    },
    maxRoleRank: 10,
    enabled,
    createdBy: adminPerson.id,
    updatedBy: adminPerson.id,
  });
}

async function prepareOidcTotpChallenge(input: {
  connectionId: string;
  userId: string;
  email: string;
  subject: string;
  withWorkspaceMembership?: boolean;
}) {
  await setupAdmin();
  const app = createApp().app;
  await createConnection(input.connectionId, true);
  const portalOrigin = new URL(
    process.env.TASKDESK_AGENT_URL || "http://localhost:5173",
  ).origin;
  const redirectUri = `${portalOrigin}/api/auth/identity/${input.connectionId}/callback`;
  await db
    .update(schema.identityConnectionTable)
    .set({ redirectUri })
    .where(eq(schema.identityConnectionTable.id, input.connectionId));
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: input.userId,
      name: "Two Factor OIDC User",
      email: input.email,
      twoFactorEnabled: true,
    })
    .returning();
  if (!user) throw new Error("Two factor OIDC user fixture was not created");
  const internalOrganisation = await ensureInternalOrganisation();
  const [person] = await db
    .insert(schema.personTable)
    .values({
      userId: user.id,
      organisationId: internalOrganisation.id,
      side: "staff",
    })
    .returning();
  if (!person)
    throw new Error("Two factor OIDC person fixture was not created");
  let activeWorkspaceId: string | null = null;
  if (input.withWorkspaceMembership) {
    const workspaceFixture = await createWorkspaceMember();
    activeWorkspaceId = workspaceFixture.workspace.id;
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: activeWorkspaceId,
      userId: user.id,
      role: "member",
      joinedAt: new Date(),
    });
  }
  await db.insert(schema.externalIdentityTable).values({
    identityConnectionId: input.connectionId,
    personId: person.id,
    userId: user.id,
    issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
    subject: input.subject,
    userNameSnapshot: input.email,
    emailSnapshot: input.email,
    active: true,
    provisionedVia: "jit",
  });
  const authSecret = process.env.TASKDESK_AUTH_SECRET;
  if (!authSecret) throw new Error("Integration auth secret is missing");
  const rawSecret = Buffer.from(base32.decode("JBSWY3DPEHPK3PXP")).toString(
    "utf8",
  );
  await db.insert(schema.twoFactorTable).values({
    id: `two-factor-${input.userId}`,
    userId: user.id,
    secret: await symmetricEncrypt({ key: authSecret, data: rawSecret }),
    backupCodes: "[]",
    verified: true,
  });

  const beginChallenge = async () => {
    const start = await app.request(
      `/api/auth/identity/${input.connectionId}/start`,
      { method: "GET", redirect: "manual" },
    );
    const authorizeUrl = new URL(start.headers.get("location") ?? "");
    const state = authorizeUrl.searchParams.get("state");
    const stateCookie = start.headers
      .get("set-cookie")
      ?.match(/(?:^|;\s*)tdk_oidc_state=([^;]+)/u)?.[1];
    if (!state || !stateCookie) {
      throw new Error("OIDC authorization state was not issued");
    }
    const callback = await app.request(
      `/api/auth/identity/${input.connectionId}/callback?code=single-use-test-code&state=${encodeURIComponent(state)}`,
      {
        method: "GET",
        headers: { cookie: `tdk_oidc_state=${stateCookie}` },
        redirect: "manual",
      },
    );
    const factorCookie = callback.headers
      .getSetCookie()
      .find((value) => value.startsWith("better-auth.two_factor="))
      ?.split(";", 1)[0];
    const combinedCookies = callback.headers.get("set-cookie") ?? "";
    const sourceCookie = combinedCookies.match(
      /(?:^|,\s*)([^=;,\s]*taskdesk_oidc_pending_session=[^;,]+)/u,
    )?.[1];
    const factorCookies = [factorCookie, sourceCookie]
      .filter((value): value is string => Boolean(value))
      .join("; ");
    return { start, callback, state, stateCookie, factorCookies };
  };

  return {
    app,
    user,
    activeWorkspaceId,
    rawSecret,
    beginChallenge,
    code: await createOTP(rawSecret).totp(),
  };
}

async function stepUp(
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
  return (await proofResponse.json()) as { token: string };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetTestDatabase();
  await enableSecurityConfirmation();
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", setupCompletedAt: new Date() });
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

describe("identity connection administration", () => {
  it("keeps active session spies across auth reloads and stops rebinding after restore", async () => {
    const { sessionCookie, sessionSpy } = await setupAdmin();
    const app = createApp().app;
    const originalAuth = auth;
    const connectionId = `reload-mock-${randomUUID()}`;
    await createConnection(connectionId, false);
    await reloadAuthConfiguration();
    expect(auth).not.toBe(originalAuth);
    rebindMockAuthenticatedSession();
    const selectedAuth = authForHost(new URL(getConfiguredAgentOrigin()).host);
    expect(selectedAuth).toBe(auth);

    const [connection] = await db
      .select({ configVersion: schema.identityConnectionTable.configVersion })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, connectionId))
      .limit(1);
    if (!connection) throw new Error("Reload connection fixture is missing");

    const binding = {
      kind: "operation",
      operation: "identity_connection_configure",
      connectionId,
      request: {
        configVersion: connection.configVersion,
        maxRoleRank: 1,
      },
    };

    sessionSpy.mockResolvedValueOnce(null);
    await expect(
      csrfRequest(
        app,
        "/api/me/step-up/challenges",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(binding),
        },
        sessionCookie,
      ),
    ).rejects.toThrow("CSRF issuer returned 401");
    expect(sessionSpy).toHaveBeenCalledTimes(1);

    const challenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(binding),
      },
      sessionCookie,
    );
    expect(challenge.status).toBe(200);
    expect(sessionSpy).toHaveBeenCalled();

    vi.restoreAllMocks();
    await expect(
      csrfRequest(
        app,
        "/api/me/step-up/challenges",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(binding),
        },
        sessionCookie,
      ),
    ).rejects.toThrow("CSRF issuer returned 401");
  });

  it("lists only safe connection-scoped event summaries in stable cursor pages", async () => {
    const { sessionCookie } = await setupAdmin();
    const app = createApp().app;
    const connectionId = "identity-event-history-connection";
    const otherConnectionId = "identity-event-history-other";
    await createConnection(connectionId, true);
    await createConnection(otherConnectionId, true);
    const timestamp = new Date("2026-10-05T10:00:00.000Z");
    const older = new Date("2026-10-04T10:00:00.000Z");
    await db.insert(schema.provisioningEventTable).values([
      {
        id: "event-history-a",
        identityConnectionId: connectionId,
        kind: "user.created",
        outcome: "succeeded",
        detail: { privateNote: "never returned" },
        actorType: "scim",
        traceId: "private-trace-id",
        createdAt: older,
      },
      {
        id: "event-history-b",
        identityConnectionId: connectionId,
        kind: "group.member_added",
        outcome: "succeeded",
        detail: { internalReference: "not part of the read DTO" },
        actorType: "scim",
        createdAt: timestamp,
      },
      {
        id: "event-history-c",
        identityConnectionId: connectionId,
        kind: "connection.changed",
        outcome: "succeeded",
        detail: { changed: ["enabled"] },
        actorType: "person",
        createdAt: timestamp,
      },
      {
        id: "event-history-other",
        identityConnectionId: otherConnectionId,
        kind: "auth.failed",
        outcome: "denied",
        detail: {},
        actorType: "oidc",
        createdAt: timestamp,
      },
      {
        id: "event-history-unattributed",
        identityConnectionId: null,
        kind: "auth.failed",
        outcome: "failed",
        detail: { reason: "credential_unrecognized" },
        actorType: "scim",
        createdAt: new Date("2026-10-06T10:00:00.000Z"),
      },
    ]);
    await db.execute(sql`
      update provisioning_event
      set created_at = case id
        when 'event-history-b' then '2026-10-05T10:00:00.000001Z'::timestamptz
        when 'event-history-c' then '2026-10-05T10:00:00.000002Z'::timestamptz
        else created_at
      end
      where id in ('event-history-b', 'event-history-c')
    `);

    const firstResponse = await app.request(
      `/api/instance/identity-connections/${connectionId}/events?limit=2`,
      { headers: { cookie: sessionCookie } },
    );
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as {
      data: Array<Record<string, unknown>>;
      page: { nextCursor: string | null; hasMore: boolean };
    };
    expect(first.data).toEqual([
      {
        kind: "connection.changed",
        outcome: "succeeded",
        actorType: "person",
        createdAt: timestamp.toISOString(),
      },
      {
        kind: "group.member_added",
        outcome: "succeeded",
        actorType: "scim",
        createdAt: timestamp.toISOString(),
      },
    ]);
    expect(first.page.hasMore).toBe(true);
    expect(first.page.nextCursor).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain("event-history");
    expect(JSON.stringify(first)).not.toContain("private-trace-id");
    expect(JSON.stringify(first)).not.toContain("privateNote");
    expect(JSON.stringify(first)).not.toContain("internalReference");

    const nextResponse = await app.request(
      `/api/instance/identity-connections/${connectionId}/events?limit=2&cursor=${encodeURIComponent(first.page.nextCursor ?? "")}`,
      { headers: { cookie: sessionCookie } },
    );
    expect(nextResponse.status).toBe(200);
    expect(await nextResponse.json()).toEqual({
      data: [
        {
          kind: "user.created",
          outcome: "succeeded",
          actorType: "scim",
          createdAt: older.toISOString(),
        },
      ],
      page: { nextCursor: null, hasMore: false },
    });

    const wrongConnectionCursor = await app.request(
      `/api/instance/identity-connections/${otherConnectionId}/events?cursor=${encodeURIComponent(first.page.nextCursor ?? "")}`,
      { headers: { cookie: sessionCookie } },
    );
    expect(wrongConnectionCursor.status).toBe(400);
    const malformedCursor = await app.request(
      `/api/instance/identity-connections/${connectionId}/events?cursor=not-a-cursor`,
      { headers: { cookie: sessionCookie } },
    );
    expect(malformedCursor.status).toBe(400);
    const missingConnection = await app.request(
      "/api/instance/identity-connections/missing/events",
      { headers: { cookie: sessionCookie } },
    );
    expect(missingConnection.status).toBe(404);
    const invalidLimit = await app.request(
      `/api/instance/identity-connections/${connectionId}/events?limit=101`,
      { headers: { cookie: sessionCookie } },
    );
    expect(invalidLimit.status).toBe(400);

    const [ordinaryUser] = await db
      .insert(schema.userTable)
      .values({
        id: "identity-event-history-non-admin",
        name: "Non-admin reader",
        email: "event-reader@example.test",
        role: "member",
      })
      .returning();
    if (!ordinaryUser) throw new Error("Reader fixture was not created");
    await ensureStaffPersonForUser(ordinaryUser.id);
    mockAuthenticatedSession(ordinaryUser);
    const forbidden = await app.request(
      `/api/instance/identity-connections/${connectionId}/events`,
      {
        headers: {
          cookie: `__Host-tdk_agent_session=token-${ordinaryUser.id}`,
        },
      },
    );
    expect(forbidden.status).toBe(403);
  });

  it("refuses non-administrators on the connection list and organisation identity reads", async () => {
    const { sessionCookie } = await setupAdmin();
    const app = createApp().app;
    await createConnection("identity-read-authority-connection", false);
    const internal = await ensureInternalOrganisation();
    const listUrl = "/api/instance/identity-connections";
    const organisationUrl = `/api/instance/organisations/${internal.id}/identity`;

    const adminList = await app.request(listUrl, {
      headers: { cookie: sessionCookie },
    });
    expect(adminList.status).toBe(200);
    const adminOrganisation = await app.request(organisationUrl, {
      headers: { cookie: sessionCookie },
    });
    expect(adminOrganisation.status).not.toBe(403);

    const [ordinaryUser] = await db
      .insert(schema.userTable)
      .values({
        id: "identity-read-authority-non-admin",
        name: "Non-admin reader",
        email: "identity-read-non-admin@example.test",
        role: "member",
      })
      .returning();
    if (!ordinaryUser) throw new Error("Reader fixture was not created");
    await ensureStaffPersonForUser(ordinaryUser.id);
    mockAuthenticatedSession(ordinaryUser);
    const headers = {
      cookie: `__Host-tdk_agent_session=token-${ordinaryUser.id}`,
    };
    expect((await app.request(listUrl, { headers })).status).toBe(403);
    expect((await app.request(organisationUrl, { headers })).status).toBe(403);
  });

  it("tags a session issued by the native OIDC callback with the exact source connection", async () => {
    await setupAdmin();
    const app = createApp().app;
    const connectionId = "native-oidc-session-connection";
    await createConnection(connectionId, true);
    const portalOrigin = new URL(
      process.env.TASKDESK_AGENT_URL || "http://localhost:5173",
    ).origin;
    const redirectUri = `${portalOrigin}/api/auth/identity/${connectionId}/callback`;
    await db
      .update(schema.identityConnectionTable)
      .set({ redirectUri })
      .where(eq(schema.identityConnectionTable.id, connectionId));
    const [ssoUser] = await db
      .insert(schema.userTable)
      .values({
        id: "direct-oidc-existing-user",
        name: "Direct OIDC User",
        email: "direct-oidc@example.test",
      })
      .returning();
    if (!ssoUser) throw new Error("Direct OIDC user fixture was not created");
    const internalOrganisation = await ensureInternalOrganisation();
    const [ssoPerson] = await db
      .insert(schema.personTable)
      .values({
        userId: ssoUser.id,
        organisationId: internalOrganisation.id,
        side: "staff",
      })
      .returning();
    if (!ssoPerson)
      throw new Error("Direct OIDC person fixture was not created");
    await db.insert(schema.externalIdentityTable).values({
      identityConnectionId: connectionId,
      personId: ssoPerson.id,
      userId: ssoUser.id,
      issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      subject: "direct-oidc-subject",
      userNameSnapshot: "direct-oidc@example.test",
      emailSnapshot: "direct-oidc@example.test",
      active: true,
      provisionedVia: "jit",
    });

    const start = await app.request(
      `/api/auth/identity/${connectionId}/start`,
      { method: "GET", redirect: "manual" },
    );
    expect(start.status).toBe(302);
    const authorizeUrl = new URL(start.headers.get("location") ?? "");
    const state = authorizeUrl.searchParams.get("state");
    const stateCookie = start.headers
      .get("set-cookie")
      ?.match(/(?:^|;\s*)tdk_oidc_state=([^;]+)/u)?.[1];
    expect(state).toBeTruthy();
    expect(stateCookie).toBe(state);

    const callback = await app.request(
      `/api/auth/identity/${connectionId}/callback?code=single-use-test-code&state=${encodeURIComponent(state ?? "")}`,
      {
        method: "GET",
        headers: { cookie: `tdk_oidc_state=${stateCookie}` },
        redirect: "manual",
      },
    );
    expect(vi.mocked(oidcProvider.exchangeEntraCode)).toHaveBeenCalled();
    expect(vi.mocked(oidcToken.validateEntraIdToken)).toHaveBeenCalled();
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toContain("/agent");
    const issued = await db
      .select({
        source: schema.sessionTable.identityConnectionId,
        portal: schema.sessionTable.portal,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ssoUser.id));
    expect(issued).toEqual([{ source: connectionId, portal: "agent" }]);
  });

  it("reconciles only the linked identity's OIDC and JIT grants from current login evidence", async () => {
    const { sessionCookie } = await setupAdmin();
    const app = createApp().app;
    const connectionId = "native-oidc-reconcile-connection";
    await createConnection(connectionId, true);
    const portalOrigin = new URL(
      process.env.TASKDESK_AGENT_URL || "http://localhost:5173",
    ).origin;
    await db
      .update(schema.identityConnectionTable)
      .set({
        redirectUri: `${portalOrigin}/api/auth/identity/${connectionId}/callback`,
      })
      .where(eq(schema.identityConnectionTable.id, connectionId));
    const internal = await ensureInternalOrganisation();
    const workspaceId = "native-oidc-reconcile-workspace";
    await db.insert(schema.workspaceTable).values({
      id: workspaceId,
      organisationId: internal.id,
      name: "OIDC Reconcile Workspace",
      slug: `oidc-reconcile-${randomUUID()}`,
      createdAt: new Date(),
    });
    const roleId = "native-oidc-reconcile-role";
    const directRoleId = "native-oidc-reconcile-direct-role";
    await db.insert(schema.roleTable).values({
      id: roleId,
      scope: "workspace",
      workspaceId,
      key: "oidc-reconcile-role",
      name: "OIDC Reconcile Role",
      rank: 2,
      capabilities: [],
    });
    await db.insert(schema.roleTable).values({
      id: directRoleId,
      scope: "workspace",
      workspaceId,
      key: "oidc-reconcile-direct-role",
      name: "OIDC Reconcile Direct Role",
      rank: 1,
      capabilities: [],
    });
    await db
      .update(schema.identityConnectionTable)
      .set({
        defaultWorkspaceId: workspaceId,
        jitPolicy: {
          enabled: true,
          default_role_id: roleId,
          required_entra_app_role: "TaskDesk.User",
        },
      })
      .where(eq(schema.identityConnectionTable.id, connectionId));
    const groupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const mappingId = "native-oidc-reconcile-mapping";
    await db.insert(schema.oidcGroupMappingTable).values({
      id: mappingId,
      identityConnectionId: connectionId,
      externalGroupId: groupId,
      externalGroupNameSnapshot: "Support staff",
      roleId,
      scope: "workspace",
      scopeId: workspaceId,
      enabled: true,
    });
    const [user] = await db
      .insert(schema.userTable)
      .values({
        id: "native-oidc-reconcile-user",
        name: "Reconcile User",
        email: "direct-oidc@example.test",
      })
      .returning();
    if (!user) throw new Error("OIDC reconcile user fixture was not created");
    const [person] = await db
      .insert(schema.personTable)
      .values({
        userId: user.id,
        organisationId: internal.id,
        side: "staff",
      })
      .returning();
    if (!person)
      throw new Error("OIDC reconcile person fixture was not created");
    const [externalIdentity] = await db
      .insert(schema.externalIdentityTable)
      .values({
        identityConnectionId: connectionId,
        personId: person.id,
        userId: user.id,
        issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
        subject: "direct-oidc-subject",
        userNameSnapshot: "direct-oidc@example.test",
        emailSnapshot: "direct-oidc@example.test",
        active: true,
        provisionedVia: "jit",
      })
      .returning();
    if (!externalIdentity)
      throw new Error("OIDC reconcile identity fixture was not created");
    await db.insert(schema.membershipGrantTable).values({
      personId: person.id,
      scope: "workspace",
      scopeId: workspaceId,
      roleId: directRoleId,
      sourceKind: "direct",
      directOrigin: "system_backfill",
      seesAll: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    let groups: unknown = [groupId.toUpperCase()];
    let groupOverage = false;
    let tokenValid = true;
    let roles: unknown = ["TaskDesk.User"];
    const acct: unknown = 0;
    vi.mocked(oidcToken.validateEntraIdToken).mockImplementation(
      (_token, _jwks, expectation) => {
        if (!tokenValid)
          return { ok: false as const, reason: "invalid_signature" as const };
        return {
          ok: true as const,
          claims: {
            iss: expectation.issuer,
            tid: expectation.tenantId,
            oid: "direct-oidc-subject",
            email: "direct-oidc@example.test",
            email_verified: true,
            name: "Direct OIDC User",
            groups,
            ...(groupOverage
              ? {
                  _claim_names: { groups: "src1" },
                  _claim_sources: {
                    src1: { endpoint: "https://invalid.test" },
                  },
                }
              : {}),
            acct,
            roles,
          },
        };
      },
    );

    const login = async () => {
      const start = await app.request(
        `/api/auth/identity/${connectionId}/start`,
        {
          method: "GET",
          redirect: "manual",
        },
      );
      const authorizeUrl = new URL(start.headers.get("location") ?? "");
      const state = authorizeUrl.searchParams.get("state");
      const stateCookie = start.headers
        .get("set-cookie")
        ?.match(/(?:^|;\s*)tdk_oidc_state=([^;]+)/u)?.[1];
      const response = await app.request(
        `/api/auth/identity/${connectionId}/callback?code=single-use-test-code&state=${encodeURIComponent(state ?? "")}`,
        {
          method: "GET",
          headers: { cookie: `tdk_oidc_state=${stateCookie}` },
          redirect: "manual",
        },
      );
      return response;
    };
    const expectLatestOidcRetirement = async (
      reason:
        | "claim_missing"
        | "claim_removed"
        | "claim_overage"
        | "mapping_changed"
        | "admission_failed",
    ) => {
      const grantRows = await db
        .select()
        .from(schema.membershipGrantTable)
        .where(
          eq(
            schema.membershipGrantTable.externalIdentityId,
            externalIdentity.id,
          ),
        );
      const latestGrant = grantRows
        .filter(
          (grant) =>
            grant.sourceKind === "oidc_group" &&
            grant.oidcGroupMappingId === mappingId &&
            grant.revokedAt !== null,
        )
        .sort(
          (left, right) =>
            (right.revokedAt?.getTime() ?? 0) -
            (left.revokedAt?.getTime() ?? 0),
        )[0];
      expect(latestGrant?.revocationReason).toBe(reason);
      const events = await db
        .select()
        .from(schema.provisioningEventTable)
        .where(
          eq(
            schema.provisioningEventTable.externalIdentityId,
            externalIdentity.id,
          ),
        );
      const latestEvent = events
        .filter((event) => event.kind === "group.member_removed")
        .sort(
          (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
        )[0];
      expect(latestEvent?.detail).toMatchObject({ reason });
      const audits = await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.entityId, person.id));
      const latestAudit = audits.sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )[0];
      if (reason === "admission_failed") {
        expect(latestAudit?.after).toMatchObject({ reason });
      } else {
        expect(latestAudit?.after).toMatchObject({
          revocationReasons: { [reason]: expect.any(Number) },
        });
      }
      const direct = await db
        .select()
        .from(schema.membershipGrantTable)
        .where(eq(schema.membershipGrantTable.personId, person.id));
      expect(
        direct.some(
          (grant) => grant.sourceKind === "direct" && grant.revokedAt === null,
        ),
      ).toBe(true);
    };

    const first = await login();
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toContain("/agent");
    let grants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "jit_default" && grant.revokedAt === null,
      ),
    ).toHaveLength(1);
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "oidc_group" && grant.revokedAt === null,
      ),
    ).toHaveLength(1);

    const originalOidcGrant = grants.find(
      (grant) => grant.sourceKind === "oidc_group" && grant.revokedAt === null,
    );
    if (!originalOidcGrant) throw new Error("OIDC grant fixture is missing");
    const metadataPatch = {
      configVersion: 1,
      externalGroupNameSnapshot: "Renamed support group",
    };
    const metadataProof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "oidc_group_mapping_update",
      connectionId,
      mappingId,
      request: metadataPatch,
    });
    const metadataResponse = await csrfRequest(
      app,
      `/api/instance/identity-connections/${connectionId}/oidc-group-mappings/${mappingId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": metadataProof.token,
        },
        body: JSON.stringify(metadataPatch),
      },
      sessionCookie,
    );
    expect(metadataResponse.status).toBe(200);
    const grantAfterMetadataPatch = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(eq(schema.membershipGrantTable.id, originalOidcGrant.id));
    expect(grantAfterMetadataPatch[0]).toMatchObject({
      revokedAt: null,
      revocationReason: null,
      roleId,
      scope: "workspace",
      scopeId: workspaceId,
    });

    groups = [];
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("claim_removed");

    groups = [groupId];
    expect((await login()).status).toBe(302);
    groups = undefined;
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("claim_missing");
    grants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "oidc_group" && grant.revokedAt === null,
      ),
    ).toHaveLength(0);
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "jit_default" && grant.revokedAt === null,
      ),
    ).toHaveLength(1);

    groups = [groupId];
    expect((await login()).status).toBe(302);
    groups = "malformed-group-payload";
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("claim_missing");
    groups = [groupId];
    expect((await login()).status).toBe(302);
    groups = [];
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("claim_removed");
    groups = [groupId];
    expect((await login()).status).toBe(302);
    await db
      .update(schema.oidcGroupMappingTable)
      .set({ roleId: directRoleId, updatedAt: new Date(Date.now() + 1000) })
      .where(eq(schema.oidcGroupMappingTable.id, mappingId));
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("mapping_changed");
    await db
      .update(schema.oidcGroupMappingTable)
      .set({ roleId, updatedAt: new Date(Date.now() + 2000) })
      .where(eq(schema.oidcGroupMappingTable.id, mappingId));
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("mapping_changed");
    await db
      .update(schema.oidcGroupMappingTable)
      .set({ enabled: false, updatedAt: new Date(Date.now() + 3000) })
      .where(eq(schema.oidcGroupMappingTable.id, mappingId));
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("mapping_changed");
    await db
      .update(schema.oidcGroupMappingTable)
      .set({ enabled: true, updatedAt: new Date(Date.now() + 4000) })
      .where(eq(schema.oidcGroupMappingTable.id, mappingId));
    expect((await login()).status).toBe(302);
    const activeBeforeInvalidToken = await db
      .select({
        id: schema.membershipGrantTable.id,
        revokedAt: schema.membershipGrantTable.revokedAt,
        revocationReason: schema.membershipGrantTable.revocationReason,
        updatedAt: schema.membershipGrantTable.updatedAt,
        lastConfirmedAt: schema.membershipGrantTable.lastConfirmedAt,
      })
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    tokenValid = false;
    expect((await login()).status).toBe(302);
    tokenValid = true;
    const activeAfterInvalidToken = await db
      .select({
        id: schema.membershipGrantTable.id,
        revokedAt: schema.membershipGrantTable.revokedAt,
        revocationReason: schema.membershipGrantTable.revocationReason,
        updatedAt: schema.membershipGrantTable.updatedAt,
        lastConfirmedAt: schema.membershipGrantTable.lastConfirmedAt,
      })
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    expect(
      activeAfterInvalidToken.sort((left, right) =>
        left.id.localeCompare(right.id),
      ),
    ).toEqual(
      activeBeforeInvalidToken.sort((left, right) =>
        left.id.localeCompare(right.id),
      ),
    );
    groupOverage = true;
    expect((await login()).status).toBe(302);
    await expectLatestOidcRetirement("claim_overage");
    grants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "oidc_group" && grant.revokedAt === null,
      ),
    ).toHaveLength(0);
    expect(
      grants.find(
        (grant) =>
          grant.sourceKind === "oidc_group" &&
          grant.revocationReason === "claim_overage",
      ),
    ).toBeDefined();
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "jit_default" && grant.revokedAt === null,
      ),
    ).toHaveLength(1);
    groupOverage = false;
    groups = [groupId];
    expect((await login()).status).toBe(302);
    const sessionCount = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, user.id));
    roles = ["other"];
    const denied = await login();
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );
    const sessionsAfterDenial = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, user.id));
    expect(sessionsAfterDenial).toHaveLength(sessionCount.length);
    await expectLatestOidcRetirement("admission_failed");
    grants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        eq(schema.membershipGrantTable.externalIdentityId, externalIdentity.id),
      );
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "jit_default" && grant.revokedAt === null,
      ),
    ).toHaveLength(0);
    expect(
      grants.filter(
        (grant) =>
          grant.sourceKind === "oidc_group" && grant.revokedAt === null,
      ),
    ).toHaveLength(0);
    expect(
      grants.some(
        (grant) => grant.sourceKind === "direct" && grant.revokedAt === null,
      ),
    ).toBe(false);
    const directGrant = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(eq(schema.membershipGrantTable.personId, person.id));
    expect(
      directGrant.filter(
        (grant) => grant.sourceKind === "direct" && grant.revokedAt === null,
      ),
    ).toHaveLength(1);
    vi.mocked(oidcToken.validateEntraIdToken).mockImplementation(
      (_token, _jwks, expectation) => ({
        ok: true,
        claims: {
          iss: expectation.issuer,
          tid: expectation.tenantId,
          oid: "direct-oidc-subject",
          email: "direct-oidc@example.test",
          email_verified: true,
          name: "Direct OIDC User",
          acct: 0,
          roles: ["TaskDesk.User"],
        },
      }),
    );
    roles = ["TaskDesk.User"];
    groupOverage = false;
    groups = [groupId];
    expect((await login()).status).toBe(302);
    const [projectedMembership] = await db
      .select({ id: schema.membershipTable.id })
      .from(schema.membershipTable)
      .where(eq(schema.membershipTable.personId, person.id))
      .limit(1);
    if (!projectedMembership)
      throw new Error("Projected membership fixture is missing");
    const scimToken = randomUUID();
    await db.insert(schema.scimConnectionTable).values({
      identityConnectionId: connectionId,
      tokenHash: createHash("sha256").update(scimToken).digest(),
      tokenPrefix: scimToken.slice(0, 8),
      tokenCreatedAt: new Date(),
      enabled: true,
    });
    const scimMappingId = `ceiling-scim-mapping-${randomUUID()}`;
    const scimGrantId = `ceiling-scim-grant-${randomUUID()}`;
    await db.insert(schema.scimGroupMappingTable).values({
      id: scimMappingId,
      scimConnectionId: connectionId,
      externalGroupId: `ceiling-group-${randomUUID()}`,
      roleId,
      scope: "workspace",
      scopeId: workspaceId,
    });
    await db.insert(schema.membershipGrantTable).values({
      id: scimGrantId,
      membershipId: projectedMembership.id,
      personId: person.id,
      scope: "workspace",
      scopeId: workspaceId,
      roleId,
      sourceKind: "scim_group",
      externalIdentityId: externalIdentity.id,
      identityConnectionId: connectionId,
      scimGroupMappingId: scimMappingId,
    });
    await db.insert(schema.scimGroupMemberTable).values({
      id: `ceiling-scim-member-${randomUUID()}`,
      scimGroupMappingId: scimMappingId,
      externalIdentityId: externalIdentity.id,
      membershipId: projectedMembership.id,
      membershipGrantId: scimGrantId,
    });
    const otherConnectionId = "native-oidc-ceiling-other-connection";
    await createConnection(otherConnectionId, true);
    const [otherIdentity] = await db
      .insert(schema.externalIdentityTable)
      .values({
        identityConnectionId: otherConnectionId,
        personId: person.id,
        userId: user.id,
        issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
        subject: "other-connection-subject",
        active: true,
        provisionedVia: "jit",
      })
      .returning();
    if (!otherIdentity)
      throw new Error("Other connection identity fixture was not created");
    const [otherGrant] = await db
      .insert(schema.membershipGrantTable)
      .values({
        personId: person.id,
        scope: "workspace",
        scopeId: workspaceId,
        roleId,
        sourceKind: "jit_default",
        externalIdentityId: otherIdentity.id,
        identityConnectionId: otherConnectionId,
        seesAll: false,
      })
      .returning({ id: schema.membershipGrantTable.id });
    if (!otherGrant)
      throw new Error("Other connection grant fixture was not created");
    const invalidateAuthorization = vi
      .spyOn(nativeAuthorization, "invalidateNativeAuthorization")
      .mockResolvedValue();
    const [currentConnection] = await db
      .select({ configVersion: schema.identityConnectionTable.configVersion })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, connectionId))
      .limit(1);
    if (!currentConnection)
      throw new Error("Identity connection fixture is missing");
    expect(currentConnection.configVersion).toBeGreaterThan(1);
    const ceilingRequest = {
      configVersion: currentConnection.configVersion,
      maxRoleRank: 1,
    };
    const ceilingProof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "identity_connection_configure",
      connectionId,
      request: ceilingRequest,
    });
    const ceilingResponse = await csrfRequest(
      app,
      `/api/instance/identity-connections/${connectionId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": ceilingProof.token,
        },
        body: JSON.stringify(ceilingRequest),
      },
      sessionCookie,
    );
    expect(ceilingResponse.status).toBe(200);
    expect(invalidateAuthorization).toHaveBeenCalledWith({ userId: user.id });
    const [loweredConnection] = await db
      .select({
        maxRoleRank: schema.identityConnectionTable.maxRoleRank,
        jitPolicy: schema.identityConnectionTable.jitPolicy,
      })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, connectionId))
      .limit(1);
    expect(loweredConnection).toMatchObject({
      maxRoleRank: 1,
      jitPolicy: {
        enabled: true,
        default_role_id: roleId,
      },
    });
    const postCeilingGrants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(eq(schema.membershipGrantTable.personId, person.id));
    expect(
      postCeilingGrants.filter(
        (grant) =>
          ["jit_default", "oidc_group", "scim_group"].includes(
            grant.sourceKind,
          ) &&
          grant.identityConnectionId === connectionId &&
          grant.revokedAt === null,
      ),
    ).toHaveLength(0);
    expect(
      postCeilingGrants.some(
        (grant) => grant.sourceKind === "direct" && grant.revokedAt === null,
      ),
    ).toBe(true);
    expect(
      postCeilingGrants.find((grant) => grant.id === otherGrant.id)?.revokedAt,
    ).toBeNull();
    expect(
      postCeilingGrants.find((grant) => grant.id === scimGrantId)
        ?.revocationReason,
    ).toBe("mapping_changed");
    const [effectiveMembership] = await db
      .select({ roleId: schema.membershipTable.roleId })
      .from(schema.membershipTable)
      .where(eq(schema.membershipTable.id, projectedMembership.id))
      .limit(1);
    expect(effectiveMembership?.roleId).toBe(directRoleId);
    const [retiredScimMember] = await db
      .select({
        membershipId: schema.scimGroupMemberTable.membershipId,
        membershipGrantId: schema.scimGroupMemberTable.membershipGrantId,
        revokedAt: schema.scimGroupMemberTable.revokedAt,
      })
      .from(schema.scimGroupMemberTable)
      .where(eq(schema.scimGroupMemberTable.membershipGrantId, scimGrantId))
      .limit(1);
    expect(retiredScimMember).toMatchObject({
      membershipId: null,
      membershipGrantId: scimGrantId,
    });
    expect(retiredScimMember?.revokedAt).toBeInstanceOf(Date);
    invalidateAuthorization.mockRestore();
  });

  it("carries exact OIDC connection provenance through HTTP and direct TOTP verification", async () => {
    const fixture = await prepareOidcTotpChallenge({
      connectionId: "native-oidc-two-factor-connection",
      userId: "two-factor-oidc-existing-user",
      email: "direct-oidc@example.test",
      subject: "direct-oidc-subject",
    });
    const challenge = await fixture.beginChallenge();
    expect(challenge.start.status).toBe(302);
    expect(challenge.stateCookie).toBe(challenge.state);
    expect(challenge.callback.status).toBe(302);
    expect(challenge.callback.headers.get("location")).toBe("/auth/two-factor");
    expect(challenge.factorCookies).toContain("better-auth.two_factor=");
    expect(challenge.factorCookies).toContain("taskdesk_oidc_pending_session=");
    const sourceRows = (
      await db.select().from(schema.verificationTable)
    ).filter((row) => row.identifier.startsWith("oidc-session-source:"));
    expect(sourceRows).toHaveLength(1);
    expect(JSON.parse(sourceRows[0]?.value ?? "{}") as unknown).toMatchObject({
      connectionId: "native-oidc-two-factor-connection",
      portal: "agent",
      userId: fixture.user.id,
    });
    expect(
      await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.userId, fixture.user.id)),
    ).toEqual([]);

    const httpVerification = await fixture.app.request(
      "/api/auth/two-factor/verify-totp",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: challenge.factorCookies,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: fixture.code }),
      },
    );
    expect(httpVerification.status, await httpVerification.clone().text()).toBe(
      200,
    );
    const [httpSession] = await db
      .select({
        identityConnectionId: schema.sessionTable.identityConnectionId,
        portal: schema.sessionTable.portal,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, fixture.user.id));
    expect(httpSession).toEqual({
      identityConnectionId: "native-oidc-two-factor-connection",
      portal: "agent",
    });
    expect(
      (await db.select().from(schema.verificationTable)).filter((row) =>
        row.identifier.startsWith("oidc-session-source:"),
      ),
    ).toHaveLength(0);

    const directChallenge = await fixture.beginChallenge();
    const directVerification = await auth.api.verifyTOTP({
      body: { code: fixture.code },
      headers: new Headers({ cookie: directChallenge.factorCookies }),
    });
    expect(directVerification.user.id).toBe(fixture.user.id);
    const [directSession] = await db
      .select({
        identityConnectionId: schema.sessionTable.identityConnectionId,
        portal: schema.sessionTable.portal,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, fixture.user.id));
    expect(directSession).toEqual({
      identityConnectionId: "native-oidc-two-factor-connection",
      portal: "agent",
    });
    expect(
      (await db.select().from(schema.verificationTable)).filter((row) =>
        row.identifier.startsWith("oidc-session-source:"),
      ),
    ).toHaveLength(0);
  });

  it("assigns the existing workspace to OIDC TOTP sessions over HTTP and direct verification", async () => {
    const fixture = await prepareOidcTotpChallenge({
      connectionId: "oidc-totp-workspace-connection",
      userId: "oidc-totp-workspace-user",
      email: "direct-oidc@example.test",
      subject: "direct-oidc-subject",
      withWorkspaceMembership: true,
    });
    if (!fixture.activeWorkspaceId)
      throw new Error("Workspace membership fixture was not created");

    const httpChallenge = await fixture.beginChallenge();
    expect(httpChallenge.callback.headers.get("location")).toBe(
      "/auth/two-factor",
    );
    const httpVerification = await fixture.app.request(
      "/api/auth/two-factor/verify-totp",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: httpChallenge.factorCookies,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: fixture.code }),
      },
    );
    expect(httpVerification.status, await httpVerification.clone().text()).toBe(
      200,
    );
    const [httpSession] = await db
      .select({
        identityConnectionId: schema.sessionTable.identityConnectionId,
        portal: schema.sessionTable.portal,
        activeOrganizationId: schema.sessionTable.activeOrganizationId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, fixture.user.id));
    expect(httpSession).toEqual({
      identityConnectionId: "oidc-totp-workspace-connection",
      portal: "agent",
      activeOrganizationId: fixture.activeWorkspaceId,
    });

    const directChallenge = await fixture.beginChallenge();
    const directVerification = await auth.api.verifyTOTP({
      body: { code: fixture.code },
      headers: new Headers({ cookie: directChallenge.factorCookies }),
    });
    expect(directVerification.user.id).toBe(fixture.user.id);
    const [directSession] = await db
      .select({
        identityConnectionId: schema.sessionTable.identityConnectionId,
        portal: schema.sessionTable.portal,
        activeOrganizationId: schema.sessionTable.activeOrganizationId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, fixture.user.id));
    expect(directSession).toEqual({
      identityConnectionId: "oidc-totp-workspace-connection",
      portal: "agent",
      activeOrganizationId: fixture.activeWorkspaceId,
    });
  });

  it("rolls back OIDC provenance consumption when TOTP session binding fails", async () => {
    const fixture = await prepareOidcTotpChallenge({
      connectionId: "oidc-totp-rollback-connection",
      userId: "oidc-totp-rollback-user",
      email: "direct-oidc@example.test",
      subject: "direct-oidc-subject",
    });
    const challenge = await fixture.beginChallenge();
    expect(challenge.start.status).toBe(302);
    expect(challenge.callback.status).toBe(302);
    expect(challenge.callback.headers.get("location")).toBe("/auth/two-factor");
    const factorCookie = challenge.factorCookies
      .split("; ")
      .find((value) => value.startsWith("better-auth.two_factor="));
    const challengeId =
      decodeURIComponent(factorCookie?.split("=", 2)[1] ?? "").split(
        ".",
        1,
      )[0] ?? "";
    expect(challengeId).toMatch(/^2fa-/u);
    expect(
      await db
        .select({ identifier: schema.verificationTable.identifier })
        .from(schema.verificationTable)
        .where(eq(schema.verificationTable.identifier, challengeId)),
    ).toHaveLength(1);
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `fail_oidc_session_bind_${suffix}`;
    const triggerName = `fail_oidc_session_bind_trigger_${suffix}`;
    try {
      await db.execute(
        sql.raw(`
          CREATE FUNCTION ${functionName}() RETURNS trigger
          LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.user_id = '${fixture.user.id}' AND NEW.identity_connection_id IS NOT NULL THEN
              RAISE EXCEPTION 'forced OIDC session provenance failure';
            END IF;
            RETURN NEW;
          END;
          $$
        `),
      );
      await db.execute(
        sql.raw(`
          CREATE TRIGGER ${triggerName}
          BEFORE UPDATE OF identity_connection_id ON session
          FOR EACH ROW EXECUTE FUNCTION ${functionName}()
        `),
      );
      const response = await fixture.app.request(
        "/api/auth/two-factor/verify-totp",
        {
          method: "POST",
          headers: {
            origin: getConfiguredAgentOrigin(),
            cookie: challenge.factorCookies,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: fixture.code }),
        },
      );
      expect(
        response.status,
        await response.clone().text(),
      ).toBeGreaterThanOrEqual(500);
      expect(
        await db
          .select({ id: schema.sessionTable.id })
          .from(schema.sessionTable)
          .where(eq(schema.sessionTable.userId, fixture.user.id)),
      ).toEqual([]);
      expect(
        (await db.select().from(schema.verificationTable)).filter((row) =>
          row.identifier.startsWith("oidc-session-source:"),
        ),
      ).toHaveLength(1);
    } finally {
      await db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON session`),
      );
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
    }
  });

  it("creates a disabled version-one connection only after a matching PA-15 proof and never returns the secret", async () => {
    const { person, sessionCookie, admin } = await setupAdmin();
    const app = createApp().app;
    const request = {
      portalScope: "agent",
      organisationId: null,
      defaultWorkspaceId: null,
      displayName: "Staff sign-in",
      tenantId: TENANT_ID,
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: "one-time-sensitive-client-secret",
      scopes: ["openid", "profile"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: [],
      jitPolicy: {
        enabled: false,
        default_role_id: null,
        required_entra_app_role: "TaskDesk.User",
      },
      maxRoleRank: 10,
    } as const;
    const binding = {
      kind: "operation",
      operation: "identity_connection_create",
      request,
    };
    const proof = await stepUp(app, sessionCookie, binding);
    const mismatched = await csrfRequest(
      app,
      "/api/instance/identity-connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": proof.token,
        },
        body: JSON.stringify({
          ...request,
          displayName: "Different operation",
        }),
      },
      sessionCookie,
    );
    expect(mismatched.status).toBe(403);
    expect(await db.select().from(schema.identityConnectionTable)).toHaveLength(
      0,
    );
    const [otherAdmin] = await db
      .insert(schema.userTable)
      .values({
        id: "connection-admin-wrong-session",
        name: "Other administrator",
        email: "other-identity-admin@example.test",
        role: "admin",
      })
      .returning();
    if (!otherAdmin)
      throw new Error("Other administrator fixture was not created");
    await ensureStaffPersonForUser(otherAdmin.id);
    await db.insert(schema.sessionTable).values({
      id: `session-${otherAdmin.id}`,
      token: `token-${otherAdmin.id}`,
      userId: otherAdmin.id,
      portal: "agent",
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockAuthenticatedSession(otherAdmin);
    const wrongSession = await csrfRequest(
      app,
      "/api/instance/identity-connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": proof.token,
        },
        body: JSON.stringify(request),
      },
      `__Host-tdk_agent_session=token-${otherAdmin.id}`,
    );
    expect(wrongSession.status).toBe(403);
    mockAuthenticatedSession(admin);
    const response = await csrfRequest(
      app,
      "/api/instance/identity-connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": proof.token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(response.status).toBe(201);
    const result = (await response.json()) as {
      data: {
        id: string;
        enabled: boolean;
        configVersion: number;
        clientSecretConfigured: boolean;
      };
    };
    expect(result.data).toMatchObject({
      enabled: false,
      configVersion: 1,
      clientSecretConfigured: true,
    });
    expect(JSON.stringify(result)).not.toContain(request.clientSecret);
    const [stored] = await db
      .select()
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, result.data.id))
      .limit(1);
    if (!stored) throw new Error("Expected an encrypted identity connection");
    expect(
      decryptIdentityClientSecret(result.data.id, stored.clientSecret),
    ).toBe(request.clientSecret);
    const [event] = await db
      .select({ detail: schema.provisioningEventTable.detail })
      .from(schema.provisioningEventTable)
      .where(
        eq(schema.provisioningEventTable.identityConnectionId, result.data.id),
      )
      .limit(1);
    expect(JSON.stringify(event)).not.toContain(request.clientSecret);
    expect(stored?.createdBy).toBe(person.id);
    const replay = await csrfRequest(
      app,
      "/api/instance/identity-connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": proof.token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(replay.status).toBe(403);
    expect(await db.select().from(schema.identityConnectionTable)).toHaveLength(
      1,
    );
  });

  it("revokes only sessions tagged to the disabled connection after a version-bound proof", async () => {
    const { person, sessionCookie } = await setupAdmin();
    const app = appForTest();
    const targetId = "disable-source-connection";
    const otherId = "other-source-connection";
    await createConnection(targetId, true);
    await createConnection(otherId, true);
    await db.insert(schema.scimConnectionTable).values({
      identityConnectionId: targetId,
      enabled: false,
    });

    const [ssoUser] = await db
      .insert(schema.userTable)
      .values({
        id: "disable-source-sso-user",
        name: "SSO User",
        email: "sso@example.test",
      })
      .returning();
    if (!ssoUser) throw new Error("SSO fixture user was not created");
    const [ssoPerson] = await db
      .insert(schema.personTable)
      .values({
        userId: ssoUser.id,
        organisationId: person.organisationId,
        side: "staff",
      })
      .returning();
    if (!ssoPerson) throw new Error("SSO fixture person was not created");
    await db.insert(schema.externalIdentityTable).values({
      identityConnectionId: targetId,
      personId: ssoPerson.id,
      userId: ssoUser.id,
      issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      subject: "source-bound-subject",
      userNameSnapshot: "sso@example.test",
      active: true,
      provisionedVia: "jit",
    });
    const now = new Date();
    await db.insert(schema.sessionTable).values([
      {
        id: "source-bound-session",
        token: "source-bound-token",
        userId: ssoUser.id,
        portal: "agent",
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "two-factor-source-session",
        token: "two-factor-source-token",
        userId: ssoUser.id,
        portal: "agent",
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "local-session-preserved",
        token: "local-session-token",
        userId: ssoUser.id,
        portal: "agent",
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "other-connection-session-preserved",
        token: "other-connection-token",
        userId: ssoUser.id,
        portal: "agent",
        identityConnectionId: otherId,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "disable-race-session",
        token: "disable-race-token",
        userId: ssoUser.id,
        portal: "agent",
        expiresAt: new Date(now.getTime() + 60_000),
      },
    ]);
    const { workspace } = await createWorkspaceMember();
    const connectionSessionActionId = await createCredentialBoundPendingAction({
      requesterPersonId: person.id,
      workspaceId: workspace.id,
      organisationId: workspace.organisationId,
      credentialType: "session",
      credentialId: "source-bound-session",
    });
    const localSessionActionId = await createCredentialBoundPendingAction({
      requesterPersonId: person.id,
      workspaceId: workspace.id,
      organisationId: workspace.organisationId,
      credentialType: "session",
      credentialId: "local-session-preserved",
    });
    const challengeId = "two-factor-source-challenge";
    await db.insert(schema.verificationTable).values({
      identifier: `oidc-session-source:${createHash("sha256").update(challengeId, "utf8").digest("hex")}`,
      value: JSON.stringify({
        connectionId: targetId,
        portal: "agent",
        userId: ssoUser.id,
      }),
      expiresAt: new Date(now.getTime() + 60_000),
    });
    expect(
      await bindTwoFactorOidcSession({
        challengeId,
        sourceMarker: "different-challenge",
        sessionId: "two-factor-source-session",
        userId: ssoUser.id,
        portal: "agent",
      }),
    ).toBe("invalid");
    expect(
      await bindTwoFactorOidcSession({
        challengeId,
        sourceMarker: challengeId,
        sessionId: "two-factor-source-session",
        userId: ssoUser.id,
        portal: "agent",
      }),
    ).toBe("bound");
    expect(
      await bindOidcSessionProvenance({
        sessionId: "source-bound-session",
        userId: ssoUser.id,
        connectionId: targetId,
        portal: "agent",
      }),
    ).toBe(true);

    const request = { configVersion: 1, enabled: false };
    const createOperationProof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "identity_connection_create",
      request: {
        portalScope: "agent",
        organisationId: null,
        defaultWorkspaceId: null,
        displayName: "Wrong operation proof",
        tenantId: TENANT_ID,
        clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        clientSecret: "non-secret-test-value",
        scopes: ["openid", "profile"],
        claimMapping: { version: 1, displayName: "name" },
        domainBindings: [],
        jitPolicy: {
          enabled: false,
          default_role_id: null,
          required_entra_app_role: "TaskDesk.User",
        },
        maxRoleRank: 10,
      },
    });
    const wrongOperation = await csrfRequest(
      app,
      `/api/instance/identity-connections/${targetId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": createOperationProof.token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(wrongOperation.status).toBe(403);
    const proof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "identity_connection_configure",
      connectionId: targetId,
      request,
    });
    await db
      .update(schema.identityConnectionTable)
      .set({ configVersion: 2 })
      .where(eq(schema.identityConnectionTable.id, targetId));
    const staleVersion = await csrfRequest(
      app,
      `/api/instance/identity-connections/${targetId}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": proof.token,
        },
        body: JSON.stringify(request),
      },
      sessionCookie,
    );
    expect(staleVersion.status).toBe(409);
    const currentVersionRequest = { ...request, configVersion: 2 };
    const currentProof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "identity_connection_configure",
      connectionId: targetId,
      request: currentVersionRequest,
    });
    const [raceBinding, response] = await Promise.all([
      bindOidcSessionProvenance({
        sessionId: "disable-race-session",
        userId: ssoUser.id,
        connectionId: targetId,
        portal: "agent",
      }),
      csrfRequest(
        app,
        `/api/instance/identity-connections/${targetId}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-taskdesk-step-up-token": currentProof.token,
          },
          body: JSON.stringify(currentVersionRequest),
        },
        sessionCookie,
      ),
    ]);
    expect(typeof raceBinding).toBe("boolean");
    expect(response.status).toBe(200);
    const rows = await db
      .select({
        id: schema.sessionTable.id,
        source: schema.sessionTable.identityConnectionId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ssoUser.id))
      .orderBy(schema.sessionTable.id);
    expect(rows.filter(({ source }) => source === targetId)).toEqual([]);
    expect(rows).toEqual(
      [
        { id: "local-session-preserved", source: null },
        { id: "other-connection-session-preserved", source: otherId },
        ...(raceBinding ? [] : [{ id: "disable-race-session", source: null }]),
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    const actionRows = await db
      .select({
        id: schema.pendingActionTable.id,
        state: schema.pendingActionTable.state,
        reason: schema.pendingActionTable.invalidationReason,
      })
      .from(schema.pendingActionTable)
      .where(
        inArray(schema.pendingActionTable.id, [
          connectionSessionActionId,
          localSessionActionId,
        ]),
      );
    expect(
      Object.fromEntries(actionRows.map(({ id, ...state }) => [id, state])),
    ).toEqual({
      [connectionSessionActionId]: {
        state: "invalidated",
        reason: "credential_revoked",
      },
      [localSessionActionId]: { state: "pending", reason: null },
    });
    const invalidationAudits = await db
      .select({
        action: schema.auditLogTable.action,
        entityId: schema.auditLogTable.entityId,
        after: schema.auditLogTable.after,
      })
      .from(schema.auditLogTable)
      .where(
        inArray(schema.auditLogTable.entityId, [
          connectionSessionActionId,
          localSessionActionId,
        ]),
      );
    expect(invalidationAudits).toEqual([
      {
        action: "pending_action.decided",
        entityId: connectionSessionActionId,
        after: {
          state: "invalidated",
          invalidationReason: "credential_revoked",
        },
      },
    ]);
    await expectCredentialInvalidationPersisted(connectionSessionActionId);
    const [updated] = await db
      .select({
        enabled: schema.identityConnectionTable.enabled,
        version: schema.identityConnectionTable.configVersion,
      })
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, targetId));
    expect(updated).toEqual({ enabled: false, version: 3 });
    const [scim] = await db
      .select({ enabled: schema.scimConnectionTable.enabled })
      .from(schema.scimConnectionTable)
      .where(eq(schema.scimConnectionTable.identityConnectionId, targetId));
    expect(scim?.enabled).toBe(false);
  });

  it("keeps the source-only delete cascade from touching local or other-connection sessions", async () => {
    await setupAdmin();
    const sourceA = "delete-source-a";
    const sourceB = "delete-source-b";
    await createConnection(sourceA, false);
    await createConnection(sourceB, false);
    const now = new Date();
    await db.insert(schema.sessionTable).values([
      {
        id: "delete-source-a-session",
        token: "delete-source-a-token",
        userId: ADMIN_ID,
        portal: "agent",
        identityConnectionId: sourceA,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "delete-source-b-session",
        token: "delete-source-b-token",
        userId: ADMIN_ID,
        portal: "agent",
        identityConnectionId: sourceB,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        id: "delete-local-session",
        token: "delete-local-token",
        userId: ADMIN_ID,
        portal: "agent",
        expiresAt: new Date(now.getTime() + 60_000),
      },
    ]);

    // This is a database referential-action invariant only. Production deletion remains
    // behind the pending-action lifecycle and its audit/invalidation contract.
    await db
      .delete(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, sourceA));
    const remaining = await db
      .select({
        id: schema.sessionTable.id,
        source: schema.sessionTable.identityConnectionId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ADMIN_ID))
      .orderBy(schema.sessionTable.id);
    expect(remaining).toEqual(
      [
        { id: "delete-local-session", source: null },
        { id: "delete-source-b-session", source: sourceB },
        { id: `session-${ADMIN_ID}`, source: null },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
  });

  it("initializes disabled SCIM settings on connection creation while preserving the missing-child 404 contract", async () => {
    const { sessionCookie } = await setupAdmin();
    const app = appForTest();
    const createRequest = {
      portalScope: "agent",
      organisationId: null,
      defaultWorkspaceId: null,
      displayName: "Entra SCIM init test",
      tenantId: TENANT_ID,
      clientId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      clientSecret: "one-time-sensitive-client-secret",
      scopes: ["openid", "profile", "email"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: [],
      jitPolicy: {
        enabled: false,
        default_role_id: null,
        required_entra_app_role: null,
      },
      maxRoleRank: 10,
    } as const;
    const createProof = await stepUp(app, sessionCookie, {
      kind: "operation",
      operation: "identity_connection_create",
      request: createRequest,
    });
    const createdResponse = await csrfRequest(
      app,
      "/api/instance/identity-connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-taskdesk-step-up-token": createProof.token,
        },
        body: JSON.stringify(createRequest),
      },
      sessionCookie,
    );
    expect(createdResponse.status).toBe(201);
    rebindMockAuthenticatedSession();
    const createdBody = (await createdResponse.json()) as {
      data: { id: string };
    };
    const connectionId = createdBody.data.id;

    // Case A: connection creation persisted the companion disabled scim_connection row directly.
    const [createdScimRow] = await db
      .select({
        identityConnectionId: schema.scimConnectionTable.identityConnectionId,
        enabled: schema.scimConnectionTable.enabled,
        tokenHash: schema.scimConnectionTable.tokenHash,
      })
      .from(schema.scimConnectionTable)
      .where(eq(schema.scimConnectionTable.identityConnectionId, connectionId))
      .limit(1);
    expect(createdScimRow).toEqual({
      identityConnectionId: connectionId,
      enabled: false,
      tokenHash: null,
    });

    const agentOrigin = getConfiguredAgentOrigin();
    const adminHeaders = {
      cookie: sessionCookie,
      host: new URL(agentOrigin).host,
    };
    const scimGet1 = await app.request(
      new URL(
        `/api/instance/identity-connections/${connectionId}/scim`,
        agentOrigin,
      ),
      { headers: adminHeaders },
    );
    expect(scimGet1.status).toBe(200);
    expect(await scimGet1.json()).toMatchObject({
      configVersion: 1,
      data: { enabled: false, tokenStatus: { present: false } },
    });
    const optionsGet1 = await app.request(
      new URL(
        `/api/instance/identity-connections/${connectionId}/scim/mapping-options`,
        agentOrigin,
      ),
      { headers: adminHeaders },
    );
    expect(optionsGet1.status).toBe(200);

    // Case B: deleting the scim_connection child row restores the retained missing-child 404 contract.
    await db
      .delete(schema.scimConnectionTable)
      .where(eq(schema.scimConnectionTable.identityConnectionId, connectionId));
    expect(
      (
        await app.request(
          new URL(
            `/api/instance/identity-connections/${connectionId}/scim`,
            agentOrigin,
          ),
          { headers: adminHeaders },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          new URL(
            `/api/instance/identity-connections/${connectionId}/scim/mapping-options`,
            agentOrigin,
          ),
          { headers: adminHeaders },
        )
      ).status,
    ).toBe(404);
    const missingChildChallenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "operation",
          operation: "scim_token_rotate",
          connectionId,
          version: 1,
        }),
      },
      sessionCookie,
    );
    expect(missingChildChallenge.status).toBe(404);
  });
});

function appForTest() {
  return createApp().app;
}
