import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_ONLY_KEY_CAPABILITIES } from "../../apps/api/src/api-key/capability-set";
import {
  auth,
  getConfiguredAgentOrigin,
  reloadAuthConfiguration,
} from "../../apps/api/src/auth";
import {
  hashResetIdentifier,
  signResetToken,
} from "../../apps/api/src/auth/password-reset";
import db, { schema } from "../../apps/api/src/database";
import { transitionPersonLifecycleInTransaction } from "../../apps/api/src/identity/person-lifecycle";
import { createApp } from "../../apps/api/src/index";
import { bindRequestToUser } from "../../apps/api/src/mcp-oauth/authorize";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import {
  AUTH_CODE_TTL_MS,
  mcpResourceUrl,
} from "../../apps/api/src/mcp-oauth/config";
import { capabilitiesHash } from "../../apps/api/src/mcp-oauth/consent-binding";
import * as grantRepository from "../../apps/api/src/mcp-oauth/grant.repository";
import { insertEnabledAuthorizationRequest } from "../../apps/api/src/mcp-oauth/request.repository";
import { revokeAllGrantsForUserIn } from "../../apps/api/src/mcp-oauth/revoke-all";
import { lockMcpOAuthSettings } from "../../apps/api/src/mcp-oauth/settings";
import { updateMcpOAuthSettingsRow } from "../../apps/api/src/mcp-oauth/settings.repository";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createAuthorizationRequest,
  createStaffUser,
  enableRemoteMcp,
  issueCodeFor,
  pkcePair,
  postForm,
  REDIRECT_URI,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";
import { nextClientIp } from "./helpers/organization-http";
import {
  backendPid,
  openPostgresClient,
  type SettledPromiseResult,
  settlePromise,
  waitForBackendBlockedBy,
  waitForBackendLockWait,
} from "./helpers/postgres-lock-wait";
import { enableSecurityConfirmation } from "./helpers/step-up";

// MFA reset refuses to run without a configured notification service.
vi.mock(
  "../../apps/api/src/notification-provider/runtime",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../apps/api/src/notification-provider/runtime")
      >();
    return { ...actual, isRuntimeSmtpConfigured: vi.fn(async () => true) };
  },
);

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const bcrypt = apiRequire("bcryptjs") as {
  hash(value: string, rounds: number): Promise<string>;
};
const PASSWORD = "mcp-oauth-revocation-password";

type App = ReturnType<typeof createApp>["app"];

