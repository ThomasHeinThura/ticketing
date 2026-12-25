import { createRequire } from "node:module";
import { and, desc, eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getConfiguredAgentOrigin } from "../../../apps/api/src/auth";
import db, { schema } from "../../../apps/api/src/database";
import { encryptIdentityClientSecret } from "../../../apps/api/src/identity/client-secret";
import { oidcStateCookieName } from "../../../apps/api/src/identity/oidc-login";
import { createApp } from "../../../apps/api/src/index";
import {
  ensureInternalOrganisation,
  ensureStaffPersonForUser,
} from "../../../apps/api/src/utils/seed-internal-organisation";
import { mockAuthenticatedSession } from "../helpers/auth";
import { csrfRequest } from "../helpers/csrf";
import { resetTestDatabase } from "../helpers/database";
import { nextClientIp } from "../helpers/organization-http";
import { enableSecurityConfirmation } from "../helpers/step-up";
import {
  type MockOidcIssuer,
  startMockOidcIssuer,
} from "./helpers/mock-oidc-issuer";

const providerFixture = vi.hoisted(() => ({
  idToken: "",
  jwks: { keys: [] as unknown[] } as unknown,
  exchangeArguments: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../../apps/api/src/identity/oidc-provider", async (original) => {
  const actual =
    await original<
      typeof import("../../../apps/api/src/identity/oidc-provider")
    >();
  return {
    ...actual,
    loadEntraDiscovery: vi.fn(async (tenantId: string) => ({
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      authorizationEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
      tokenEndpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      jwksUri: `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
    })),
    exchangeEntraCode: vi.fn(async (input: Record<string, unknown>) => {
      providerFixture.exchangeArguments.push(input);
      return { idToken: providerFixture.idToken };
    }),
    loadEntraJwks: vi.fn(async () => providerFixture.jwks),
  };
});

const ADMIN_ID = "sso-step-up-admin";
const CONNECTION_ID = "sso-step-up-connection";
const SUBJECT = "linked-sso-subject";
const TENANT_ID = "12345678-1234-4234-8234-123456789012";
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const CLIENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ENCRYPTION_KEY = "b7".repeat(32);
const SESSION_COOKIE = `__Host-tdk_agent_session=token-${ADMIN_ID}`;
const SESSION_ID = `session-${ADMIN_ID}`;
const SESSION_TOKEN = `token-${ADMIN_ID}`;
const SESSION_TTL = new Date(Date.now() + 60 * 60_000);
const origin = getConfiguredAgentOrigin();
const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { base32 } = apiRequire("@better-auth/utils/base32") as {
  base32: { decode(value: string): Uint8Array };
};
const { createOTP } = apiRequire("@better-auth/utils/otp") as {
  createOTP(secret: string): { totp(): Promise<string> };
};

let issuer: MockOidcIssuer;
let app: ReturnType<typeof createApp>["app"];
let personId: string;
let seededUser: Parameters<typeof mockAuthenticatedSession>[0] | null = null;
let clientIp: string;

async function post(cookie: string, path: string, body: unknown) {
  return csrfRequest(
    app,
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify(body),
    },
    cookie,
  );
}

async function seedSsoAdmin() {
  await ensureInternalOrganisation();
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: ADMIN_ID,
      name: "SSO Step-up Administrator",
      email: "sso-step-up-admin@example.test",
      role: "admin",
    })
    .returning();
  if (!user) throw new Error("SSO step-up administrator fixture is missing");
  seededUser = user;
  await ensureStaffPersonForUser(user.id);
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, user.id))
    .limit(1);
  if (!person) throw new Error("SSO step-up staff person fixture is missing");
  personId = person.id;
  const redirectUri = `${origin}/api/auth/identity/${CONNECTION_ID}/callback`;
  await db.insert(schema.identityConnectionTable).values({
    id: CONNECTION_ID,
    providerType: "entra",
    portalScope: "agent",
    organisationId: null,
    defaultWorkspaceId: null,
    displayName: "SSO step-up test connection",
    issuer: ISSUER,
    tenantId: TENANT_ID,
    clientId: CLIENT_ID,
    clientSecret: encryptIdentityClientSecret(CONNECTION_ID, "fixture-secret"),
    redirectUri,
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
    createdBy: personId,
    updatedBy: personId,
  });
  await db.insert(schema.externalIdentityTable).values({
    id: "sso-step-up-external-identity",
    identityConnectionId: CONNECTION_ID,
    personId,
    userId: ADMIN_ID,
    issuer: ISSUER,
    subject: SUBJECT,
    userNameSnapshot: "sso-step-up-admin",
    emailSnapshot: "sso-step-up-admin@example.test",
    active: true,
    provisionedVia: "jit",
  });
  await db.insert(schema.sessionTable).values({
    id: SESSION_ID,
    token: SESSION_TOKEN,
    userId: ADMIN_ID,
    portal: "agent",
    identityConnectionId: CONNECTION_ID,
    expiresAt: SESSION_TTL,
  });
  mockAuthenticatedSession(user);
  return { user, redirectUri };
}

async function makeChallenge(version = 1) {
  const response = await post(SESSION_COOKIE, "/api/me/step-up/challenges", {
    kind: "operation",
    operation: "metrics_token_rotate",
    version,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as {
    challengeId: string;
    nonce: string;
    expiresAt: string;
  };
}

async function startSso(
  challenge: { challengeId: string; nonce: string },
  sessionCookie = SESSION_COOKIE,
) {
  const response = await post(sessionCookie, "/api/me/step-up/sso/start", {
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
  });
  return response;
}

function signProviderToken(
  nonce: string,
  claims: Record<string, unknown> = {},
) {
  const now = Math.floor(Date.now() / 1000);
  providerFixture.idToken = issuer.signIdToken(
    {
      iss: ISSUER,
      aud: CLIENT_ID,
      tid: TENANT_ID,
      oid: SUBJECT,
      nonce,
      auth_time: now,
      acct: 0,
      roles: ["TaskDesk.User"],
      email: "sso-step-up-admin@example.test",
      email_verified: true,
      name: "SSO Step-up Administrator",
      ...claims,
    },
    now,
  );
  return now;
}

async function signInThroughOidc() {
  const started = await app.request(
    `${origin}/api/auth/identity/${CONNECTION_ID}/start`,
    {
      method: "GET",
      headers: { "x-forwarded-for": clientIp },
      redirect: "manual",
    },
  );
  expect(started.status).toBe(302);
  const authorizationUrl = started.headers.get("location");
  expect(authorizationUrl).toBeTruthy();
  if (!authorizationUrl)
    throw new Error("OIDC authorization start did not redirect");
  const authorization = new URL(authorizationUrl);
  const state = authorization.searchParams.get("state");
  const nonce = authorization.searchParams.get("nonce");
  expect(state).toBeTruthy();
  expect(nonce).toBeTruthy();
  if (!state || !nonce) throw new Error("OIDC state or nonce is missing");
  signProviderToken(nonce);
  const cookieName = oidcStateCookieName(origin.startsWith("https://"));
  const stateCookie = started.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${cookieName}=`))
    ?.split(";", 1)[0];
  expect(stateCookie).toBeTruthy();
  if (!stateCookie) throw new Error("OIDC state cookie is missing");
  const finished = await app.request(
    `${origin}/api/auth/identity/${CONNECTION_ID}/callback?code=sso-test-code&state=${encodeURIComponent(state)}`,
    {
      method: "GET",
      headers: { cookie: stateCookie, "x-forwarded-for": clientIp },
      redirect: "manual",
    },
  );
  expect(finished.status).toBe(302);
  const sessionCookie = finished.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-tdk_agent_session="))
    ?.split(";", 1)[0];
  expect(sessionCookie).toBeTruthy();
  if (!sessionCookie) throw new Error("OIDC session cookie is missing");
  return sessionCookie;
}

async function mockCurrentOidcSession() {
  if (!seededUser)
    throw new Error("SSO step-up administrator fixture is missing");
  const [oidcSession] = await db
    .select({ id: schema.sessionTable.id })
    .from(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.userId, ADMIN_ID),
        eq(schema.sessionTable.portal, "agent"),
        eq(schema.sessionTable.identityConnectionId, CONNECTION_ID),
      ),
    )
    .orderBy(desc(schema.sessionTable.createdAt))
    .limit(1);
  if (!oidcSession) throw new Error("OIDC session fixture is missing");
  mockAuthenticatedSession(seededUser, { sessionId: oidcSession.id });
  return oidcSession.id;
}

async function callback(
  authorizationUrl: string,
  cookieState: string,
  stateOverride?: string,
  sessionCookie = SESSION_COOKIE,
) {
  const authorization = new URL(authorizationUrl);
  const state = stateOverride ?? authorization.searchParams.get("state") ?? "";
  const cookieName =
    new URL(origin).protocol === "https:"
      ? "__Host-tdk_oidc_step_up_state"
      : "tdk_oidc_step_up_state";
  return app.request(
    `${origin}/api/auth/identity/${CONNECTION_ID}/callback?code=sso-test-code&state=${encodeURIComponent(state)}`,
    {
      method: "GET",
      headers: {
        cookie: `${sessionCookie}; ${cookieName}=${cookieState}`,
        "x-forwarded-for": clientIp,
      },
      redirect: "manual",
    },
  );
}

async function authorizeSsoProof(input: {
  claims?: Record<string, unknown>;
  callbackState?: string;
  callbackCookieState?: string;
  binding?: Record<string, unknown>;
  sessionCookie?: string;
}) {
  const sessionCookie = input.sessionCookie ?? SESSION_COOKIE;
  const challenge = input.binding
    ? await post(sessionCookie, "/api/me/step-up/challenges", {
        kind: "operation",
        ...input.binding,
      }).then(async (response) => {
        expect(response.status).toBe(200);
        return (await response.json()) as {
          challengeId: string;
          nonce: string;
          expiresAt: string;
        };
      })
    : await makeChallenge();
  const started = await startSso(challenge, sessionCookie);
  expect(started.status, await started.clone().text()).toBe(200);
  const { authorizationUrl } = (await started.json()) as {
    authorizationUrl: string;
  };
  const authorization = new URL(authorizationUrl);
  const nonce = authorization.searchParams.get("nonce");
  const state = authorization.searchParams.get("state");
  const cookie = started.headers
    .getSetCookie()
    .find(
      (value) =>
        value.startsWith("__Host-tdk_oidc_step_up_state=") ||
        value.startsWith("tdk_oidc_step_up_state="),
    )
    ?.split(";", 1)[0]
    ?.split("=", 2)[1];
  expect(nonce).toBeTruthy();
  expect(state).toBeTruthy();
  expect(cookie).toBeTruthy();
  signProviderToken(nonce ?? "", input.claims);
  const finished = await callback(
    authorizationUrl,
    input.callbackCookieState ?? decodeURIComponent(cookie ?? ""),
    input.callbackState,
    sessionCookie,
  );
  return { challenge, authorizationUrl, finished };
}

beforeAll(async () => {
  issuer = await startMockOidcIssuer({ tenantId: TENANT_ID });
  providerFixture.jwks = await (await fetch(issuer.jwksUri)).json();
});

afterAll(async () => {
  await issuer.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  clientIp = nextClientIp();
  providerFixture.exchangeArguments = [];
  await resetTestDatabase();
  await enableSecurityConfirmation();
  await db.insert(schema.instanceSettingTable).values({
    id: "singleton",
    setupCompletedAt: new Date(),
  });
  process.env.TASKDESK_ENCRYPTION_KEY = ENCRYPTION_KEY;
  delete process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;
  await seedSsoAdmin();
  app = createApp().app;
});

describe("PA-15 Entra prompt=login step-up", () => {
  it("lets an SSO-only administrator disable identity confirmation with fresh SSO", async () => {
    const changes = [
      {
        key: "feature.security_confirmation",
        enabled: false,
        expectedVersion: 1,
      },
    ];
    const binding = { operation: "instance_features_update", changes };
    const { challenge, finished } = await authorizeSsoProof({ binding });
    expect(finished.status).toBe(200);
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      ...binding,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };
    const response = await csrfRequest(
      app,
      "/api/instance/features",
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ changes }),
      },
      SESSION_COOKIE,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it("requires CSRF before dispatching authenticator enrollment", async () => {
    const sessionCookie = await signInThroughOidc();
    await mockCurrentOidcSession();
    const response = await app.request("/api/auth/two-factor/enable", {
      method: "POST",
      headers: {
        origin: getConfiguredAgentOrigin(),
        host: new URL(getConfiguredAgentOrigin()).host,
        cookie: sessionCookie,
        "content-type": "application/json",
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify({ issuer: "TaskDesk" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      message: "csrf_token_missing",
    });
  });

  it("requires an existing proof to enroll a factor without a password even in a new session", async () => {
    const sessionCookie = await signInThroughOidc();
    await mockCurrentOidcSession();
    const response = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: sessionCookie,
          "content-type": "application/json",
          "x-forwarded-for": clientIp,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      sessionCookie,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      message: "step_up_required",
    });
  });

  it("requires an operation-bound SSO proof to enroll and verify TOTP without a password", async () => {
    const sessionCookie = await signInThroughOidc();
    const oidcSessionId = await mockCurrentOidcSession();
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
    const factors = await app.request(
      `${origin}/api/me/security/factors?operation=authenticator_enrollment`,
      { headers: { cookie: sessionCookie } },
    );
    expect(factors.status).toBe(200);
    expect(await factors.json()).toMatchObject({
      stepUpRequired: true,
      passwordRequiredForEnrollment: false,
    });
    const { challenge, finished } = await authorizeSsoProof({
      sessionCookie,
      binding: { operation: "authenticator_enrollment" },
    });
    expect(finished.status).toBe(200);
    const staleCreatedAt = new Date(Date.now() - 20 * 60_000);
    await db
      .update(schema.sessionTable)
      .set({ createdAt: staleCreatedAt })
      .where(eq(schema.sessionTable.id, oidcSessionId));
    const [staleSession] = await db
      .select({ createdAt: schema.sessionTable.createdAt })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.id, oidcSessionId))
      .limit(1);
    if (!staleSession) throw new Error("OIDC session fixture is missing");
    expect(staleSession.createdAt.getTime()).toBeLessThan(
      Date.now() - 15 * 60_000,
    );
    if (!seededUser)
      throw new Error("SSO step-up administrator fixture is missing");
    mockAuthenticatedSession(seededUser, {
      sessionId: oidcSessionId,
      createdAt: staleCreatedAt,
    });
    const wrongOperation = await post(sessionCookie, "/api/me/step-up", {
      kind: "operation",
      operation: "initial_password_set",
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(wrongOperation.status).toBe(403);
    const proof = await post(sessionCookie, "/api/me/step-up", {
      kind: "operation",
      operation: "authenticator_enrollment",
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };

    const enableRequest = () =>
      csrfRequest(
        app,
        "/api/auth/two-factor/enable",
        {
          method: "POST",
          headers: {
            origin: getConfiguredAgentOrigin(),
            cookie: sessionCookie,
            "content-type": "application/json",
            "x-forwarded-for": clientIp,
            "x-taskdesk-step-up-token": token,
          },
          body: JSON.stringify({ issuer: "TaskDesk" }),
        },
        sessionCookie,
      );
    const enabled = await enableRequest();
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const replay = await enableRequest();
    expect(replay.status).toBe(403);

    const enrollment = (await enabled.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    expect(enrollment.backupCodes.length).toBeGreaterThan(0);
    const encodedSecret = new URL(enrollment.totpURI).searchParams.get(
      "secret",
    );
    expect(encodedSecret).toBeTruthy();
    if (!encodedSecret) throw new Error("TOTP enrollment URI has no secret");

    const rawSecret = Buffer.from(base32.decode(encodedSecret)).toString(
      "utf8",
    );
    const verified = await app.request("/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: {
        origin: getConfiguredAgentOrigin(),
        cookie: sessionCookie,
        "content-type": "application/json",
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify({ code: await createOTP(rawSecret).totp() }),
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const [user] = await db
      .select({ enabled: schema.userTable.twoFactorEnabled })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, ADMIN_ID));
    expect(user?.enabled).toBe(true);
  });

  it("allows required passwordless staff to enroll TOTP through Entra while blocking unrelated step-up operations", async () => {
    const sessionCookie = await signInThroughOidc();
    await mockCurrentOidcSession();
    await db
      .update(schema.instanceSettingTable)
      .set({
        setupCompletedAt: new Date(),
        localFactorPolicy: { mode: "required_staff", requiredRoleId: null },
      })
      .where(eq(schema.instanceSettingTable.id, "singleton"));

    const protectedRoute = await app.request(`${origin}/api/workspaces`, {
      headers: { cookie: sessionCookie, "x-forwarded-for": clientIp },
    });
    expect(protectedRoute.status).toBe(403);
    expect(await protectedRoute.text()).toBe("mfa_enrollment_required");

    const blocked = await post(sessionCookie, "/api/me/step-up/challenges", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
    });
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toBe("step_up_unavailable");

    const { challenge, finished } = await authorizeSsoProof({
      sessionCookie,
      binding: { operation: "authenticator_enrollment" },
    });
    expect(finished.status).toBe(200);

    const status = await post(sessionCookie, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(status.status, await status.clone().text()).toBe(200);
    expect(await status.json()).toEqual({ status: "verified" });

    const proof = await post(sessionCookie, "/api/me/step-up", {
      kind: "operation",
      operation: "authenticator_enrollment",
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };

    const enabled = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: sessionCookie,
          "content-type": "application/json",
          "x-forwarded-for": clientIp,
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      sessionCookie,
    );
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const enrollment = (await enabled.json()) as { totpURI: string };
    const encodedSecret = new URL(enrollment.totpURI).searchParams.get(
      "secret",
    );
    if (!encodedSecret) throw new Error("TOTP enrollment URI has no secret");
    const verified = await app.request("/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: {
        origin: getConfiguredAgentOrigin(),
        cookie: sessionCookie,
        "content-type": "application/json",
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify({
        code: await createOTP(
          Buffer.from(base32.decode(encodedSecret)).toString("utf8"),
        ).totp(),
      }),
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const [user] = await db
      .select({ enabled: schema.userTable.twoFactorEnabled })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, ADMIN_ID));
    expect(user?.enabled).toBe(true);
  });

  it("refuses passwordless enrollment when no eligible proof method remains", async () => {
    const sessionCookie = await signInThroughOidc();
    await mockCurrentOidcSession();
    await db
      .update(schema.identityConnectionTable)
      .set({ enabled: false })
      .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
    const factors = await app.request(
      `${origin}/api/me/security/factors?operation=authenticator_enrollment`,
      { headers: { cookie: sessionCookie } },
    );
    expect(factors.status).toBe(200);
    expect(await factors.json()).toMatchObject({
      stepUpRequired: true,
      availableMethods: [],
    });
    const enabled = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: sessionCookie,
          "content-type": "application/json",
          "x-forwarded-for": clientIp,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      sessionCookie,
    );
    expect(enabled.status).toBe(403);
    const [user] = await db
      .select({ enabled: schema.userTable.twoFactorEnabled })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, ADMIN_ID));
    expect(user?.enabled).toBe(false);
  });

  it("continues requiring a password before enrollment when a credential account exists", async () => {
    const sessionCookie = await signInThroughOidc();
    await mockCurrentOidcSession();
    await db.insert(schema.accountTable).values({
      id: "sso-step-up-admin-credential",
      accountId: ADMIN_ID,
      providerId: "credential",
      userId: ADMIN_ID,
      password: "fixture-password-hash",
    });
    const factors = await app.request(`${origin}/api/me/security/factors`, {
      headers: { cookie: sessionCookie },
    });
    expect(factors.status).toBe(200);
    expect(await factors.json()).toMatchObject({
      passwordRequiredForEnrollment: true,
    });

    const enabled = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: sessionCookie,
          "content-type": "application/json",
          "x-forwarded-for": clientIp,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      sessionCookie,
    );
    expect(enabled.status).toBe(400);
    expect(await enabled.json()).toMatchObject({
      message: expect.any(String),
    });
    const [user] = await db
      .select({ enabled: schema.userTable.twoFactorEnabled })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, ADMIN_ID));
    expect(user?.enabled).toBe(false);
  });

  it("preserves OIDC provenance when an authenticated session rotates for a password change", async () => {
    await db
      .update(schema.instanceSettingTable)
      .set({ setupCompletedAt: new Date() })
      .where(eq(schema.instanceSettingTable.id, "singleton"));
    const sessionCookie = await signInThroughOidc();
    const bcrypt = apiRequire("bcryptjs") as {
      hash(value: string, rounds: number): Promise<string>;
    };
    await db.insert(schema.accountTable).values({
      id: "sso-password-credential",
      accountId: ADMIN_ID,
      providerId: "credential",
      userId: ADMIN_ID,
      password: await bcrypt.hash("sso-local-password", 4),
    });
    const before = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ADMIN_ID));
    expect(
      before.some((session) => session.identityConnectionId === CONNECTION_ID),
    ).toBe(true);
    const response = await app.request(`${origin}/api/auth/change-password`, {
      method: "POST",
      headers: {
        origin,
        cookie: sessionCookie,
        "content-type": "application/json",
        "x-forwarded-for": clientIp,
      },
      body: JSON.stringify({
        currentPassword: "sso-local-password",
        newPassword: "sso-local-password-new",
        revokeOtherSessions: true,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const sessions = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, ADMIN_ID));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.identityConnectionId).toBe(CONNECTION_ID);
    expect(before.some((session) => session.id === sessions[0]?.id)).toBe(
      false,
    );
  });

  it("uses the actual signed-token validator and spends one exact operation proof without creating a session", async () => {
    const [beforeSessions] = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable);
    const challenge = await makeChallenge();
    const started = await startSso(challenge);
    expect(started.status, await started.clone().text()).toBe(200);
    const { authorizationUrl } = (await started.json()) as {
      authorizationUrl: string;
    };
    const authorization = new URL(authorizationUrl);
    expect(authorization.searchParams.get("prompt")).toBe("select_account");
    expect(authorization.searchParams.get("response_type")).toBe("code");
    expect(authorization.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(authorization.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/u,
    );
    const state = authorization.searchParams.get("state") ?? "";
    const nonce = authorization.searchParams.get("nonce") ?? "";
    expect(state).toContain(challenge.challengeId);
    signProviderToken(nonce);
    const startedCookie = started.headers
      .getSetCookie()
      .find(
        (value) =>
          value.startsWith("__Host-tdk_oidc_step_up_state=") ||
          value.startsWith("tdk_oidc_step_up_state="),
      )
      ?.split(";", 1)[0]
      ?.split("=", 2)[1];
    expect(startedCookie).toBeTruthy();

    const before = await post(SESSION_COOKIE, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(await before.json()).toEqual({ status: "pending" });
    const finished = await callback(
      authorizationUrl,
      decodeURIComponent(startedCookie ?? ""),
    );
    expect(providerFixture.exchangeArguments).toHaveLength(1);
    expect(providerFixture.exchangeArguments[0]).toMatchObject({
      codeVerifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      redirectUri: `${origin}/api/auth/identity/${CONNECTION_ID}/callback`,
    });
    expect(finished.status).toBe(200);
    expect(finished.headers.get("content-type")).toContain("text/html");
    expect(await finished.text()).toContain("Verification complete");
    expect(finished.headers.get("set-cookie")).not.toContain(
      "__Host-tdk_agent_session=",
    );

    const afterCallback = await post(
      SESSION_COOKIE,
      "/api/me/step-up/sso/status",
      { challengeId: challenge.challengeId },
    );
    expect(await afterCallback.json()).toEqual({ status: "verified" });
    const replay = await callback(
      authorizationUrl,
      decodeURIComponent(startedCookie ?? ""),
    );
    expect(replay.status).toBe(200);
    expect(providerFixture.exchangeArguments).toHaveLength(1);
    const issued = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(issued.status, await issued.clone().text()).toBe(200);
    const token = (await issued.json()) as { token: string };
    const [confirmation] = await db
      .select()
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(confirmation?.authMethod).toBe("sso_prompt_login");
    expect(confirmation?.authenticatedAt).toBeInstanceOf(Date);

    const spent = await post(
      SESSION_COOKIE,
      "/api/instance/observability/metrics-token/rotate",
      { version: 1 },
    );
    // The protected route reads its proof from the header, so resend the request with the token.
    const consumed = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": token.token,
        },
        body: JSON.stringify({ version: 1 }),
      },
      SESSION_COOKIE,
    );
    expect(spent.status).toBe(403);
    expect(consumed.status, await consumed.clone().text()).toBe(200);
    const [stored] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(stored?.state).toBe("consumed");
    const evidence = await db.query.verificationTable.findFirst({
      where: eq(
        schema.verificationTable.identifier,
        `step-up-oidc-verified:${challenge.challengeId}`,
      ),
    });
    expect(evidence).toBeUndefined();
    const sessions = await db
      .select({ id: schema.sessionTable.id })
      .from(schema.sessionTable);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe(beforeSessions?.id);
    const identities = await db
      .select({ id: schema.externalIdentityTable.id })
      .from(schema.externalIdentityTable);
    expect(identities).toHaveLength(1);
  });

  it.each([
    [
      "Entra v2.0 omitted auth_time with -5 min backdated iat",
      () => ({
        auth_time: undefined,
        iat: Math.floor(Date.now() / 1000) - 5 * 60,
      }),
    ],
    [
      "reused Entra session stale auth_time with -5 min backdated iat",
      () => ({
        auth_time: Math.floor(Date.now() / 1000) - 30 * 60,
        iat: Math.floor(Date.now() / 1000) - 5 * 60,
      }),
    ],
  ])("accepts and consumes proof for %s", async (_label, buildClaims) => {
    const { challenge } = await authorizeSsoProof({ claims: buildClaims() });
    const status = await post(SESSION_COOKIE, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(await status.json()).toEqual({ status: "verified" });
    const issued = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(issued.status, await issued.clone().text()).toBe(200);
    const token = (await issued.json()) as { token: string };
    const consumed = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": token.token,
        },
        body: JSON.stringify({ version: 1 }),
      },
      SESSION_COOKIE,
    );
    expect(consumed.status, await consumed.clone().text()).toBe(200);
    const [stored] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(stored?.state).toBe("consumed");
  });

  it.each([
    ["invalid timestampSource", "other"],
    ["auth_time source with -5 min backdated timestamp", "auth_time"],
  ] as const)(
    "rejects tampered %s in stored verification evidence",
    async (_label, tamperedSource) => {
      const { challenge } = await authorizeSsoProof({
        claims: {
          auth_time: undefined,
          iat: Math.floor(Date.now() / 1000) - 5 * 60,
        },
      });
      const identifier = `step-up-oidc-verified:${challenge.challengeId}`;
      const existing = await db.query.verificationTable.findFirst({
        where: eq(schema.verificationTable.identifier, identifier),
      });
      expect(existing).toBeDefined();
      const parsed = JSON.parse(existing?.value ?? "{}") as Record<
        string,
        unknown
      >;
      parsed.timestampSource = tamperedSource;
      await db
        .update(schema.verificationTable)
        .set({ value: JSON.stringify(parsed) })
        .where(eq(schema.verificationTable.identifier, identifier));

      const issued = await post(SESSION_COOKIE, "/api/me/step-up", {
        kind: "operation",
        operation: "metrics_token_rotate",
        version: 1,
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        method: "sso_prompt_login",
      });
      expect(issued.status).toBe(403);
    },
  );

  it.each([
    ["invalid timestampSource", "other"],
    ["auth_time source with -5 min backdated timestamp", "auth_time"],
  ] as const)(
    "rejects tampered %s at consumption without consuming the issued proof",
    async (_label, tamperedSource) => {
      const { challenge } = await authorizeSsoProof({
        claims: {
          auth_time: undefined,
          iat: Math.floor(Date.now() / 1000) - 5 * 60,
        },
      });
      const issued = await post(SESSION_COOKIE, "/api/me/step-up", {
        kind: "operation",
        operation: "metrics_token_rotate",
        version: 1,
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        method: "sso_prompt_login",
      });
      expect(issued.status, await issued.clone().text()).toBe(200);
      const token = (await issued.json()) as { token: string };

      const identifier = `step-up-oidc-verified:${challenge.challengeId}`;
      const existing = await db.query.verificationTable.findFirst({
        where: eq(schema.verificationTable.identifier, identifier),
      });
      expect(existing).toBeDefined();
      const parsed = JSON.parse(existing?.value ?? "{}") as Record<
        string,
        unknown
      >;
      parsed.timestampSource = tamperedSource;
      await db
        .update(schema.verificationTable)
        .set({ value: JSON.stringify(parsed) })
        .where(eq(schema.verificationTable.identifier, identifier));

      const consumed = await csrfRequest(
        app,
        "/api/instance/observability/metrics-token/rotate",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: SESSION_COOKIE,
            "x-taskdesk-step-up-token": token.token,
          },
          body: JSON.stringify({ version: 1 }),
        },
        SESSION_COOKIE,
      );
      expect(consumed.status).toBe(403);
      const [stored] = await db
        .select({ state: schema.stepUpConfirmationTable.state })
        .from(schema.stepUpConfirmationTable)
        .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
      expect(stored?.state).toBe("issued");
    },
  );

  it("treats omitted legacy timestampSource as strict auth_time at issuance and consumption", async () => {
    const fresh = await authorizeSsoProof({});
    const freshIdentifier = `step-up-oidc-verified:${fresh.challenge.challengeId}`;
    const freshRow = await db.query.verificationTable.findFirst({
      where: eq(schema.verificationTable.identifier, freshIdentifier),
    });
    expect(freshRow).toBeDefined();
    const freshEvidence = JSON.parse(freshRow?.value ?? "{}") as Record<
      string,
      unknown
    >;
    delete freshEvidence.timestampSource;
    await db
      .update(schema.verificationTable)
      .set({ value: JSON.stringify(freshEvidence) })
      .where(eq(schema.verificationTable.identifier, freshIdentifier));

    const freshIssued = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: fresh.challenge.challengeId,
      nonce: fresh.challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(freshIssued.status, await freshIssued.clone().text()).toBe(200);
    const freshToken = (await freshIssued.json()) as { token: string };
    const freshConsumed = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": freshToken.token,
        },
        body: JSON.stringify({ version: 1 }),
      },
      SESSION_COOKIE,
    );
    expect(freshConsumed.status, await freshConsumed.clone().text()).toBe(200);
    const [freshStored] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(
        eq(schema.stepUpConfirmationTable.id, fresh.challenge.challengeId),
      );
    expect(freshStored?.state).toBe("consumed");

    const backdated = await authorizeSsoProof({
      binding: {
        operation: "metrics_token_rotate",
        version: 2,
      },
      claims: {
        auth_time: undefined,
        iat: Math.floor(Date.now() / 1000) - 5 * 60,
      },
    });
    const backdatedIdentifier = `step-up-oidc-verified:${backdated.challenge.challengeId}`;
    const backdatedRow = await db.query.verificationTable.findFirst({
      where: eq(schema.verificationTable.identifier, backdatedIdentifier),
    });
    expect(backdatedRow).toBeDefined();
    const backdatedEvidence = JSON.parse(backdatedRow?.value ?? "{}") as Record<
      string,
      unknown
    >;
    delete backdatedEvidence.timestampSource;
    await db
      .update(schema.verificationTable)
      .set({ value: JSON.stringify(backdatedEvidence) })
      .where(eq(schema.verificationTable.identifier, backdatedIdentifier));

    const backdatedIssued = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 2,
      challengeId: backdated.challenge.challengeId,
      nonce: backdated.challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(backdatedIssued.status).toBe(403);
  });

  it.each([
    [
      "missing auth_time and iat",
      () => ({ auth_time: undefined, iat: undefined }),
    ],
    [
      "stale auth_time and stale iat",
      () => ({
        auth_time: Math.floor(Date.now() / 1000) - 6 * 60,
        iat: Math.floor(Date.now() / 1000) - 7 * 60,
      }),
    ],
    [
      "stale iat without auth_time",
      () => ({
        auth_time: undefined,
        iat: Math.floor(Date.now() / 1000) - 7 * 60,
      }),
    ],
    [
      "future iat without auth_time",
      () => ({
        auth_time: undefined,
        iat: Math.floor(Date.now() / 1000) + 2 * 60,
      }),
    ],
    [
      "future auth_time",
      () => ({ auth_time: Math.floor(Date.now() / 1000) + 2 * 60 }),
    ],
    ["malformed auth_time", () => ({ auth_time: "bad" })],
    ["changed subject", () => ({ oid: "another-subject" })],
    ["changed nonce", () => ({ nonce: "not-the-request-nonce" })],
    ["wrong audience", () => ({ aud: "another-client" })],
  ])("expires the challenge for %s", async (_label, buildClaims) => {
    const { challenge } = await authorizeSsoProof({ claims: buildClaims() });
    const status = await post(SESSION_COOKIE, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(await status.json()).toEqual({ status: "failed" });
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status).toBe(403);
  });

  it("expires an SSO challenge after a mismatched step-up nonce", async () => {
    const { challenge } = await authorizeSsoProof({});
    const rejected = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: Buffer.alloc(32).toString("base64url"),
      method: "sso_prompt_login",
    });
    expect(rejected.status).toBe(403);
    const status = await post(SESSION_COOKIE, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(await status.json()).toEqual({ status: "failed" });
  });

  it("does not accept callback state from a different browser cookie", async () => {
    const challenge = await makeChallenge();
    const started = await startSso(challenge);
    const { authorizationUrl } = (await started.json()) as {
      authorizationUrl: string;
    };
    const authorization = new URL(authorizationUrl);
    signProviderToken(authorization.searchParams.get("nonce") ?? "");
    const wrongBrowser = await callback(
      authorizationUrl,
      "wrong-browser-state",
    );
    expect(wrongBrowser.status).toBe(200);
    const status = await post(SESSION_COOKIE, "/api/me/step-up/sso/status", {
      challengeId: challenge.challengeId,
    });
    expect(await status.json()).toEqual({ status: "failed" });
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status).toBe(403);
    const [confirmation] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(confirmation?.state).toBe("challenge");
  });

  it.each(["claim", "static"] as const)(
    "does not offer SSO step-up when upstream MFA mode is %s without a verifier",
    async (mfaUpstreamMode) => {
      await db
        .update(schema.identityConnectionTable)
        .set({ mfaUpstreamMode })
        .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
      const factors = await app.request(`${origin}/api/me/security/factors`, {
        headers: { cookie: SESSION_COOKIE },
      });
      const factorStatus = (await factors.json()) as {
        availableMethods: string[];
      };
      expect(factorStatus.availableMethods).not.toContain("sso_prompt_login");
      const challenge = await makeChallenge();
      const started = await startSso(challenge);
      expect(started.status).toBe(403);
    },
  );

  it("revalidates a revoked connection when the proof is issued", async () => {
    const { challenge } = await authorizeSsoProof({});
    await db
      .update(schema.identityConnectionTable)
      .set({ enabled: false, configVersion: 2 })
      .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status).toBe(403);
    const [confirmation] = await db
      .select({
        state: schema.stepUpConfirmationTable.state,
        challengeExpiresAt: schema.stepUpConfirmationTable.challengeExpiresAt,
      })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(confirmation?.state).toBe("challenge");
    expect(confirmation?.challengeExpiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 1000,
    );
  });

  it("revalidates connection configuration atomically when the protected action consumes the proof", async () => {
    const { challenge } = await authorizeSsoProof({});
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status).toBe(200);
    const { token } = (await proof.json()) as { token: string };
    await db
      .update(schema.identityConnectionTable)
      .set({ mfaUpstreamMode: "static", configVersion: 2 })
      .where(eq(schema.identityConnectionTable.id, CONNECTION_ID));
    const mutation = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ version: 1 }),
      },
      SESSION_COOKIE,
    );
    expect(mutation.status).toBe(403);
    const [confirmation] = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, challenge.challengeId));
    expect(confirmation?.state).toBe("issued");
  });

  it("admits sso_prompt_login for a local/Email-OTP session with one active linked Entra identity", async () => {
    await db
      .update(schema.sessionTable)
      .set({ identityConnectionId: null })
      .where(eq(schema.sessionTable.id, SESSION_ID));

    const factors = await app.request("/api/me/security/factors", {
      headers: { cookie: SESSION_COOKIE },
    });
    expect(factors.status).toBe(200);
    const factorBody = (await factors.json()) as {
      hasLocalPassword: boolean;
      availableMethods: string[];
    };
    expect(factorBody.hasLocalPassword).toBe(false);
    expect(factorBody.availableMethods).toEqual(["sso_prompt_login"]);

    const { challenge, finished } = await authorizeSsoProof({});
    expect(finished.status).toBe(200);
    const proof = await post(SESSION_COOKIE, "/api/me/step-up", {
      kind: "operation",
      operation: "metrics_token_rotate",
      version: 1,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      method: "sso_prompt_login",
    });
    expect(proof.status).toBe(200);
    const { token } = (await proof.json()) as { token: string };
    const mutation = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: SESSION_COOKIE,
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ version: 1 }),
      },
      SESSION_COOKIE,
    );
    expect(mutation.status).toBe(200);
  });

  it("fails closed on a local session when the linked external identity is inactive or multiple active connections exist", async () => {
    await db
      .update(schema.sessionTable)
      .set({ identityConnectionId: null })
      .where(eq(schema.sessionTable.id, SESSION_ID));
    await db
      .update(schema.externalIdentityTable)
      .set({ active: false })
      .where(
        eq(schema.externalIdentityTable.id, "sso-step-up-external-identity"),
      );

    const inactiveFactors = await app.request("/api/me/security/factors", {
      headers: { cookie: SESSION_COOKIE },
    });
    expect(inactiveFactors.status).toBe(200);
    expect(
      ((await inactiveFactors.json()) as { availableMethods: string[] })
        .availableMethods,
    ).toEqual([]);

    const challenge = await makeChallenge();
    const deniedStart = await startSso(challenge);
    expect(deniedStart.status).toBe(403);

    await db
      .update(schema.externalIdentityTable)
      .set({ active: true })
      .where(
        eq(schema.externalIdentityTable.id, "sso-step-up-external-identity"),
      );
    const secondConnId = "sso-step-up-connection-2";
    const secondIssuer =
      "https://login.microsoftonline.com/22345678-1234-4234-8234-123456789012/v2.0";
    await db.insert(schema.identityConnectionTable).values({
      id: secondConnId,
      providerType: "entra",
      portalScope: "agent",
      organisationId: null,
      defaultWorkspaceId: null,
      displayName: "Second SSO connection",
      issuer: secondIssuer,
      tenantId: "22345678-1234-4234-8234-123456789012",
      clientId: "bbbbbbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: encryptIdentityClientSecret(
        secondConnId,
        "fixture-secret-2",
      ),
      redirectUri: `${origin}/api/auth/identity/${secondConnId}/callback`,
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
      createdBy: personId,
      updatedBy: personId,
    });
    await db.insert(schema.externalIdentityTable).values({
      id: "sso-step-up-external-identity-2",
      identityConnectionId: secondConnId,
      personId,
      userId: ADMIN_ID,
      issuer: secondIssuer,
      subject: "linked-sso-subject-2",
      userNameSnapshot: "sso-step-up-admin",
      emailSnapshot: "sso-step-up-admin@example.test",
      active: true,
      provisionedVia: "jit",
    });

    const multiFactors = await app.request("/api/me/security/factors", {
      headers: { cookie: SESSION_COOKIE },
    });
    expect(multiFactors.status).toBe(200);
    expect(
      ((await multiFactors.json()) as { availableMethods: string[] })
        .availableMethods,
    ).toEqual([]);
  });
});
