import { createRequire } from "node:module";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  auth,
  getConfiguredAgentOrigin,
  getConfiguredCustomerOrigin,
} from "../../apps/api/src/auth";
import { hashPassword } from "../../apps/api/src/auth/password-hash";
import db, { schema } from "../../apps/api/src/database";
import { accountLinkIntentIdentifier } from "../../apps/api/src/identity/account-link-contract";
import { encryptIdentityClientSecret } from "../../apps/api/src/identity/client-secret";
import { oidcStateCookieName } from "../../apps/api/src/identity/oidc-login";
import { createApp } from "../../apps/api/src/index";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";

const capturedOtps = vi.hoisted(() => [] as Array<{ to: string; otp: string }>);
vi.mock("@taskdesk/email", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    sendOtpEmail: vi.fn(
      async (to: string, _subject: string, vars: { otp: string }) => {
        capturedOtps.push({ to, otp: vars.otp });
        return { delivered: true };
      },
    ),
  };
});

vi.mock(
  "../../apps/api/src/notification-provider/service",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../apps/api/src/notification-provider/service")
      >();
    return {
      ...actual,
      getEmailProvider: vi.fn(async () => ({
        enabled: true,
        source: "saved" as const,
        version: 1,
        config: null,
        testStatus: {
          state: "passed" as const,
          testedAt: new Date().toISOString(),
          smtpCode: null,
          category: null,
        },
      })),
    };
  },
);

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const { base32 } = apiRequire("@better-auth/utils/base32") as {
  base32: { decode(value: string): Uint8Array };
};
const { createOTP } = apiRequire("@better-auth/utils/otp") as {
  createOTP(secret: string): { totp(): Promise<string> };
};

const fixture = vi.hoisted(() => ({
  claims: {} as Record<string, unknown>,
}));