beforeEach(async () => {
  await resetTestDatabase();
  await enableSecurityConfirmation();
  await enableRemoteMcp();
  await reloadAuthConfiguration();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function connect(staff?: Awaited<ReturnType<typeof createStaffUser>>) {
  const { client, secret } = await registerClient();
  const owner = staff ?? (await createStaffUser());
  const { app } = createApp();
  const flow = await runOAuthFlow(app, {
    client,
    secret,
    userId: owner.user.id,
    personId: owner.person.id,
  });
  return { app, client, secret, owner, flow };
}

async function grantState(grantId: string) {
  const [grant] = await db
    .select()
    .from(schema.oauthGrantTable)
    .where(eq(schema.oauthGrantTable.id, grantId));
  if (!grant) throw new Error("grant missing");
  const [key] = await db
    .select({ enabled: schema.apikeyTable.enabled })
    .from(schema.apikeyTable)
    .where(eq(schema.apikeyTable.id, grant.apiKeyId));
  const tokens = await db
    .select()
    .from(schema.oauthAccessTokenTable)
    .where(eq(schema.oauthAccessTokenTable.grantId, grantId));
  return { grant, keyEnabled: key?.enabled, accessTokens: tokens.length };
}

function refresh(app: App, clientId: string, token: string) {
  return postForm(app, "/api/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: clientId,
  });
}

async function deactivate(personId: string, active: boolean) {
  return db.transaction((tx) =>
    transitionPersonLifecycleInTransaction(
      tx,
      personId,
      active,
      "keep_memberships",
      { kind: "administrative" },
    ),
  );
}

function adminRequest(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const { app } = createApp();
  const r = withConfiguredAgentAuthority(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return app.request(r.input, r.init);
}

/** An instance administrator with a password and an agent session, as the step-up flow needs. */
async function asInstanceAdmin() {
  const admin = await createStaffUser("admin");
  await db.insert(schema.accountTable).values({
    id: `${admin.user.id}-account`,
    accountId: admin.user.id,
    providerId: "credential",
    userId: admin.user.id,
    password: await bcrypt.hash(PASSWORD, 4),
  });
  const now = new Date();
  await db.insert(schema.sessionTable).values({
    id: `session-${admin.user.id}`,
    token: `token-${admin.user.id}`,
    userId: admin.user.id,
    portal: "agent",
    expiresAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    updatedAt: now,
  });
  mockAuthenticatedSession(admin.user);
  return admin;
}

async function pendingCounts() {
  const requests = await db
    .select()
    .from(schema.oauthAuthorizationRequestTable);
  const codes = await db.select().from(schema.oauthAuthCodeTable);
  return { requests: requests.length, codes: codes.length };
}

async function boundApprovalFixture() {
  const { client } = await registerClient();
  const owner = await createStaffUser();
  const request = await createAuthorizationRequest({
    clientId: client.id,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkcePair().challenge,
    resource: mcpResourceUrl(),
    state: null,
  });
  await bindRequestToUser(request.id, owner.user.id);
  return { client, owner, requestId: request.id };
}

function writeStepUpSpender(personId: string, capabilities: string[]) {
  const spend: NonNullable<
    Parameters<typeof issueAuthCode>[0]["spendStepUp"]
  > = async (tx, request) => {
    const now = new Date();
    return grantRepository.insertUsedStepUp(tx, {
      personId,
      clientId: request.clientId,
      capabilitiesHash: capabilitiesHash(capabilities),
      now,
      expiresAt: new Date(now.getTime() + 600_000),
    });
  };
  return vi.fn(spend);
}

function deleteOAuthClient(app: App, clientId: string) {
  const r = withConfiguredAgentAuthority(
    `/api/instance/mcp/oauth-clients/${clientId}`,
    { method: "DELETE" },
  );
  return app.request(r.input, r.init);
}

async function holdUserRowForUpdate(userId: string) {
  const client = await openPostgresClient();
  await client.query("BEGIN");
  await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [
    userId,
  ]);
  return client;
}

async function waitUntilAfter(timestampMs: number) {
  const waitMs = Math.max(0, timestampMs - Date.now()) + 50;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  expect(Date.now()).toBeGreaterThan(timestampMs);
}

async function databaseDeadlockCount() {
  const result = await db.execute<{ deadlocks: string }>(sql`
    SELECT deadlocks
    FROM pg_stat_database
    WHERE datname = current_database()
  `);
  return Number(result.rows[0]?.deadlocks ?? 0);
}

/** A connected user who also has an unredeemed code and an open consent request. */
async function connectWithPending() {
  const connected = await connect();
  await issueCodeFor({
    client: connected.client,
    userId: connected.owner.user.id,
    personId: connected.owner.person.id,
    challenge: pkcePair().challenge,
  });
  const request = await createAuthorizationRequest({
    clientId: connected.client.id,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkcePair().challenge,
    resource: mcpResourceUrl(),
    state: null,
  });
  await bindRequestToUser(request.id, connected.owner.user.id);
  expect((await pendingCounts()).codes).toBeGreaterThan(0);
  expect((await pendingCounts()).requests).toBeGreaterThan(0);
  return connected;
}

async function revokedAudit(detail: string) {
  const rows = await db
    .select()
    .from(schema.auditLogTable)
    .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
  return rows.filter(
    (row) => (row.after as { detail?: string } | null)?.detail === detail,
  );
}

describe("mcp oauth revocation: administrator routes", () => {
  it("admin sign-out-everywhere revokes grants and drops pending codes", async () => {
    const { owner, flow } = await connectWithPending();
    await asInstanceAdmin();
    const response = await adminRequest(
      `/api/instance/users/${owner.user.id}/sign-out`,
      {},
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await grantState(flow.grantId)).grant.revokedReason).toBe(
      "security",
    );
    expect(await pendingCounts()).toEqual({ requests: 0, codes: 0 });
    expect(await revokedAudit("sign_out_everywhere")).toHaveLength(1);
  });

  it("admin suspension audits the grant revoke and drops pending codes", async () => {
    const { owner, flow } = await connectWithPending();
    await asInstanceAdmin();
    const response = await adminRequest(
      `/api/instance/users/${owner.user.id}/suspend`,
      { reason: "security investigation" },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    // The key delete cascades the grant row away; the revoke must still be audited first.
    expect(
      await db
        .select()
        .from(schema.oauthGrantTable)
        .where(eq(schema.oauthGrantTable.id, flow.grantId)),
    ).toHaveLength(0);
    expect(await pendingCounts()).toEqual({ requests: 0, codes: 0 });
    expect(await revokedAudit("deactivation")).toHaveLength(1);
  });

  it("revoke-all drops pending codes and open requests with the grants", async () => {
    const { flow } = await connectWithPending();
    await asInstanceAdmin();
    const response = await adminRequest("/api/instance/mcp/revoke-all", {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await grantState(flow.grantId)).grant.revokedAt).not.toBeNull();
    expect(await pendingCounts()).toEqual({ requests: 0, codes: 0 });
  });

  it("an empty settings patch is refused, not a 500", async () => {
    await asInstanceAdmin();
    const { app } = createApp();
    const r = withConfiguredAgentAuthority("/api/instance/mcp/oauth-settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect((await app.request(r.input, r.init)).status).toBe(422);
  });

  it("the kill switch drops pending codes and open requests", async () => {
    const { flow } = await connectWithPending();
    await asInstanceAdmin();
    const { app } = createApp();
    const r = withConfiguredAgentAuthority("/api/instance/mcp/oauth-settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    const response = await app.request(r.input, r.init);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await grantState(flow.grantId)).grant.revokedAt).not.toBeNull();
    expect(await pendingCounts()).toEqual({ requests: 0, codes: 0 });
  });

  it("an authorization insert serialized behind the kill switch returns null and authorize stays 404", async () => {
    const { client } = await registerClient();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const disabling = db.transaction(async (tx) => {
      await lockMcpOAuthSettings(tx, "update");
      locked();
      await gate;
      await updateMcpOAuthSettingsRow(tx, { enabled: false });
    });
    await lockHeld;

    const inserting = insertEnabledAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: pkcePair().challenge,
      resource: mcpResourceUrl(),
      state: "race-state",
    });
    const insertionSettled = inserting.then(
      () => "done",
      () => "done",
    );
    let early: string | undefined;
    try {
      early = await Promise.race([
        insertionSettled,
        new Promise<string>((resolve) =>
          setTimeout(() => resolve("waiting"), 300),
        ),
      ]);
    } finally {
      release();
    }
    await disabling;
    expect(early).toBe("waiting");
    await expect(inserting).resolves.toBeNull();
    expect(
      await db.select().from(schema.oauthAuthorizationRequestTable),
    ).toHaveLength(0);

    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.id,
      redirect_uri: REDIRECT_URI,
      code_challenge: pkcePair().challenge,
      code_challenge_method: "S256",
      resource: mcpResourceUrl(),
    });
    const { app } = createApp();
    const response = await app.request(`/api/oauth/authorize?${params}`, {
      redirect: "manual",
    });
    expect(response.status).toBe(404);
  });
});

describe("mcp oauth revocation: deactivation", () => {
  it("deactivation kills access and refresh in the same transaction", async () => {
    const { app, client, owner, flow } = await connect();
    expect((await grantState(flow.grantId)).accessTokens).toBeGreaterThan(0);
    await deactivate(owner.person.id, false);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).not.toBeNull();
    expect(state.grant.revokedReason).toBe("deactivation");
    expect(state.keyEnabled).toBe(false);
    expect(state.accessTokens).toBe(0);
    expect((await refresh(app, client.id, flow.refresh_token)).status).toBe(
      400,
    );
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toMatchObject({
      reason: "deactivation",
      detail: "deactivation",
    });
  });

  it("reactivation does not revive the grant or its refresh token; a new consent is required", async () => {
    const { app, client, owner, flow } = await connect();
    await deactivate(owner.person.id, false);
    await deactivate(owner.person.id, true);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).not.toBeNull();
    expect(state.keyEnabled).toBe(false);
    expect((await refresh(app, client.id, flow.refresh_token)).status).toBe(
      400,
    );
  });

  it("a failed revoke inside the deactivation transaction rolls the whole deactivation back", async () => {
    const { owner, flow } = await connect();
    await db.insert(schema.sessionTable).values({
      id: "revocation-session",
      token: "revocation-session-token",
      userId: owner.user.id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    vi.spyOn(grantRepository, "markGrantRevoked").mockRejectedValueOnce(
      new Error("revoke failed"),
    );
    await expect(deactivate(owner.person.id, false)).rejects.toThrow(
      "revoke failed",
    );
    const [person] = await db
      .select({ active: schema.personTable.active })
      .from(schema.personTable)
      .where(eq(schema.personTable.id, owner.person.id));
    expect(person?.active).toBe(true);
    const state = await grantState(flow.grantId);
    expect(state.grant.revokedAt).toBeNull();
    expect(state.keyEnabled).toBe(true);
    const sessions = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, owner.user.id));
    expect(sessions).toHaveLength(1);
  });

  it("only the deactivated person's grants are revoked", async () => {
    const first = await connect();
    const second = await connect();
    await deactivate(first.owner.person.id, false);
    expect(
      (await grantState(first.flow.grantId)).grant.revokedAt,
    ).not.toBeNull();
    expect((await grantState(second.flow.grantId)).grant.revokedAt).toBeNull();
  });
});

function exchangeCode(
  app: App,
  clientId: string,
  secret: string | undefined,
  code: string,
  verifier: string,
) {
  return postForm(app, "/api/oauth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    client_secret: secret,
  });
}