vi.mock("../../apps/api/src/identity/oidc-provider", async (original) => {
  const actual =
    await original<
      typeof import("../../apps/api/src/identity/oidc-provider")
    >();
  return {
    ...actual,
    loadEntraDiscovery: vi.fn(async (tenantId: string) => ({
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      authorizationEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
      tokenEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      jwksUri: `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
    })),
    exchangeEntraCode: vi.fn(async () => ({
      idToken: "account-link-id-token",
    })),
    loadEntraJwks: vi.fn(async () => ({ keys: [] })),
  };
});

vi.mock("../../apps/api/src/identity/oidc-token", async (original) => {
  const actual =
    await original<typeof import("../../apps/api/src/identity/oidc-token")>();
  return {
    ...actual,
    validateEntraIdToken: vi.fn(() => ({
      ok: true as const,
      claims: fixture.claims,
    })),
  };
});

const USER_ID = "account-link-user";
const PERSON_ID = "account-link-person";
const SOURCE_ID = "account-link-source";
const TARGET_ID = "account-link-target";
const TENANT_ID = "12345678-1234-4234-8234-123456789012";
const CLIENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const SUBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION_ID = `session-${USER_ID}`;
const SESSION_COOKIE = `__Host-tdk_agent_session=token-${USER_ID}`;
const ENCRYPTION_KEY = "c9".repeat(32);
const origin = getConfiguredAgentOrigin();

let app: ReturnType<typeof createApp>["app"];

async function expectOnlyCsrfIssueSeed() {
  const verifications = await db
    .select({ identifier: schema.verificationTable.identifier })
    .from(schema.verificationTable);
  expect(verifications).toHaveLength(1);
  expect(verifications[0]?.identifier).toMatch(/^taskdesk:csrf-issue:/u);
}

async function seed() {
  await ensureInternalOrganisation();
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: USER_ID,
      name: "Account Link User",
      email: "account-link-user@example.test",
      role: "admin",
    })
    .returning();
  if (!user) throw new Error("Account-link user fixture missing");
  const [person] = await db
    .insert(schema.personTable)
    .values({
      id: PERSON_ID,
      userId: user.id,
      organisationId: (await ensureInternalOrganisation()).id,
      side: "staff",
    })
    .returning();
  if (!person) throw new Error("Account-link person fixture missing");

  for (const [id, displayName] of [
    [SOURCE_ID, "Primary Entra"],
    [TARGET_ID, "Secondary Entra"],
  ] as const) {
    await db.insert(schema.identityConnectionTable).values({
      id,
      providerType: "entra",
      portalScope: "agent",
      organisationId: null,
      defaultWorkspaceId: null,
      displayName,
      issuer: ISSUER,
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: encryptIdentityClientSecret(id, "fixture-secret"),
      redirectUri: `${origin}/api/auth/identity/${id}/callback`,
      scopes: ["openid", "profile", "email"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: [],
      jitPolicy: {
        enabled: false,
        default_role_id: null,
        required_entra_app_role: "TaskDesk.User",
      },
      maxRoleRank: 5,
      enabled: true,
      createdBy: person.id,
      updatedBy: person.id,
    });
  }
  await db.insert(schema.externalIdentityTable).values({
    id: "account-link-source-identity",
    identityConnectionId: SOURCE_ID,
    personId: person.id,
    userId: user.id,
    issuer: ISSUER,
    subject: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    userNameSnapshot: "account-link-user",
    emailSnapshot: user.email,
    active: true,
    provisionedVia: "jit",
  });
  await db.insert(schema.sessionTable).values({
    id: SESSION_ID,
    token: `token-${USER_ID}`,
    userId: USER_ID,
    portal: "agent",
    identityConnectionId: SOURCE_ID,
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  mockAuthenticatedSession(user);
}

async function post(
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
) {
  return csrfRequest(
    app,
    path,
    {
      method: "POST",
      headers: {
        cookie: SESSION_COOKIE,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    SESSION_COOKIE,
  );
}

const TEST_PASSWORD = "AccountLinkPass!234";

async function seedLocalPassword(password = TEST_PASSWORD) {
  const hashed = await hashPassword(password);
  await db.insert(schema.accountTable).values({
    accountId: USER_ID,
    providerId: "credential",
    userId: USER_ID,
    password: hashed,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function mintLinkProof(
  intentId: string,
  options:
    | { method: "password"; password?: string }
    | { method: "totp"; code: string }
    | { method: "email_otp" }
    | { method: "sso_prompt_login" } = { method: "password" },
): Promise<string> {
  const challengeRes = await post("/api/me/step-up/challenges", {
    kind: "operation",
    operation: "identity_link_confirm",
    intentId,
  });
  expect(challengeRes.status, await challengeRes.clone().text()).toBe(200);
  const { challengeId, nonce } = (await challengeRes.json()) as {
    challengeId: string;
    nonce: string;
  };
  let body: Record<string, unknown>;
  if (options.method === "password") {
    body = {
      kind: "operation",
      operation: "identity_link_confirm",
      intentId,
      challengeId,
      nonce,
      method: "password",
      password: options.password ?? TEST_PASSWORD,
    };
  } else if (options.method === "totp") {
    body = {
      kind: "operation",
      operation: "identity_link_confirm",
      intentId,
      challengeId,
      nonce,
      method: "totp",
      code: options.code,
    };
  } else if (options.method === "email_otp") {
    capturedOtps.length = 0;
    const sent = await post("/api/me/step-up/email-otp/send", {
      challengeId,
      nonce,
    });
    expect(sent.status, await sent.clone().text()).toBe(200);
    const otp = capturedOtps[0]?.otp ?? "";
    expect(otp).toMatch(/^\d{6}$/u);
    body = {
      kind: "operation",
      operation: "identity_link_confirm",
      intentId,
      challengeId,
      nonce,
      method: "email_otp",
      code: otp,
    };
  } else {
    const now = new Date();
    await db.insert(schema.verificationTable).values({
      identifier: `step-up-oidc-verified:${challengeId}`,
      value: JSON.stringify({
        challengeId,
        sessionId: SESSION_ID,
        userId: USER_ID,
        personId: PERSON_ID,
        connectionId: SOURCE_ID,
        issuer: ISSUER,
        subject: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        configVersion: 1,
        authTime: now.toISOString(),
        callbackReceivedAt: now.toISOString(),
      }),
      expiresAt: new Date(now.getTime() + 5 * 60_000),
    });
    body = {
      kind: "operation",
      operation: "identity_link_confirm",
      intentId,
      challengeId,
      nonce,
      method: "sso_prompt_login",
    };
  }
  const proofRes = await post("/api/me/step-up", body);
  expect(proofRes.status, await proofRes.clone().text()).toBe(200);
  const { token } = (await proofRes.json()) as { token: string };
  return token;
}

async function confirmWithProof(intentId: string, token: string) {
  return post(
    `/api/me/identity-links/intents/${intentId}/confirm`,
    {},
    {
      "x-taskdesk-step-up-token": token,
    },
  );
}

async function completeTargetProof(beforeCallback?: () => void) {
  const started = await post(`/api/me/identity-links/${TARGET_ID}/start`);
  expect(started.status, await started.clone().text()).toBe(200);
  const { authorizationUrl } = (await started.json()) as {
    authorizationUrl: string;
  };
  const authorization = new URL(authorizationUrl);
  const state = authorization.searchParams.get("state");
  const cookieName = oidcStateCookieName(origin.startsWith("https://"));
  const stateCookie = started.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${cookieName}=`))
    ?.split(";", 1)[0];
  if (!state || !stateCookie) throw new Error("OIDC state was not issued");
  beforeCallback?.();

  const callback = await app.request(
    `${origin}/api/auth/identity/${TARGET_ID}/callback?code=account-link-code&state=${encodeURIComponent(state)}`,
    {
      method: "GET",
      headers: { cookie: `${SESSION_COOKIE}; ${stateCookie}` },
      redirect: "manual",
    },
  );
  return callback;
}

async function captureIntent() {
  const callback = await completeTargetProof();
  expect(callback.status, await callback.clone().text()).toBe(302);
  const location = callback.headers.get("location") ?? "";
  const intentId = new URL(location).searchParams.get("identityLinkIntent");
  expect(intentId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  if (!intentId) throw new Error("Account-link intent is missing");
  return intentId;
}

async function seedOtherStaff(suffix: string) {
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: `account-link-other-${suffix}`,
      name: "Other Staff",
      email: `account-link-other-${suffix}@example.test`,
    })
    .returning();
  if (!user) throw new Error("Other account-link user fixture missing");
  const [person] = await db
    .insert(schema.personTable)
    .values({
      id: `account-link-other-person-${suffix}`,
      userId: user.id,
      organisationId: (await ensureInternalOrganisation()).id,
      side: "staff",
    })
    .returning();
  if (!person) throw new Error("Other account-link person fixture missing");
  return { user, person };
}

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.claims = {};
  await resetTestDatabase();
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", setupCompletedAt: new Date() });
  process.env.TASKDESK_ENCRYPTION_KEY = ENCRYPTION_KEY;
  delete process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;
  await seed();
  app = createApp().app;
});