describe("mcp oauth revocation: pending authorizations and owner races", () => {
  it("suspension winning the owner lock denies approval before consuming the request or step-up", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    await asInstanceAdmin();
    const consumeAuthorizationRequest = vi.spyOn(
      grantRepository,
      "consumeAuthorizationRequest",
    );
    const capabilities = ["work_item:create"];
    const spendStepUp = writeStepUpSpender(owner.person.id, capabilities);
    const userClient = await openPostgresClient();
    const personClient = await openPostgresClient();
    const observer = await openPostgresClient();
    const userPid = await backendPid(userClient);
    const personPid = await backendPid(personClient);
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    let suspensionPromise: Promise<SettledPromiseResult<Response>> | undefined;
    try {
      await userClient.query("BEGIN");
      await userClient.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [
        owner.user.id,
      ]);
      await personClient.query("BEGIN");
      await personClient.query(
        "SELECT id FROM person WHERE id = $1 FOR UPDATE",
        [owner.person.id],
      );
      suspensionPromise = settlePromise(
        adminRequest(`/api/instance/users/${owner.user.id}/suspend`, {
          reason: "security investigation",
        }),
      );
      const suspensionPid = await waitForBackendBlockedBy(observer, userPid);
      await userClient.query("COMMIT");
      await waitForBackendLockWait(observer, suspensionPid, personPid);

      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities,
          stepUpId: null,
          spendStepUp,
        }),
      );
      await waitForBackendBlockedBy(observer, suspensionPid);

      await personClient.query("COMMIT");
      const suspensionResult = await suspensionPromise;
      const approvalResult = await approvalPromise;
      if (suspensionResult.status === "rejected") {
        expect(String(suspensionResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw suspensionResult.reason;
      }
      expect(suspensionResult.value.status).toBe(200);
      expect(await suspensionResult.value.text()).not.toContain("40P01");
      if (approvalResult.status !== "rejected")
        throw new Error("approval unexpectedly succeeded after suspension");
      expect(String(approvalResult.reason)).not.toMatch(
        /40P01|deadlock detected/i,
      );
      expect(approvalResult.reason).toMatchObject({
        error: "access_denied",
        message: "only active staff may connect",
      });
      expect(consumeAuthorizationRequest).not.toHaveBeenCalled();
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
      expect(await db.select().from(schema.oauthStepUpTable)).toHaveLength(0);
      expect(spendStepUp).toHaveBeenCalledTimes(0);
    } finally {
      await userClient.query("ROLLBACK").catch(() => {});
      await personClient.query("ROLLBACK").catch(() => {});
      if (suspensionPromise) await suspensionPromise.catch(() => {});
      if (approvalPromise) await approvalPromise.catch(() => {});
      await userClient.end();
      await personClient.end();
      await observer.end();
    }
  }, 15_000);

  it("approval holding the owner lock serializes suspension behind it without deadlock", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    await asInstanceAdmin();
    const capabilities = ["work_item:create"];
    const spendStepUp = writeStepUpSpender(owner.person.id, capabilities);
    const observer = await openPostgresClient();
    const original = grantRepository.insertAuthCode;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let resolveApprovalPid!: (pid: number) => void;
    const approvalPidPromise = new Promise<number>((resolve) => {
      resolveApprovalPid = resolve;
    });
    vi.spyOn(grantRepository, "insertAuthCode").mockImplementation(
      async (...args) => {
        await original(...args);
        const pidResult = await args[0].execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        );
        const approvalPid = pidResult.rows[0]?.pid;
        if (approvalPid === undefined)
          throw new Error("Could not read approval backend PID");
        resolveApprovalPid(approvalPid);
        inserted();
        await gate;
      },
    );
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    let suspensionPromise: Promise<SettledPromiseResult<Response>> | undefined;
    try {
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities,
          stepUpId: null,
          spendStepUp,
        }),
      );
      await insertedSignal;
      const approvalPid = await approvalPidPromise;
      suspensionPromise = settlePromise(
        adminRequest(`/api/instance/users/${owner.user.id}/suspend`, {
          reason: "security investigation",
        }),
      );
      await waitForBackendBlockedBy(observer, approvalPid);

      release();
      const approvalResult = await approvalPromise;
      const suspensionResult = await suspensionPromise;
      if (approvalResult.status === "rejected") {
        expect(String(approvalResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw approvalResult.reason;
      }
      if (suspensionResult.status === "rejected") {
        expect(String(suspensionResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw suspensionResult.reason;
      }
      expect(approvalResult.value.code).toMatch(/^tdc_/u);
      expect(suspensionResult.value.status).toBe(200);
      expect(await suspensionResult.value.text()).not.toContain("40P01");
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
      expect(await db.select().from(schema.oauthStepUpTable)).toHaveLength(1);
      expect(spendStepUp).toHaveBeenCalledTimes(1);
    } finally {
      release();
      if (approvalPromise) await approvalPromise.catch(() => {});
      if (suspensionPromise) await suspensionPromise.catch(() => {});
      await observer.end();
    }
  }, 15_000);

  it("retries authorization-code issuance when PostgreSQL aborts the first commit with a deadlock", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    const capabilities = ["work_item:create"];
    const spendStepUp = writeStepUpSpender(owner.person.id, capabilities);
    await db.execute(
      sql`CREATE SEQUENCE test_issue_auth_code_deadlock_attempt`,
    );
    try {
      await db.execute(sql`
        CREATE FUNCTION test_issue_auth_code_deadlock() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('test_issue_auth_code_deadlock_attempt') = 1 THEN
            RAISE EXCEPTION 'test deadlock at transaction commit' USING ERRCODE = '40P01';
          END IF;
          RETURN NEW;
        END;
        $$`);
      await db.execute(sql`
        CREATE CONSTRAINT TRIGGER test_issue_auth_code_deadlock
        AFTER INSERT ON oauth_auth_code DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION test_issue_auth_code_deadlock()`);
      const { code } = await issueAuthCode({
        requestId,
        userId: owner.user.id,
        capabilities,
        stepUpId: null,
        spendStepUp,
      });
      expect(code).toMatch(/^tdc_/u);
      const attempts = await db.execute<{ last_value: string }>(
        sql`SELECT last_value FROM test_issue_auth_code_deadlock_attempt`,
      );
      expect(Number(attempts.rows[0]?.last_value)).toBe(2);
      expect(spendStepUp).toHaveBeenCalledTimes(2);
      const [request] = await db
        .select({
          consumedAt: schema.oauthAuthorizationRequestTable.consumedAt,
        })
        .from(schema.oauthAuthorizationRequestTable)
        .where(eq(schema.oauthAuthorizationRequestTable.id, requestId))
        .limit(1);
      expect(request?.consumedAt).not.toBeNull();
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(1);
      expect(await db.select().from(schema.oauthStepUpTable)).toHaveLength(1);
    } finally {
      await db.execute(
        sql`DROP TRIGGER IF EXISTS test_issue_auth_code_deadlock ON oauth_auth_code`,
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS test_issue_auth_code_deadlock()`,
      );
      await db.execute(
        sql`DROP SEQUENCE IF EXISTS test_issue_auth_code_deadlock_attempt`,
      );
    }
  });

  it("a code minted before a person-level revoke cannot be exchanged after it", async () => {
    const { app, client, secret, owner } = await connect();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: owner.user.id,
      personId: owner.person.id,
      challenge,
    });
    await db.transaction((tx) =>
      revokeAllGrantsForUserIn(tx, owner.user.id, "sign_out_everywhere"),
    );
    expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
    expect(
      (await exchangeCode(app, client.id, secret, code, verifier)).status,
    ).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(1);
  });

  it("a code being issued while the owner's grants are revoked is removed, not left to exchange", async () => {
    const { app, client, secret, owner } = await connect();
    const { verifier, challenge } = pkcePair();
    const { id } = await createAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      resource: mcpResourceUrl(),
      state: null,
    });
    await bindRequestToUser(id, owner.user.id);
    // Hold the issuer after its code INSERT, uncommitted, while it still owns the request row.
    const original = grantRepository.insertAuthCode;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    vi.spyOn(grantRepository, "insertAuthCode").mockImplementation(
      async (...args) => {
        await original(...args);
        inserted();
        await gate;
      },
    );
    const issuing = issueAuthCode({
      requestId: id,
      userId: owner.user.id,
      capabilities: [...READ_ONLY_KEY_CAPABILITIES],
      stepUpId: null,
    });
    await insertedSignal;
    const revoking = db.transaction((tx) =>
      revokeAllGrantsForUserIn(tx, owner.user.id, "sign_out_everywhere"),
    );
    let revokeDone = false;
    void revoking.then(() => {
      revokeDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(revokeDone).toBe(false);
    release();
    const { code } = await issuing;
    await revoking;
    expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
    expect(
      (await exchangeCode(app, client.id, secret, code, verifier)).status,
    ).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(1);
  });

  it("a code minted before a deactivation cannot be exchanged after reactivation", async () => {
    const { app, client, secret, owner } = await connect();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: owner.user.id,
      personId: owner.person.id,
      challenge,
    });
    await deactivate(owner.person.id, false);
    await deactivate(owner.person.id, true);
    expect(
      (await exchangeCode(app, client.id, secret, code, verifier)).status,
    ).toBe(400);
  });

  it("an exchange waits for a concurrent deactivation of its owner and is then refused", async () => {
    const { app, client, secret, owner } = await connect();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: owner.user.id,
      personId: owner.person.id,
      challenge,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // The deactivation has updated the person row but has not committed yet.
    const held = db.transaction(async (tx) => {
      await tx
        .update(schema.personTable)
        .set({ active: false })
        .where(eq(schema.personTable.id, owner.person.id));
      locked();
      await gate;
    });
    await ready;
    const exchange = exchangeCode(app, client.id, secret, code, verifier);
    const early = await Promise.race([
      Promise.resolve(exchange).then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 400)),
    ]);
    expect(early).toBe("waiting");
    release();
    await held;
    expect((await exchange).status).toBe(400);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(1);
  });

  it("an exchange waits for a concurrent password change of its owner and is then refused", async () => {
    const { app, client, secret, owner } = await connect();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: owner.user.id,
      personId: owner.person.id,
      challenge,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Password, MFA and session changes lock the user row and then revoke the user's grants.
    const held = db.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from "user" where id = ${owner.user.id} for update`,
      );
      locked();
      await gate;
      await revokeAllGrantsForUserIn(tx, owner.user.id, "password_change");
    });
    await ready;
    const exchange = exchangeCode(app, client.id, secret, code, verifier);
    const early = await Promise.race([
      Promise.resolve(exchange).then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 400)),
    ]);
    expect(early).toBe("waiting");
    release();
    await held;
    // The revoke deleted the code first, so the exchange finds nothing to redeem.
    expect((await exchange).status).toBe(400);
    const grants = await db.select().from(schema.oauthGrantTable);
    expect(grants.every((g) => g.revokedAt !== null)).toBe(true);
  });
});

describe("mcp oauth revocation: client deletion races", () => {
  it("client deletion winning the client lock fails approval without deadlock or spending step-up", async () => {
    const { client, owner, requestId } = await boundApprovalFixture();
    await asInstanceAdmin();
    const capabilities = ["work_item:create"];
    const spendStepUp = writeStepUpSpender(owner.person.id, capabilities);
    const observer = await openPostgresClient();
    const deadlocksBefore = await databaseDeadlockCount();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const deletionLockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let resolveDeletionPid!: (pid: number) => void;
    const deletionPidPromise = new Promise<number>((resolve) => {
      resolveDeletionPid = resolve;
    });
    const realList = grantRepository.listActiveGrantIdsForClient;
    vi.spyOn(grantRepository, "listActiveGrantIdsForClient").mockImplementation(
      async (...args) => {
        const ids = await realList(...args);
        const pidResult = await args[0].execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        );
        const deletionPid = pidResult.rows[0]?.pid;
        if (deletionPid === undefined)
          throw new Error("Could not read deletion backend PID");
        resolveDeletionPid(deletionPid);
        locked();
        await gate;
        return ids;
      },
    );
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    let deletionPromise: Promise<SettledPromiseResult<Response>> | undefined;
    try {
      const { app } = createApp();
      deletionPromise = settlePromise(deleteOAuthClient(app, client.id));
      await deletionLockHeld;
      const deletionPid = await deletionPidPromise;
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities,
          stepUpId: null,
          spendStepUp,
        }),
      );
      await waitForBackendBlockedBy(observer, deletionPid);

      release();
      const [deletionResult, approvalResult] = await Promise.all([
        deletionPromise,
        approvalPromise,
      ]);
      if (deletionResult.status === "rejected") {
        expect(String(deletionResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw deletionResult.reason;
      }
      expect(deletionResult.value.status).toBe(204);
      if (approvalResult.status !== "rejected")
        throw new Error(
          "approval unexpectedly succeeded after client deletion",
        );
      expect(String(approvalResult.reason)).not.toMatch(
        /40P01|deadlock detected/i,
      );
      expect(approvalResult.reason).toMatchObject({
        error: "invalid_request",
      });
      expect(spendStepUp).toHaveBeenCalledTimes(0);
      expect(await db.select().from(schema.oauthClientTable)).toHaveLength(0);
      expect(
        await db.select().from(schema.oauthAuthorizationRequestTable),
      ).toHaveLength(0);
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
      expect(await db.select().from(schema.oauthStepUpTable)).toHaveLength(0);
      expect(await databaseDeadlockCount()).toBe(deadlocksBefore);
    } finally {
      release();
      if (deletionPromise) await deletionPromise.catch(() => {});
      if (approvalPromise) await approvalPromise.catch(() => {});
      await observer.end();
    }
  }, 15_000);

  it("approval holding the client lock serializes deletion behind it without deadlock", async () => {
    const { client, owner, requestId } = await boundApprovalFixture();
    await asInstanceAdmin();
    const capabilities = ["work_item:create"];
    const spendStepUp = writeStepUpSpender(owner.person.id, capabilities);
    const observer = await openPostgresClient();
    const deadlocksBefore = await databaseDeadlockCount();
    const original = grantRepository.insertAuthCode;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let resolveApprovalPid!: (pid: number) => void;
    const approvalPidPromise = new Promise<number>((resolve) => {
      resolveApprovalPid = resolve;
    });
    vi.spyOn(grantRepository, "insertAuthCode").mockImplementation(
      async (...args) => {
        await original(...args);
        const pidResult = await args[0].execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        );
        const approvalPid = pidResult.rows[0]?.pid;
        if (approvalPid === undefined)
          throw new Error("Could not read approval backend PID");
        resolveApprovalPid(approvalPid);
        inserted();
        await gate;
      },
    );
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    let deletionPromise: Promise<SettledPromiseResult<Response>> | undefined;
    try {
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities,
          stepUpId: null,
          spendStepUp,
        }),
      );
      await insertedSignal;
      const approvalPid = await approvalPidPromise;
      const { app } = createApp();
      deletionPromise = settlePromise(deleteOAuthClient(app, client.id));
      await waitForBackendBlockedBy(observer, approvalPid);

      release();
      const [approvalResult, deletionResult] = await Promise.all([
        approvalPromise,
        deletionPromise,
      ]);
      if (approvalResult.status === "rejected") {
        expect(String(approvalResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw approvalResult.reason;
      }
      if (deletionResult.status === "rejected") {
        expect(String(deletionResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw deletionResult.reason;
      }
      expect(approvalResult.value.code).toMatch(/^tdc_/u);
      expect(deletionResult.value.status).toBe(204);
      expect(spendStepUp).toHaveBeenCalledTimes(1);
      expect(await db.select().from(schema.oauthClientTable)).toHaveLength(0);
      expect(
        await db.select().from(schema.oauthAuthorizationRequestTable),
      ).toHaveLength(0);
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
      expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
      expect(await databaseDeadlockCount()).toBe(deadlocksBefore);
    } finally {
      release();
      if (approvalPromise) await approvalPromise.catch(() => {});
      if (deletionPromise) await deletionPromise.catch(() => {});
      await observer.end();
    }
  }, 15_000);
});