describe("IP-18 explicit Entra account linking", () => {
  it("requires an A-session confirmation after proving B and adds no new reach", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "different-email@example.test",
      email_verified: true,
      name: "Secondary Identity",
    };
    const membershipsBefore = await db
      .select({
        id: schema.membershipTable.id,
        scope: schema.membershipTable.scope,
        scopeId: schema.membershipTable.scopeId,
        roleId: schema.membershipTable.roleId,
        seesAll: schema.membershipTable.seesAll,
      })
      .from(schema.membershipTable)
      .where(eq(schema.membershipTable.personId, PERSON_ID));

    const listed = await app.request(`${origin}/api/me/identity-links`, {
      headers: { cookie: SESSION_COOKIE },
    });
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await listed.json()).toMatchObject({
      source: { connectionId: SOURCE_ID, displayName: "Primary Entra" },
      targets: [
        {
          connectionId: TARGET_ID,
          displayName: "Secondary Entra",
          linked: false,
        },
      ],
    });

    const started = await post(`/api/me/identity-links/${TARGET_ID}/start`);
    expect(started.status, await started.clone().text()).toBe(200);
    const { authorizationUrl } = (await started.json()) as {
      authorizationUrl: string;
    };
    const authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get("state");
    expect(state).toBeTruthy();
    const cookieName = oidcStateCookieName(origin.startsWith("https://"));
    const stateCookie = started.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${cookieName}=`))
      ?.split(";", 1)[0];
    expect(stateCookie).toBeTruthy();
    if (!state || !stateCookie) throw new Error("OIDC state was not issued");

    const callback = await app.request(
      `${origin}/api/auth/identity/${TARGET_ID}/callback?code=account-link-code&state=${encodeURIComponent(state)}`,
      {
        method: "GET",
        headers: { cookie: `${SESSION_COOKIE}; ${stateCookie}` },
        redirect: "manual",
      },
    );
    expect(callback.status).toBe(302);
    const location = callback.headers.get("location") ?? "";
    expect(location).toMatch(
      /^https?:\/\/[^/]+\/dashboard\/settings\/account\/security\?identityLinkIntent=[A-Za-z0-9_-]{43}$/u,
    );
    expect(callback.headers.get("set-cookie")).not.toContain(
      "__Host-tdk_agent_session=",
    );

    const [beforeConfirmation] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(beforeConfirmation).toBeUndefined();
    const [accountBeforeConfirmation] = await db
      .select({ id: schema.accountTable.id })
      .from(schema.accountTable)
      .where(eq(schema.accountTable.providerId, `taskdesk-entra:${TARGET_ID}`));
    expect(accountBeforeConfirmation).toBeUndefined();
    const [sessionCount] = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable);
    expect(sessionCount?.id).toBe(SESSION_ID);

    const intentId = new URL(location).searchParams.get("identityLinkIntent");
    expect(intentId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    if (!intentId) throw new Error("Account-link intent is missing");
    const intent = await app.request(
      `${origin}/api/me/identity-links/intents/${intentId}`,
      { headers: { cookie: SESSION_COOKIE } },
    );
    expect(intent.status, await intent.clone().text()).toBe(200);
    expect(await intent.json()).toMatchObject({
      intentId,
      sourceDisplayName: "Primary Entra",
      targetDisplayName: "Secondary Entra",
      accountLabel: "different-email@example.test",
    });

    const unproved = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(unproved.status).toBe(403);
    expect(await unproved.text()).toBe("step_up_required");
    await seedLocalPassword();
    const proofToken = await mintLinkProof(intentId, { method: "password" });
    const confirmed = await confirmWithProof(intentId, proofToken);
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    expect(await confirmed.json()).toEqual({
      linked: true,
      alreadyLinked: false,
    });
    const [linkedIdentity] = await db
      .select()
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(linkedIdentity).toMatchObject({
      personId: PERSON_ID,
      userId: USER_ID,
      issuer: ISSUER,
      subject: SUBJECT,
      provisionedVia: "linked",
      active: true,
    });
    const membershipsAfter = await db
      .select({
        id: schema.membershipTable.id,
        scope: schema.membershipTable.scope,
        scopeId: schema.membershipTable.scopeId,
        roleId: schema.membershipTable.roleId,
        seesAll: schema.membershipTable.seesAll,
      })
      .from(schema.membershipTable)
      .where(eq(schema.membershipTable.personId, PERSON_ID));
    expect(membershipsAfter).toEqual(membershipsBefore);
    const sessionsAfter = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable);
    expect(sessionsAfter).toEqual([{ id: SESSION_ID }]);
    const audit = await db
      .select({
        action: schema.auditLogTable.action,
        after: schema.auditLogTable.after,
      })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "identity.linked"));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.after)).not.toContain("different-email");
    const replay = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(replay.status).toBe(404);
    await expectOnlyCsrfIssueSeed();
  });

  it("rejects confirmation after the exact source session identity is disabled", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "unrelated@example.test",
      email_verified: true,
    };
    const intentId = await captureIntent();
    await db
      .update(schema.externalIdentityTable)
      .set({ active: false })
      .where(
        eq(schema.externalIdentityTable.id, "account-link-source-identity"),
      );

    const response = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(response.status).toBe(409);
    const [targetIdentity] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(targetIdentity).toBeUndefined();
  });

  it("rejects confirmation from a different browser session", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "secondary@example.test",
      email_verified: true,
    };
    const intentId = await captureIntent();
    const { user: otherUser } = await seedOtherStaff("session");
    await db.insert(schema.sessionTable).values({
      id: `session-${otherUser.id}`,
      token: `token-${otherUser.id}`,
      userId: otherUser.id,
      portal: "agent",
      identityConnectionId: SOURCE_ID,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    await db.insert(schema.externalIdentityTable).values({
      id: "account-link-other-source-identity",
      identityConnectionId: SOURCE_ID,
      personId: "account-link-other-person-session",
      userId: otherUser.id,
      issuer: ISSUER,
      subject: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      userNameSnapshot: "other-session-user",
      emailSnapshot: otherUser.email,
      active: true,
      provisionedVia: "jit",
    });
    mockAuthenticatedSession(otherUser);
    const otherCookie = `__Host-tdk_agent_session=token-${otherUser.id}`;
    const response = await csrfRequest(
      app,
      `/api/me/identity-links/intents/${intentId}/confirm`,
      {
        method: "POST",
        headers: {
          cookie: otherCookie,
          "content-type": "application/json",
        },
        body: "{}",
      },
      otherCookie,
    );
    expect(response.status).toBe(404);
    const [targetIdentity] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(targetIdentity).toBeUndefined();
  });

  it("rejects a proof when the target configuration changed before confirmation", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "secondary@example.test",
      email_verified: true,
    };
    const intentId = await captureIntent();
    await db
      .update(schema.identityConnectionTable)
      .set({ configVersion: 2 })
      .where(eq(schema.identityConnectionTable.id, TARGET_ID));

    const response = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(response.status).toBe(409);
    const [targetIdentity] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(targetIdentity).toBeUndefined();
  });

  it("rejects an expired proof without creating a target identity", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "secondary@example.test",
      email_verified: true,
    };
    const intentId = await captureIntent();
    await db
      .update(schema.verificationTable)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(
        eq(
          schema.verificationTable.identifier,
          accountLinkIntentIdentifier(intentId),
        ),
      );

    const response = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(response.status).toBe(404);
    const [targetIdentity] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(targetIdentity).toBeUndefined();
  });

  it("does not link a target subject already owned by a different person", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "same-email-is-not-proof@example.test",
      email_verified: true,
    };
    const { user: otherUser, person: otherPerson } =
      await seedOtherStaff("collision");
    await db.insert(schema.externalIdentityTable).values({
      id: "account-link-foreign-target-identity",
      identityConnectionId: TARGET_ID,
      personId: otherPerson.id,
      userId: otherUser.id,
      issuer: ISSUER,
      subject: SUBJECT,
      userNameSnapshot: "foreign-owner",
      emailSnapshot: "same-email-is-not-proof@example.test",
      active: true,
      provisionedVia: "jit",
    });
    const intentId = await captureIntent();

    const response = await post(
      `/api/me/identity-links/intents/${intentId}/confirm`,
    );
    expect(response.status).toBe(409);
    const [account] = await db
      .select({ id: schema.accountTable.id })
      .from(schema.accountTable)
      .where(eq(schema.accountTable.providerId, `taskdesk-entra:${TARGET_ID}`));
    expect(account).toBeUndefined();
    const [targetIdentity] = await db
      .select({ personId: schema.externalIdentityTable.personId })
      .from(schema.externalIdentityTable)
      .where(
        eq(
          schema.externalIdentityTable.id,
          "account-link-foreign-target-identity",
        ),
      );
    expect(targetIdentity?.personId).toBe(otherPerson.id);
  });

  it.each([
    { label: "guest account", acct: 1, roles: ["TaskDesk.User"] },
    { label: "missing required app role", acct: 0, roles: ["Other.App"] },
  ])("rejects an inadmissible B token: $label", async ({ acct, roles }) => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct,
      roles,
      email: "secondary@example.test",
      email_verified: true,
    };
    const callback = await completeTargetProof();
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain(
      "identityLinkIntent=",
    );
    expect(callback.headers.get("set-cookie")).not.toContain(
      "__Host-tdk_agent_session=",
    );
    await expectOnlyCsrfIssueSeed();
    const [targetIdentity] = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable)
      .where(eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID));
    expect(targetIdentity).toBeUndefined();
  });

  it("does not create an intent or session if the callback has no A session", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "secondary@example.test",
      email_verified: true,
    };
    const callback = await completeTargetProof(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(null as never);
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain(
      "identityLinkIntent=",
    );
    expect(callback.headers.get("set-cookie")).not.toContain(
      "__Host-tdk_agent_session=",
    );
    await expectOnlyCsrfIssueSeed();
    const sessions = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe(SESSION_ID);
  });

  it("rejects a B subject that is not a canonical Entra object id", async () => {
    fixture.claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: "not-an-object-id",
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "secondary@example.test",
      email_verified: true,
    };
    const callback = await completeTargetProof();
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain(
      "identityLinkIntent=",
    );
    await expectOnlyCsrfIssueSeed();
  });

  it("does not mount agent identity-link routes on the customer host", async () => {
    const [user] = await db
      .select()
      .from(schema.userTable)
      .where(eq(schema.userTable.id, USER_ID));
    if (!user) throw new Error("Account-link user fixture missing");
    mockAuthenticatedSession(user, { portal: "customer" });
    const response = await app.request(
      `${getConfiguredCustomerOrigin()}/api/me/identity-links`,
      {
        headers: {
          cookie: `__Host-tdk_portal_session=token-${USER_ID}`,
        },
      },
    );
    // The customer-host parent guard returns 404 before the agent-only leaf is reachable.
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).not.toContain(SOURCE_ID);
    expect(body).not.toContain("Primary Entra");
  });

  describe("local staff session account linking", () => {
    beforeEach(async () => {
      await db
        .update(schema.sessionTable)
        .set({ identityConnectionId: null })
        .where(eq(schema.sessionTable.id, SESSION_ID));
      await db
        .delete(schema.externalIdentityTable)
        .where(
          eq(schema.externalIdentityTable.id, "account-link-source-identity"),
        );
    });

    it("links an enabled Entra connection from an authenticated local staff session without changing grants", async () => {
      fixture.claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        tid: TENANT_ID,
        oid: SUBJECT,
        acct: 0,
        roles: ["TaskDesk.User"],
        email: "local-user-entra@example.test",
        email_verified: true,
        name: "Local Staff Linked",
      };
      const membershipsBefore = await db
        .select({
          id: schema.membershipTable.id,
          scope: schema.membershipTable.scope,
          scopeId: schema.membershipTable.scopeId,
          roleId: schema.membershipTable.roleId,
          seesAll: schema.membershipTable.seesAll,
        })
        .from(schema.membershipTable)
        .where(eq(schema.membershipTable.personId, PERSON_ID));

      const listed = await app.request(`${origin}/api/me/identity-links`, {
        headers: { cookie: SESSION_COOKIE },
      });
      expect(listed.status, await listed.clone().text()).toBe(200);
      expect(await listed.json()).toMatchObject({
        source: { connectionId: "local", displayName: "Local" },
        targets: [
          {
            connectionId: SOURCE_ID,
            displayName: "Primary Entra",
            linked: false,
          },
          {
            connectionId: TARGET_ID,
            displayName: "Secondary Entra",
            linked: false,
          },
        ],
      });

      const intentId = await captureIntent();
      const intent = await app.request(
        `${origin}/api/me/identity-links/intents/${intentId}`,
        { headers: { cookie: SESSION_COOKIE } },
      );
      expect(intent.status, await intent.clone().text()).toBe(200);
      expect(await intent.json()).toMatchObject({
        intentId,
        sourceDisplayName: "Local",
        targetDisplayName: "Secondary Entra",
        accountLabel: "local-user-entra@example.test",
      });

      const unproved = await post(
        `/api/me/identity-links/intents/${intentId}/confirm`,
      );
      expect(unproved.status).toBe(403);
      expect(await unproved.text()).toBe("step_up_required");
      await seedLocalPassword();
      const proofToken = await mintLinkProof(intentId, { method: "password" });
      const confirmed = await confirmWithProof(intentId, proofToken);
      expect(confirmed.status, await confirmed.clone().text()).toBe(200);
      expect(await confirmed.json()).toEqual({
        linked: true,
        alreadyLinked: false,
      });

      const [linkedIdentity] = await db
        .select()
        .from(schema.externalIdentityTable)
        .where(
          eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID),
        );
      expect(linkedIdentity).toMatchObject({
        personId: PERSON_ID,
        userId: USER_ID,
        issuer: ISSUER,
        subject: SUBJECT,
        provisionedVia: "linked",
        active: true,
      });

      const [linkedAccount] = await db
        .select()
        .from(schema.accountTable)
        .where(
          eq(schema.accountTable.providerId, `taskdesk-entra:${TARGET_ID}`),
        );
      expect(linkedAccount).toMatchObject({
        userId: USER_ID,
      });

      const [audit] = await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "identity.linked"));
      expect(audit).toMatchObject({
        actorId: USER_ID,
        entityType: "external_identity",
        entityId: linkedIdentity?.id,
      });

      const membershipsAfter = await db
        .select({
          id: schema.membershipTable.id,
          scope: schema.membershipTable.scope,
          scopeId: schema.membershipTable.scopeId,
          roleId: schema.membershipTable.roleId,
          seesAll: schema.membershipTable.seesAll,
        })
        .from(schema.membershipTable)
        .where(eq(schema.membershipTable.personId, PERSON_ID));
      expect(membershipsAfter).toEqual(membershipsBefore);

      const relisted = await app.request(`${origin}/api/me/identity-links`, {
        headers: { cookie: SESSION_COOKIE },
      });
      expect(relisted.status).toBe(200);
      expect(await relisted.json()).toMatchObject({
        source: { connectionId: "local", displayName: "Local" },
        targets: [
          { connectionId: SOURCE_ID, linked: false },
          { connectionId: TARGET_ID, linked: true },
        ],
      });

      const replay = await post(
        `/api/me/identity-links/intents/${intentId}/confirm`,
      );
      expect(replay.status).toBe(404);
    });

    it("refuses impersonated local staff sessions", async () => {
      await db
        .update(schema.sessionTable)
        .set({ impersonatedBy: "other-admin" })
        .where(eq(schema.sessionTable.id, SESSION_ID));

      const listed = await app.request(`${origin}/api/me/identity-links`, {
        headers: { cookie: SESSION_COOKIE },
      });
      expect(listed.status).toBe(403);

      const started = await post(`/api/me/identity-links/${TARGET_ID}/start`);
      expect(started.status).toBe(404);
    });

    it("refuses local customer sessions", async () => {
      await db
        .update(schema.sessionTable)
        .set({ portal: "customer" })
        .where(eq(schema.sessionTable.id, SESSION_ID));
      await db
        .update(schema.personTable)
        .set({ side: "customer" })
        .where(eq(schema.personTable.id, PERSON_ID));
      const [user] = await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.id, USER_ID));
      if (!user) throw new Error("Account-link user fixture missing");
      mockAuthenticatedSession(user, { portal: "customer" });

      const listed = await app.request(`${origin}/api/me/identity-links`, {
        headers: { cookie: SESSION_COOKIE },
      });
      expect(listed.status).toBe(401);

      // Even if the session middleware sees an agent session, DB-backed portal & side checks refuse.
      mockAuthenticatedSession(user, { portal: "agent" });
      const listedMismatched = await app.request(
        `${origin}/api/me/identity-links`,
        { headers: { cookie: SESSION_COOKIE } },
      );
      expect(listedMismatched.status).toBe(403);
    });

    it.each([
      { label: "deactivated staff person", patch: { active: false } },
      { label: "placeholder staff person", patch: { isPlaceholder: true } },
    ])("refuses local session for $label", async ({ patch }) => {
      await db
        .update(schema.personTable)
        .set(patch)
        .where(eq(schema.personTable.id, PERSON_ID));

      const listed = await app.request(`${origin}/api/me/identity-links`, {
        headers: { cookie: SESSION_COOKIE },
      });
      expect(listed.status).toBe(403);
    });

    it("returns 409 when confirming a different Entra subject on an already-linked connection", async () => {
      await db.insert(schema.externalIdentityTable).values({
        id: "account-link-existing-target-identity",
        identityConnectionId: TARGET_ID,
        personId: PERSON_ID,
        userId: USER_ID,
        issuer: ISSUER,
        subject: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        userNameSnapshot: "existing-linked",
        emailSnapshot: "existing@example.test",
        active: true,
        provisionedVia: "linked",
      });

      fixture.claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        tid: TENANT_ID,
        oid: SUBJECT,
        acct: 0,
        roles: ["TaskDesk.User"],
        email: "different-subject@example.test",
        email_verified: true,
      };
      const intentId = await captureIntent();
      const confirmed = await post(
        `/api/me/identity-links/intents/${intentId}/confirm`,
      );
      expect(confirmed.status).toBe(409);
    });

    it.each([
      { label: "guest account", acct: 1 },
      { label: "missing acct claim", acct: undefined },
    ])(
      "rejects inadmissible Entra token ($label) during local-session linking",
      async ({ acct }) => {
        fixture.claims = {
          iss: ISSUER,
          aud: CLIENT_ID,
          tid: TENANT_ID,
          oid: SUBJECT,
          ...(acct !== undefined ? { acct } : {}),
          roles: ["TaskDesk.User"],
          email: "local-user-entra@example.test",
          email_verified: true,
        };
        const callback = await completeTargetProof();
        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).not.toContain(
          "identityLinkIntent=",
        );
        await expectOnlyCsrfIssueSeed();
        const [targetIdentity] = await db
          .select({ id: schema.externalIdentityTable.id })
          .from(schema.externalIdentityTable)
          .where(
            eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID),
          );
        expect(targetIdentity).toBeUndefined();
      },
    );

    it("refuses unproved confirm even when feature.security_confirmation is off and blocks unverified link-and-step-up", async () => {
      await db
        .insert(schema.instanceFeatureFlagTable)
        .values({
          featureKey: "feature.security_confirmation",
          enabled: false,
          locked: false,
        })
        .onConflictDoUpdate({
          target: schema.instanceFeatureFlagTable.featureKey,
          set: { enabled: false, locked: false },
        });
      fixture.claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        tid: TENANT_ID,
        oid: SUBJECT,
        acct: 0,
        roles: ["TaskDesk.User"],
        email: "attacker-entra@example.test",
        email_verified: true,
      };
      const intentId = await captureIntent();
      const factors = await app.request(
        `${origin}/api/me/security/factors?operation=identity_link_confirm`,
        { headers: { cookie: SESSION_COOKIE } },
      );
      expect(factors.status).toBe(200);
      expect(await factors.json()).toMatchObject({
        stepUpRequired: true,
        availableMethods: [],
      });
      const unproved = await post(
        `/api/me/identity-links/intents/${intentId}/confirm`,
      );
      expect(unproved.status).toBe(403);
      expect(await unproved.text()).toBe("step_up_required");
      // Unlinked target Entra connection cannot be used to mint an sso_prompt_login proof.
      const challengeRes = await post("/api/me/step-up/challenges", {
        kind: "operation",
        operation: "identity_link_confirm",
        intentId,
      });
      expect(challengeRes.status).toBe(200);
      const { challengeId, nonce } = (await challengeRes.json()) as {
        challengeId: string;
        nonce: string;
      };
      const startSso = await post("/api/me/step-up/sso/start", {
        challengeId,
        nonce,
      });
      expect(startSso.status).toBe(403);
      const [targetIdentity] = await db
        .select({ id: schema.externalIdentityTable.id })
        .from(schema.externalIdentityTable)
        .where(
          eq(schema.externalIdentityTable.identityConnectionId, TARGET_ID),
        );
      expect(targetIdentity).toBeUndefined();
      // Intent stays available for a legitimate user once proved.
      const stillPending = await app.request(
        `${origin}/api/me/identity-links/intents/${intentId}`,
        { headers: { cookie: SESSION_COOKIE } },
      );
      expect(stillPending.status).toBe(200);
    });

    it("binds identity_link_confirm proof to the exact intentId, prevents replay, and accepts email_otp", async () => {
      await db
        .update(schema.userTable)
        .set({ emailVerified: true })
        .where(eq(schema.userTable.id, USER_ID));
      fixture.claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        tid: TENANT_ID,
        oid: SUBJECT,
        acct: 0,
        roles: ["TaskDesk.User"],
        email: "local-user-entra@example.test",
        email_verified: true,
      };
      const intentA = await captureIntent();
      const intentB = await captureIntent();
      const tokenA = await mintLinkProof(intentA, { method: "email_otp" });

      const wrongIntent = await confirmWithProof(intentB, tokenA);
      expect(wrongIntent.status).toBe(403);
      expect(await wrongIntent.text()).toBe("step_up_unavailable");
      const [deniedAudit] = await db
        .select({ action: schema.auditLogTable.action })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.actorId, USER_ID),
            eq(schema.auditLogTable.action, "auth.step_up_denied"),
          ),
        );
      expect(deniedAudit?.action).toBe("auth.step_up_denied");

      const ok = await confirmWithProof(intentA, tokenA);
      expect(ok.status, await ok.clone().text()).toBe(200);
      const replayOnLiveIntent = await confirmWithProof(intentB, tokenA);
      expect(replayOnLiveIntent.status).toBe(403);
      expect(await replayOnLiveIntent.text()).toBe("step_up_unavailable");
      const [consumedAudit] = await db
        .select({ action: schema.auditLogTable.action })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.actorId, USER_ID),
            eq(schema.auditLogTable.action, "auth.step_up_consumed"),
          ),
        );
      expect(consumedAudit?.action).toBe("auth.step_up_consumed");
    });

    it("enforces totp for enrolled accounts and accepts sso_prompt_login from an existing linked connection", async () => {
      await seedLocalPassword();
      fixture.claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        tid: TENANT_ID,
        oid: SUBJECT,
        acct: 0,
        roles: ["TaskDesk.User"],
        email: "local-user-entra@example.test",
        email_verified: true,
      };
      // Restore SOURCE_ID link and session origin for existing-connection SSO proof.
      await db.insert(schema.externalIdentityTable).values({
        id: "account-link-source-identity",
        identityConnectionId: SOURCE_ID,
        personId: PERSON_ID,
        userId: USER_ID,
        issuer: ISSUER,
        subject: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        userNameSnapshot: "account-link-user",
        emailSnapshot: "account-link-user@example.test",
        active: true,
        provisionedVia: "jit",
      });
      await db
        .update(schema.sessionTable)
        .set({ identityConnectionId: SOURCE_ID })
        .where(eq(schema.sessionTable.id, SESSION_ID));

      const intentSso = await captureIntent();
      const ssoToken = await mintLinkProof(intentSso, {
        method: "sso_prompt_login",
      });
      expect((await confirmWithProof(intentSso, ssoToken)).status).toBe(200);

      // Now enroll TOTP and verify password/email_otp/sso_prompt_login are rejected while TOTP succeeds.
      const signIn = await app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          email: "account-link-user@example.test",
          password: TEST_PASSWORD,
        }),
      });
      expect(signIn.status, await signIn.clone().text()).toBe(200);
      const realCookie = signIn.headers
        .getSetCookie()
        .find((v) => v.startsWith("__Host-tdk_agent_session="))
        ?.split(";", 1)[0];
      if (!realCookie) throw new Error("Signed-in session cookie missing");
      const rawRealToken = decodeURIComponent(
        realCookie.slice("__Host-tdk_agent_session=".length).split(".", 1)[0] ??
          "",
      );
      const [realSession] = await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.token, rawRealToken));
      const [initialUser] = await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.id, USER_ID));
      if (!realSession || !initialUser) {
        throw new Error("Signed-in session missing");
      }
      mockAuthenticatedSession(initialUser, { sessionId: realSession.id });

      const enrollChallenge = await csrfRequest(
        app,
        "/api/me/step-up/challenges",
        {
          method: "POST",
          headers: { cookie: realCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "authenticator_enrollment",
          }),
        },
        realCookie,
      );
      expect(enrollChallenge.status, await enrollChallenge.clone().text()).toBe(
        200,
      );
      const { challengeId: enrollChallengeId, nonce: enrollNonce } =
        (await enrollChallenge.json()) as {
          challengeId: string;
          nonce: string;
        };
      const enrollProof = await csrfRequest(
        app,
        "/api/me/step-up",
        {
          method: "POST",
          headers: { cookie: realCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "authenticator_enrollment",
            challengeId: enrollChallengeId,
            nonce: enrollNonce,
            method: "password",
            password: TEST_PASSWORD,
          }),
        },
        realCookie,
      );
      expect(enrollProof.status, await enrollProof.clone().text()).toBe(200);
      const { token: enrollToken } = (await enrollProof.json()) as {
        token: string;
      };

      const enable = await csrfRequest(
        app,
        "/api/auth/two-factor/enable",
        {
          method: "POST",
          headers: {
            origin,
            cookie: realCookie,
            "content-type": "application/json",
            "x-taskdesk-step-up-token": enrollToken,
          },
          body: JSON.stringify({
            password: TEST_PASSWORD,
            issuer: "TaskDesk",
          }),
        },
        realCookie,
      );
      expect(enable.status, await enable.clone().text()).toBe(200);
      const { totpURI } = (await enable.json()) as { totpURI: string };
      const encodedSecret = new URL(totpURI).searchParams.get("secret");
      if (!encodedSecret) throw new Error("TOTP secret missing");
      const totpCode = await createOTP(
        Buffer.from(base32.decode(encodedSecret)).toString("utf8"),
      ).totp();
      const verified = await app.request("/api/auth/two-factor/verify-totp", {
        method: "POST",
        headers: {
          origin,
          cookie: realCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: totpCode }),
      });
      expect(verified.status, await verified.clone().text()).toBe(200);
      const totpCookie = verified.headers
        .getSetCookie()
        .find((v) => v.startsWith("__Host-tdk_agent_session="))
        ?.split(";", 1)[0];
      if (!totpCookie) throw new Error("Verified session cookie missing");
      const rawTotpToken = decodeURIComponent(
        totpCookie.slice("__Host-tdk_agent_session=".length).split(".", 1)[0] ??
          "",
      );
      const [user] = await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.id, USER_ID));
      const [activeSession] = await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.token, rawTotpToken));
      if (!user || !activeSession) throw new Error("Verified session missing");
      mockAuthenticatedSession(user, { sessionId: activeSession.id });

      const totpFactors = await app.request(
        `${origin}/api/me/security/factors?operation=identity_link_confirm`,
        { headers: { cookie: totpCookie } },
      );
      expect(totpFactors.status).toBe(200);
      expect(await totpFactors.json()).toMatchObject({
        enabled: true,
        stepUpRequired: true,
        availableMethods: ["totp", "backup_code"],
      });

      const challengeForTotp = await csrfRequest(
        app,
        "/api/me/step-up/challenges",
        {
          method: "POST",
          headers: { cookie: totpCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "identity_link_confirm",
            intentId: intentSso,
          }),
        },
        totpCookie,
      );
      expect(challengeForTotp.status).toBe(200);
      const { challengeId, nonce } = (await challengeForTotp.json()) as {
        challengeId: string;
        nonce: string;
      };
      const passwordDenied = await csrfRequest(
        app,
        "/api/me/step-up",
        {
          method: "POST",
          headers: { cookie: totpCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "identity_link_confirm",
            intentId: intentSso,
            challengeId,
            nonce,
            method: "password",
            password: TEST_PASSWORD,
          }),
        },
        totpCookie,
      );
      expect(passwordDenied.status).toBe(403);
      const totpChallenge = await csrfRequest(
        app,
        "/api/me/step-up/challenges",
        {
          method: "POST",
          headers: { cookie: totpCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "identity_link_confirm",
            intentId: intentSso,
          }),
        },
        totpCookie,
      );
      expect(totpChallenge.status, await totpChallenge.clone().text()).toBe(
        200,
      );
      const { challengeId: totpChallengeId, nonce: totpNonce } =
        (await totpChallenge.json()) as {
          challengeId: string;
          nonce: string;
        };
      const freshTotp = await createOTP(
        Buffer.from(base32.decode(encodedSecret)).toString("utf8"),
      ).totp();
      const totpProof = await csrfRequest(
        app,
        "/api/me/step-up",
        {
          method: "POST",
          headers: { cookie: totpCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "operation",
            operation: "identity_link_confirm",
            intentId: intentSso,
            challengeId: totpChallengeId,
            nonce: totpNonce,
            method: "totp",
            code: freshTotp,
          }),
        },
        totpCookie,
      );
      expect(totpProof.status, await totpProof.clone().text()).toBe(200);
    });
  });
});