describe("mcp oauth issuance clock", () => {
  it("an approval delayed past request expiry evaluates freshness after the owner-lock wait", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    const expiresAt = new Date(Date.now() + 200);
    await db
      .update(schema.oauthAuthorizationRequestTable)
      .set({ expiresAt })
      .where(eq(schema.oauthAuthorizationRequestTable.id, requestId));
    const userClient = await holdUserRowForUpdate(owner.user.id);
    const observer = await openPostgresClient();
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    try {
      const userPid = await backendPid(userClient);
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities: [...READ_ONLY_KEY_CAPABILITIES],
          stepUpId: null,
        }),
      );
      await waitForBackendBlockedBy(observer, userPid);
      await waitUntilAfter(expiresAt.getTime());

      await userClient.query("COMMIT");
      const approvalResult = await approvalPromise;
      if (approvalResult.status !== "rejected")
        throw new Error("approval unexpectedly used a pre-lock timestamp");
      expect(String(approvalResult.reason)).not.toMatch(
        /40P01|deadlock detected/i,
      );
      expect(approvalResult.reason).toMatchObject({
        error: "invalid_request",
      });
      const [request] = await db
        .select({
          consumedAt: schema.oauthAuthorizationRequestTable.consumedAt,
        })
        .from(schema.oauthAuthorizationRequestTable)
        .where(eq(schema.oauthAuthorizationRequestTable.id, requestId))
        .limit(1);
      expect(request?.consumedAt).toBeNull();
      expect(await db.select().from(schema.oauthAuthCodeTable)).toHaveLength(0);
    } finally {
      await userClient.query("ROLLBACK").catch(() => {});
      if (approvalPromise) await approvalPromise.catch(() => {});
      await userClient.end();
      await observer.end();
    }
  }, 15_000);

  it("a still-valid approval delayed by the owner lock receives its full code lifetime", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    const userClient = await holdUserRowForUpdate(owner.user.id);
    const observer = await openPostgresClient();
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    try {
      const userPid = await backendPid(userClient);
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities: [...READ_ONLY_KEY_CAPABILITIES],
          stepUpId: null,
        }),
      );
      await waitForBackendBlockedBy(observer, userPid);
      await new Promise((resolve) => setTimeout(resolve, 200));

      await userClient.query("COMMIT");
      const postLockTime = new Date();
      const approvalResult = await approvalPromise;
      if (approvalResult.status === "rejected") {
        expect(String(approvalResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw approvalResult.reason;
      }
      expect(approvalResult.value.code).toMatch(/^tdc_/u);
      const [code] = await db.select().from(schema.oauthAuthCodeTable).limit(1);
      expect(code).toBeDefined();
      expect(code?.expiresAt.getTime()).toBeGreaterThanOrEqual(
        postLockTime.getTime() + AUTH_CODE_TTL_MS - 100,
      );
    } finally {
      await userClient.query("ROLLBACK").catch(() => {});
      if (approvalPromise) await approvalPromise.catch(() => {});
      await userClient.end();
      await observer.end();
    }
  }, 15_000);

  it("the explicit clock override stays deterministic across the owner-lock wait", async () => {
    const { owner, requestId } = await boundApprovalFixture();
    const fixedNow = new Date();
    const requestExpiresAt = new Date(fixedNow.getTime() + 200);
    await db
      .update(schema.oauthAuthorizationRequestTable)
      .set({ expiresAt: requestExpiresAt })
      .where(eq(schema.oauthAuthorizationRequestTable.id, requestId));
    const userClient = await holdUserRowForUpdate(owner.user.id);
    const observer = await openPostgresClient();
    let approvalPromise:
      | Promise<SettledPromiseResult<Awaited<ReturnType<typeof issueAuthCode>>>>
      | undefined;
    try {
      const userPid = await backendPid(userClient);
      approvalPromise = settlePromise(
        issueAuthCode({
          requestId,
          userId: owner.user.id,
          capabilities: [...READ_ONLY_KEY_CAPABILITIES],
          stepUpId: null,
          now: fixedNow,
        }),
      );
      await waitForBackendBlockedBy(observer, userPid);
      await waitUntilAfter(requestExpiresAt.getTime());

      await userClient.query("COMMIT");
      const approvalResult = await approvalPromise;
      if (approvalResult.status === "rejected") {
        expect(String(approvalResult.reason)).not.toMatch(
          /40P01|deadlock detected/i,
        );
        throw approvalResult.reason;
      }
      expect(approvalResult.value.code).toMatch(/^tdc_/u);
      const [code] = await db.select().from(schema.oauthAuthCodeTable).limit(1);
      expect(code?.expiresAt.getTime()).toBe(
        fixedNow.getTime() + AUTH_CODE_TTL_MS,
      );
      const [request] = await db
        .select({
          consumedAt: schema.oauthAuthorizationRequestTable.consumedAt,
        })
        .from(schema.oauthAuthorizationRequestTable)
        .where(eq(schema.oauthAuthorizationRequestTable.id, requestId))
        .limit(1);
      expect(request?.consumedAt?.getTime()).toBe(fixedNow.getTime());
    } finally {
      await userClient.query("ROLLBACK").catch(() => {});
      if (approvalPromise) await approvalPromise.catch(() => {});
      await userClient.end();
      await observer.end();
    }
  }, 15_000);
});

describe("mcp oauth revocation: credential events", () => {
  it("MFA reset through the route revokes grants and pending codes before the key rows go", async () => {
    const { owner, flow, client } = await connect();
    const pending = await issueCodeFor({
      client,
      userId: owner.user.id,
      personId: owner.person.id,
      challenge: pkcePair().challenge,
    });
    expect(pending).toBeTruthy();
    await db
      .update(schema.userTable)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.userTable.id, owner.user.id));
    await db.insert(schema.twoFactorTable).values({
      id: "mcp-reset-factor",
      userId: owner.user.id,
      secret: "encrypted-secret-fixture",
      backupCodes: "encrypted-backups-fixture",
      verified: true,
    });
    const admin = await asInstanceAdmin();
    const verificationNote = "Verified the account recovery request.";
    const binding = { operation: "mfa_reset", userId: owner.user.id };
    const challenge = await adminRequest("/api/me/step-up/challenges", {
      kind: "operation",
      ...binding,
      verificationNote,
    });
    expect(challenge.status).toBe(200);
    const { challengeId, nonce } = (await challenge.json()) as {
      challengeId: string;
      nonce: string;
    };
    const proof = await adminRequest("/api/me/step-up", {
      kind: "operation",
      ...binding,
      verificationNote,
      challengeId,
      nonce,
      method: "password",
      password: PASSWORD,
    });
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };
    const response = await adminRequest(
      `/api/instance/users/${owner.user.id}/reset-mfa`,
      { verificationNote },
      { "x-taskdesk-step-up-token": token },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(admin.user.id).not.toBe(owner.user.id);
    // The key rows are deleted, which cascades the grant away; the audit proves it was revoked first.
    expect(
      await db
        .select()
        .from(schema.oauthGrantTable)
        .where(eq(schema.oauthGrantTable.id, flow.grantId)),
    ).toHaveLength(0);
    expect(await pendingCounts()).toEqual({ requests: 0, codes: 0 });
    const [audit] = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
    expect(audit?.after).toMatchObject({ detail: "mfa_reset" });
  });

  describe("through Better Auth", () => {
    async function passwordStaff() {
      const staff = await createStaffUser();
      await db.insert(schema.accountTable).values({
        id: `${staff.user.id}-account`,
        accountId: staff.user.id,
        providerId: "credential",
        userId: staff.user.id,
        password: await bcrypt.hash(PASSWORD, 4),
      });
      await ensureStaffPersonForUser(staff.user.id);
      return staff;
    }

    function authRequest(
      app: App,
      path: string,
      body: unknown,
      cookie?: string,
    ) {
      const origin = getConfiguredAgentOrigin();
      return app.request(`${origin}/api/auth${path}`, {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          origin,
          "content-type": "application/json",
          "x-forwarded-for": nextClientIp(),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
    }

    async function signIn(app: App, email: string) {
      const response = await authRequest(app, "/sign-in/email", {
        email,
        password: PASSWORD,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Host-tdk_agent_session="))
        ?.split(";", 1)[0] as string;
    }

    it("password change revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(
        app,
        "/change-password",
        {
          currentPassword: PASSWORD,
          newPassword: "replacement-password-42",
          revokeOtherSessions: false,
        },
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const state = await grantState(flow.grantId);
      expect(state.grant.revokedReason).toBe("security");
      expect(state.keyEnabled).toBe(false);
    });

    it("sign out everywhere revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(app, "/revoke-sessions", {}, cookie);
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedReason).toBe(
        "security",
      );
    });

    it("revoking the other sessions revokes all grants", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      await signIn(app, staff.user.email);
      const response = await authRequest(
        app,
        "/revoke-other-sessions",
        {},
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedAt).not.toBeNull();
    });

    it("revoking the other sessions revokes all grants when there is no other session", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(
        app,
        "/revoke-other-sessions",
        {},
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedAt).not.toBeNull();
    });

    it("a password reset revokes all grants as a security event", async () => {
      const staff = await passwordStaff();
      const { flow } = await connect(staff);
      const token = `reset-${randomUUID()}`;
      await db.insert(schema.verificationTable).values({
        id: `verification-${randomUUID()}`,
        identifier: await hashResetIdentifier(`reset-password:${token}`),
        value: staff.user.id,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const response = await auth.api.resetPassword({
        body: {
          token: signResetToken(
            token,
            "agent",
            process.env.TASKDESK_AUTH_SECRET as string,
          ),
          newPassword: "ChangedValidPassword-42!",
        },
      });
      expect(response.status).toBe(true);
      const state = await grantState(flow.grantId);
      expect(state.grant.revokedReason).toBe("security");
      expect(state.keyEnabled).toBe(false);
      const [audit] = await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "mcp_oauth.grant_revoked"));
      expect(audit?.after).toMatchObject({ detail: "password_change" });
    });

    it("revoking one session keeps the grant", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const second = await authRequest(app, "/sign-in/email", {
        email: staff.user.email,
        password: PASSWORD,
      });
      const { token } = (await second.json()) as { token: string };
      const response = await authRequest(
        app,
        "/revoke-session",
        { token },
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await grantState(flow.grantId)).grant.revokedAt).toBeNull();
    });

    it("ordinary logout keeps the grant", async () => {
      const staff = await passwordStaff();
      const { app, flow } = await connect(staff);
      const cookie = await signIn(app, staff.user.email);
      const response = await authRequest(app, "/sign-out", {}, cookie);
      expect(response.status, await response.clone().text()).toBe(200);
      const state = await grantState(flow.grantId);
      expect(state.grant.revokedAt).toBeNull();
      expect(state.keyEnabled).toBe(true);
      const active = await db
        .select()
        .from(schema.oauthGrantTable)
        .where(
          and(
            eq(schema.oauthGrantTable.personId, staff.person.id),
            eq(schema.oauthGrantTable.id, flow.grantId),
          ),
        );
      expect(active).toHaveLength(1);
    });
  });
});
