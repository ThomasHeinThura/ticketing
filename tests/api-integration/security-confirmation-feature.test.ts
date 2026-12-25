import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getConfiguredAgentOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { isSecurityConfirmationRequired } from "../../apps/api/src/feature-flag/enforce";
import { createApp } from "../../apps/api/src/index";
import { mcpResourceUrl } from "../../apps/api/src/mcp-oauth/config";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import {
  createAuthorizationRequest,
  enableRemoteMcp,
  pkcePair,
  REDIRECT_URI,
  registerClient,
} from "./helpers/mcp-oauth";
import { signUpUser } from "./helpers/organization-http";
import {
  captureBackendPid,
  waitForLockBlockedBy,
} from "./helpers/postgres-lock-wait";
import { enableSecurityConfirmation, mintStepUpToken } from "./helpers/step-up";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const { base32 } = apiRequire("@better-auth/utils/base32") as {
  base32: { decode(value: string): Uint8Array };
};
const { createOTP } = apiRequire("@better-auth/utils/otp") as {
  createOTP(secret: string): { totp(): Promise<string> };
};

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

async function makeAdminSession(app: ReturnType<typeof createApp>["app"]) {
  const user = await signUpUser(app);
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, user.user.id));
  await db
    .update(schema.personTable)
    .set({ side: "staff", active: true })
    .where(eq(schema.personTable.userId, user.user.id));
  return user;
}

describe("security confirmation protection", () => {
  it("requires proof to disable or unlock the default and does not modify the flag", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    for (const change of [{ enabled: false }, { locked: false }]) {
      const response = await csrfRequest(
        app,
        "/api/instance/features",
        {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: admin.cookie },
          body: JSON.stringify({
            changes: [
              {
                key: "feature.security_confirmation",
                expectedVersion: 0,
                ...change,
              },
            ],
          }),
        },
        admin.cookie,
      );
      expect(response.status).toBe(403);
    }
    expect(await isSecurityConfirmationRequired({ level: "instance" })).toBe(
      true,
    );
  });
  it("requires proof to lock confirmation off, which would override workspaces that turned it on", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db.insert(schema.instanceFeatureFlagTable).values({
      featureKey: "feature.security_confirmation",
      enabled: false,
      locked: false,
    });
    const patch = (change: Record<string, unknown>) =>
      csrfRequest(
        app,
        "/api/instance/features",
        {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: admin.cookie },
          body: JSON.stringify({
            changes: [
              {
                key: "feature.security_confirmation",
                expectedVersion: 1,
                ...change,
              },
            ],
          }),
        },
        admin.cookie,
      );
    expect((await patch({ locked: true })).status).toBe(403);
    // Making it stronger never needs proof.
    expect((await patch({ enabled: true, locked: true })).status).toBe(200);
  });
  it("requires the security flag version and checks the whole batch before proof", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    const patch = (changes: unknown[], token?: string) =>
      csrfRequest(
        app,
        "/api/instance/features",
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: admin.cookie,
            ...(token ? { "x-taskdesk-step-up-token": token } : {}),
          },
          body: JSON.stringify({ changes }),
        },
        admin.cookie,
      );
    const missing = await patch([
      { key: "feature.security_confirmation", locked: false },
    ]);
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("expectedVersion");
    const missingWithStaleBatch = await patch([
      { key: "feature.security_confirmation", locked: false },
      { key: "feature.knowledge_base", enabled: true, expectedVersion: 99 },
    ]);
    expect(missingWithStaleBatch.status).toBe(400);
    const changes = [
      {
        key: "feature.security_confirmation",
        locked: false,
        expectedVersion: 0,
      },
      { key: "feature.knowledge_base", enabled: true, expectedVersion: 99 },
    ];
    const token = await mintStepUpToken(
      app,
      admin.cookie,
      "instance_features_update",
      { changes },
    );
    const stale = await patch(changes, token as string);
    expect(stale.status).toBe(409);
    expect(
      await db
        .select({ state: schema.stepUpConfirmationTable.state })
        .from(schema.stepUpConfirmationTable),
    ).toEqual([{ state: "issued" }]);
  });

  it("refuses a proof that expires while waiting for the feature lock", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    const changes = [
      {
        key: "feature.security_confirmation",
        locked: false,
        expectedVersion: 0,
      },
    ];
    const token = await mintStepUpToken(
      app,
      admin.cookie,
      "instance_features_update",
      { changes },
    );
    await db
      .update(schema.stepUpConfirmationTable)
      .set({ tokenExpiresAt: new Date(Date.now() + 10_000) })
      .where(eq(schema.stepUpConfirmationTable.state, "issued"));
    let release!: () => void;
    let locked!: (pid: number) => void;
    const acquired = new Promise<number>((resolve) => {
      locked = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('feature_flag_write'))`,
      );
      locked(await captureBackendPid(tx));
      await hold;
    });
    const blockerPid = await acquired;
    const response = csrfRequest(
      app,
      "/api/instance/features",
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
          "x-taskdesk-step-up-token": token as string,
        },
        body: JSON.stringify({ changes }),
      },
      admin.cookie,
    );
    try {
      await waitForLockBlockedBy(blockerPid);
      const valid = await db.execute<{ valid: boolean }>(sql`
        SELECT token_expires_at > clock_timestamp() AS valid
        FROM step_up_confirmation WHERE state = 'issued'
      `);
      expect(valid.rows[0]?.valid).toBe(true);
      await db.execute(sql`SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (
        SELECT token_expires_at - clock_timestamp()
        FROM step_up_confirmation WHERE state = 'issued'
      ))) + 0.1)`);
    } finally {
      release();
      await blocker;
    }
    expect((await response).status).toBe(403);
  });

  it("lets a verified email-code-only administrator unlock confirmation", async () => {
    await resetTestDatabase();
    capturedOtps.length = 0;
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    await db
      .update(schema.userTable)
      .set({ emailVerified: true })
      .where(eq(schema.userTable.id, admin.user.id));
    const changes = [
      {
        key: "feature.security_confirmation",
        locked: false,
        expectedVersion: 0,
      },
    ];
    const binding = {
      kind: "operation",
      operation: "instance_features_update",
      changes,
    };
    const post = (path: string, body: unknown) =>
      csrfRequest(
        app,
        path,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie: admin.cookie },
          body: JSON.stringify(body),
        },
        admin.cookie,
      );
    const challengeResponse = await post("/api/me/step-up/challenges", binding);
    expect(challengeResponse.status).toBe(200);
    const { challengeId, nonce } = (await challengeResponse.json()) as {
      challengeId: string;
      nonce: string;
    };
    expect(
      (await post("/api/me/step-up/email-otp/send", { challengeId, nonce }))
        .status,
    ).toBe(200);
    const proof = await post("/api/me/step-up", {
      ...binding,
      challengeId,
      nonce,
      method: "email_otp",
      code: capturedOtps[0]?.otp,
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
          cookie: admin.cookie,
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ changes }),
      },
      admin.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it("rolls back proof, audit and flag when the flag write fails", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    const changes = [
      {
        key: "feature.security_confirmation",
        locked: false,
        expectedVersion: 0,
      },
    ];
    const token = await mintStepUpToken(
      app,
      admin.cookie,
      "instance_features_update",
      { changes },
    );
    await db.execute(
      sql`CREATE FUNCTION fail_flag_write_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test write failure'; END $$`,
    );
    await db.execute(
      sql`CREATE TRIGGER fail_flag_write_test BEFORE INSERT OR UPDATE ON instance_feature_flag FOR EACH ROW EXECUTE FUNCTION fail_flag_write_test()`,
    );
    try {
      const response = await csrfRequest(
        app,
        "/api/instance/features",
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: admin.cookie,
            "x-taskdesk-step-up-token": token as string,
          },
          body: JSON.stringify({ changes }),
        },
        admin.cookie,
      );
      expect(response.status).toBe(500);
      expect(
        await db
          .select({ state: schema.stepUpConfirmationTable.state })
          .from(schema.stepUpConfirmationTable),
      ).toEqual([{ state: "issued" }]);
      expect(
        await db
          .select()
          .from(schema.auditLogTable)
          .where(eq(schema.auditLogTable.action, "auth.step_up_consumed")),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(schema.instanceFeatureFlagTable)
          .where(
            eq(
              schema.instanceFeatureFlagTable.featureKey,
              "feature.security_confirmation",
            ),
          ),
      ).toHaveLength(0);
    } finally {
      await db.execute(
        sql`DROP TRIGGER fail_flag_write_test ON instance_feature_flag`,
      );
      await db.execute(sql`DROP FUNCTION fail_flag_write_test()`);
    }
  });

  it("spends one proof bound to the change and refuses its reuse", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    const changes = [
      {
        key: "feature.security_confirmation",
        locked: false,
        expectedVersion: 0,
      },
    ];
    const token = await mintStepUpToken(
      app,
      admin.cookie,
      "instance_features_update",
      { changes },
    );
    expect(token).toBeTruthy();
    const patch = (body: unknown) =>
      csrfRequest(
        app,
        "/api/instance/features",
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: admin.cookie,
            "x-taskdesk-step-up-token": token as string,
          },
          body: JSON.stringify({ changes: body }),
        },
        admin.cookie,
      );
    const mismatch = await patch([
      {
        key: "feature.security_confirmation",
        enabled: false,
        expectedVersion: 0,
      },
    ]);
    expect(mismatch.status).toBe(403);
    expect((await patch(changes)).status).toBe(200);
    const proofs = await db
      .select({ state: schema.stepUpConfirmationTable.state })
      .from(schema.stepUpConfirmationTable);
    expect(proofs).toEqual([{ state: "consumed" }]);
    const audits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "auth.step_up_consumed"));
    expect(audits).toHaveLength(1);
    const reuse = await patch([
      {
        key: "feature.security_confirmation",
        enabled: false,
        expectedVersion: 1,
      },
    ]);
    expect(reuse.status).toBe(403);
  });
});

describe("feature.security_confirmation explicit off, workspace override, email_otp step-up, and initial password", () => {
  beforeEach(() => {
    capturedOtps.length = 0;
  });

  it("an explicitly disabled instance waives step-up on pending actions, MCP OAuth write consent, and metrics rotation while keeping typed confirmation and auth_local_methods_update enforcement", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db.insert(schema.instanceFeatureFlagTable).values({
      featureKey: "feature.security_confirmation",
      enabled: false,
      locked: false,
    });

    const wsRes = await createWorkspaceNative(app, admin.cookie, {
      name: "Default Off Workspace",
    });
    expect(wsRes.status).toBe(200);
    const ws = (await wsRes.json()) as { id: string };

    const { project: proj } = await createProjectFixture({
      workspaceId: ws.id,
      name: "Project Alpha",
      slug: "ALPHA",
    });

    // 1) Pending Action deletion: still requires typed key, waives step-up when feature is OFF
    const delRes = await csrfRequest(
      app,
      `/api/project/${proj.id}`,
      { method: "DELETE", headers: { cookie: admin.cookie } },
      admin.cookie,
    );
    expect(delRes.status).toBe(202);
    const { pendingActionId } = (await delRes.json()) as {
      pendingActionId: string;
    };

    const readRes = await app.request(
      `/api/me/pending-actions/${pendingActionId}`,
      { headers: { cookie: admin.cookie } },
    );
    expect(readRes.status).toBe(200);
    const detail = (await readRes.json()) as {
      confirmation: string;
      stepUpRequired: boolean;
    };
    expect(detail.confirmation).toBe("typed_name_step_up");
    expect(detail.stepUpRequired).toBe(false);

    // Wrong typed confirmation is still rejected
    const badApprove = await csrfRequest(
      app,
      `/api/me/pending-actions/${pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ typedName: "WRONG" }),
      },
      admin.cookie,
    );
    expect(badApprove.status).toBe(400);

    // Correct typed confirmation approves WITHOUT stepUpToken
    const okApprove = await csrfRequest(
      app,
      `/api/me/pending-actions/${pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ typedName: "ALPHA" }),
      },
      admin.cookie,
    );
    expect(okApprove.status, await okApprove.clone().text()).toBe(200);

    // 2) Remote MCP OAuth write consent waives step-up
    await enableRemoteMcp();
    const { client } = await registerClient();
    const { challenge } = pkcePair();
    const authReq = await createAuthorizationRequest({
      clientId: client.id,
      redirectUri: REDIRECT_URI,
      codeChallenge: challenge,
      resource: mcpResourceUrl(),
      state: `s1-${randomUUID()}`,
    });
    const hostHeader = new URL(mcpResourceUrl()).host;
    const consentGet = await app.request(`/api/oauth/consent/${authReq.id}`, {
      headers: { cookie: admin.cookie, host: hostHeader },
    });
    expect(consentGet.status).toBe(200);
    const consentBody = (await consentGet.json()) as {
      writeRequiresStepUp: boolean;
    };
    expect(consentBody.writeRequiresStepUp).toBe(false);

    const consentPost = await csrfRequest(
      app,
      `/api/oauth/consent/${authReq.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
          host: hostHeader,
        },
        body: JSON.stringify({
          decision: "approve",
          capabilities: ["work_item:read", "work_item:create"],
        }),
      },
      admin.cookie,
    );
    expect(consentPost.status, await consentPost.clone().text()).toBe(200);

    // 3) God Mode metrics-token/rotate waives step-up when feature is OFF and writes no auth.step_up_consumed audit row
    const rotateRes = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ version: 1 }),
      },
      admin.cookie,
    );
    expect(rotateRes.status, await rotateRes.clone().text()).toBe(200);
    const stepUpAuditRows = await db
      .select({ id: schema.auditLogTable.id })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "auth.step_up_consumed"));
    expect(stepUpAuditRows).toHaveLength(0);

    // 4) PUT /api/instance/auth/local-methods STILL enforces step-up even when feature is OFF
    const currentMethods = (await (
      await app.request("/api/instance/auth/local-methods", {
        headers: { cookie: admin.cookie },
      })
    ).json()) as {
      revision: string;
      staffSelfRegistrationEnabled: boolean;
    };
    const localMethodsRes = await csrfRequest(
      app,
      "/api/instance/auth/local-methods",
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          agent: { password: true, magicLink: false, emailOtp: true },
          customer: { password: true, magicLink: false, emailOtp: true },
          staffSelfRegistrationEnabled:
            currentMethods.staffSelfRegistrationEnabled,
          expectedRevision: currentMethods.revision,
        }),
      },
      admin.cookie,
    );
    expect(localMethodsRes.status).toBe(403);
    expect(await localMethodsRes.text()).toBe("step_up_required");
  });

  it("enforces workspace-level override, rejects project-level override with 422, and fails closed on DB read error", async () => {
    await resetTestDatabase();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db.insert(schema.instanceFeatureFlagTable).values({
      featureKey: "feature.security_confirmation",
      enabled: false,
      locked: false,
    });

    const wsA = (await (
      await createWorkspaceNative(app, admin.cookie, { name: "WS A" })
    ).json()) as { id: string };
    const wsB = (await (
      await createWorkspaceNative(app, admin.cookie, { name: "WS B" })
    ).json()) as { id: string };

    const { project: projA } = await createProjectFixture({
      workspaceId: wsA.id,
      name: "Project A",
      slug: "PROJA",
    });
    const { project: projB } = await createProjectFixture({
      workspaceId: wsB.id,
      name: "Project B",
      slug: "PROJB",
    });

    // Enable feature.security_confirmation ONLY on WS A
    const wsFlagRes = await csrfRequest(
      app,
      `/api/workspaces/${wsA.id}/features`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          changes: [{ key: "feature.security_confirmation", enabled: true }],
        }),
      },
      admin.cookie,
    );
    expect(wsFlagRes.status, await wsFlagRes.clone().text()).toBe(200);

    // Project-level override is forbidden (422 feature_no_project_override)
    const projFlagRes = await csrfRequest(
      app,
      `/api/projects/${projA.id}/features`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          changes: [{ key: "feature.security_confirmation", enabled: true }],
        }),
      },
      admin.cookie,
    );
    expect(projFlagRes.status).toBe(422);
    expect((await projFlagRes.json()) as { message: string }).toMatchObject({
      message: "feature_no_project_override",
    });

    // Deleting Project A requires step-up proof
    const delA = (await (
      await csrfRequest(
        app,
        `/api/project/${projA.id}`,
        { method: "DELETE", headers: { cookie: admin.cookie } },
        admin.cookie,
      )
    ).json()) as { pendingActionId: string };
    const readA = (await (
      await app.request(`/api/me/pending-actions/${delA.pendingActionId}`, {
        headers: { cookie: admin.cookie },
      })
    ).json()) as { confirmation: string; stepUpRequired: boolean };
    expect(readA.confirmation).toBe("typed_name_step_up");
    expect(readA.stepUpRequired).toBe(true);

    const approveANoToken = await csrfRequest(
      app,
      `/api/me/pending-actions/${delA.pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ typedName: "PROJA" }),
      },
      admin.cookie,
    );
    expect(approveANoToken.status, await approveANoToken.clone().text()).toBe(
      403,
    );

    // Deleting Project B (WS B still inherits default false) succeeds without stepUpToken
    const delB = (await (
      await csrfRequest(
        app,
        `/api/project/${projB.id}`,
        { method: "DELETE", headers: { cookie: admin.cookie } },
        admin.cookie,
      )
    ).json()) as { pendingActionId: string };
    const approveB = await csrfRequest(
      app,
      `/api/me/pending-actions/${delB.pendingActionId}/approve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ typedName: "PROJB" }),
      },
      admin.cookie,
    );
    expect(approveB.status).toBe(200);

    // Fail-closed check when DB executor throws
    const throwingExecutor = {
      select: () => {
        throw new Error("simulated DB outage");
      },
      transaction: () => {
        throw new Error("simulated DB outage");
      },
    } as unknown as Parameters<typeof isSecurityConfirmationRequired>[1];
    expect(
      await isSecurityConfirmationRequired(
        { level: "instance" },
        throwingExecutor,
      ),
    ).toBe(true);
  });

  it("supports email_otp step-up for passwordless verified users and one-time initial password setup", async () => {
    await resetTestDatabase();
    await enableSecurityConfirmation();
    const { app } = createApp();
    const admin = await makeAdminSession(app);

    // Remove credential password and verify email to simulate an Entra/Email-OTP passwordless user
    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    await db
      .update(schema.userTable)
      .set({ emailVerified: true })
      .where(eq(schema.userTable.id, admin.user.id));

    const factorRes = await app.request("/api/me/security/factors", {
      headers: { cookie: admin.cookie },
    });
    expect(factorRes.status).toBe(200);
    const factorBody = (await factorRes.json()) as {
      hasLocalPassword: boolean;
      availableMethods: string[];
    };
    expect(factorBody.hasLocalPassword).toBe(false);
    expect(factorBody.availableMethods).toContain("email_otp");

    // Issue challenge and send 6-digit email OTP
    const challengeRes = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
        }),
      },
      admin.cookie,
    );
    expect(challengeRes.status, await challengeRes.clone().text()).toBe(200);
    const { challengeId, nonce } = (await challengeRes.json()) as {
      challengeId: string;
      nonce: string;
    };

    const sendRes = await csrfRequest(
      app,
      "/api/me/step-up/email-otp/send",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ challengeId, nonce }),
      },
      admin.cookie,
    );
    expect(sendRes.status, await sendRes.clone().text()).toBe(200);
    expect(capturedOtps.length).toBe(1);
    const otp = capturedOtps[0]?.otp ?? "";
    expect(otp).toMatch(/^\d{6}$/);

    // Wrong OTP is rejected (and closes/invalidates that challenge attempt)
    const badProof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
          challengeId,
          nonce,
          method: "email_otp",
          code: otp === "000000" ? "111111" : "000000",
        }),
      },
      admin.cookie,
    );
    expect(badProof.status).toBe(403);

    // Issue a fresh challenge and send a fresh 6-digit email OTP
    const challengeRes2 = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
        }),
      },
      admin.cookie,
    );
    expect(challengeRes2.status).toBe(200);
    const { challengeId: challengeId2, nonce: nonce2 } =
      (await challengeRes2.json()) as {
        challengeId: string;
        nonce: string;
      };
    const sendRes2 = await csrfRequest(
      app,
      "/api/me/step-up/email-otp/send",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ challengeId: challengeId2, nonce: nonce2 }),
      },
      admin.cookie,
    );
    expect(sendRes2.status).toBe(200);
    const otp2 = capturedOtps[1]?.otp ?? "";
    expect(otp2).toMatch(/^\d{6}$/);

    // Correct OTP mints a single-use token
    const goodProof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
          challengeId: challengeId2,
          nonce: nonce2,
          method: "email_otp",
          code: otp2,
        }),
      },
      admin.cookie,
    );
    expect(goodProof.status, await goodProof.clone().text()).toBe(200);
    const { token: stepUpToken } = (await goodProof.json()) as {
      token: string;
    };

    // Token authorizes elevated action
    const rotateRes = await csrfRequest(
      app,
      "/api/instance/observability/metrics-token/rotate",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
          "x-taskdesk-step-up-token": stepUpToken,
        },
        body: JSON.stringify({ version: 1 }),
      },
      admin.cookie,
    );
    expect(rotateRes.status, await rotateRes.clone().text()).toBe(200);

    // Replay with same OTP is rejected
    const replayProof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
          challengeId: challengeId2,
          nonce: nonce2,
          method: "email_otp",
          code: otp2,
        }),
      },
      admin.cookie,
    );
    expect(replayProof.status).toBe(403);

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

    const initialPasswordFactors = await app.request(
      "/api/me/security/factors?operation=initial_password_set",
      { headers: { cookie: admin.cookie } },
    );
    expect(initialPasswordFactors.status).toBe(200);
    expect(await initialPasswordFactors.json()).toMatchObject({
      stepUpRequired: true,
      availableMethods: expect.arrayContaining(["email_otp"]),
    });

    // A fresh session alone must not authorize a new credential.
    const unprovedPassword = await csrfRequest(
      app,
      "/api/me/security/password",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({ newPassword: "unproved-initial-password-123" }),
      },
      admin.cookie,
    );
    expect(unprovedPassword.status).toBe(403);

    const passwordChallengeRes = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "initial_password_set",
        }),
      },
      admin.cookie,
    );
    expect(
      passwordChallengeRes.status,
      await passwordChallengeRes.clone().text(),
    ).toBe(200);
    const { challengeId: passwordChallengeId, nonce: passwordChallengeNonce } =
      (await passwordChallengeRes.json()) as {
        challengeId: string;
        nonce: string;
      };
    const passwordOtpSend = await csrfRequest(
      app,
      "/api/me/step-up/email-otp/send",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          challengeId: passwordChallengeId,
          nonce: passwordChallengeNonce,
        }),
      },
      admin.cookie,
    );
    expect(passwordOtpSend.status, await passwordOtpSend.clone().text()).toBe(
      200,
    );
    const passwordOtp = capturedOtps[2]?.otp ?? "";
    expect(passwordOtp).toMatch(/^\d{6}$/);
    const passwordProofRes = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "initial_password_set",
          challengeId: passwordChallengeId,
          nonce: passwordChallengeNonce,
          method: "email_otp",
          code: passwordOtp,
        }),
      },
      admin.cookie,
    );
    expect(passwordProofRes.status, await passwordProofRes.clone().text()).toBe(
      200,
    );
    const { token: passwordStepUpToken } = (await passwordProofRes.json()) as {
      token: string;
    };

    // Initial password setup consumes the proof once, then rejects a second call.
    const setPw1 = await csrfRequest(
      app,
      "/api/me/security/password",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
          "x-taskdesk-step-up-token": passwordStepUpToken,
        },
        body: JSON.stringify({ newPassword: "correct-initial-password-123" }),
      },
      admin.cookie,
    );
    expect(setPw1.status, await setPw1.clone().text()).toBe(200);

    const factorAfter = (await (
      await app.request("/api/me/security/factors", {
        headers: { cookie: admin.cookie },
      })
    ).json()) as { hasLocalPassword: boolean };
    expect(factorAfter.hasLocalPassword).toBe(true);

    const setPw2 = await csrfRequest(
      app,
      "/api/me/security/password",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ newPassword: "another-initial-password-456" }),
      },
      admin.cookie,
    );
    expect(setPw2.status).toBe(409);

    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    const passwordReplay = await csrfRequest(
      app,
      "/api/me/security/password",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
          "x-taskdesk-step-up-token": passwordStepUpToken,
        },
        body: JSON.stringify({ newPassword: "replayed-initial-password-234" }),
      },
      admin.cookie,
    );
    expect(passwordReplay.status).toBe(403);
    expect(
      await db
        .select({ id: schema.accountTable.id })
        .from(schema.accountTable)
        .where(eq(schema.accountTable.userId, admin.user.id)),
    ).toHaveLength(0);

    // Stale (>15m old) session remains rejected for initial password setup.
    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    await db
      .update(schema.sessionTable)
      .set({ createdAt: new Date(Date.now() - 20 * 60_000) })
      .where(eq(schema.sessionTable.userId, admin.user.id));
    const setPwStale = await csrfRequest(
      app,
      "/api/me/security/password",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ newPassword: "stale-session-password-789" }),
      },
      admin.cookie,
    );
    expect(setPwStale.status).toBe(403);
    expect(await setPwStale.json()).toMatchObject({
      message: "fresh_session_required",
    });
  });

  it("allows a passwordless account to enroll TOTP with email OTP proof while confirmation is off", async () => {
    await resetTestDatabase();
    await enableSecurityConfirmation();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    await db
      .update(schema.userTable)
      .set({ emailVerified: true })
      .where(eq(schema.userTable.id, admin.user.id));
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
      "/api/me/security/factors?operation=authenticator_enrollment",
      { headers: { cookie: admin.cookie } },
    );
    expect(factors.status).toBe(200);
    expect(await factors.json()).toMatchObject({
      stepUpRequired: true,
      passwordRequiredForEnrollment: false,
      availableMethods: expect.arrayContaining(["email_otp"]),
    });
    const challengeResponse = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "authenticator_enrollment",
        }),
      },
      admin.cookie,
    );
    expect(
      challengeResponse.status,
      await challengeResponse.clone().text(),
    ).toBe(200);
    const { challengeId, nonce } = (await challengeResponse.json()) as {
      challengeId: string;
      nonce: string;
    };
    const send = await csrfRequest(
      app,
      "/api/me/step-up/email-otp/send",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({ challengeId, nonce }),
      },
      admin.cookie,
    );
    expect(send.status, await send.clone().text()).toBe(200);
    const enrollmentOtp = capturedOtps[0]?.otp ?? "";
    expect(enrollmentOtp).toMatch(/^\d{6}$/);
    const proof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: admin.cookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "authenticator_enrollment",
          challengeId,
          nonce,
          method: "email_otp",
          code: enrollmentOtp,
        }),
      },
      admin.cookie,
    );
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };
    const enable = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: admin.cookie,
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      admin.cookie,
    );
    expect(enable.status, await enable.clone().text()).toBe(200);
    expect((await enable.json()).backupCodes).toBeDefined();
  });

  it("allows required passwordless staff to enroll TOTP with email OTP while blocking unrelated operations and auditing refused proofs", async () => {
    await resetTestDatabase();
    capturedOtps.length = 0;
    await enableSecurityConfirmation();
    const { app } = createApp();
    const admin = await makeAdminSession(app);
    await db
      .delete(schema.accountTable)
      .where(eq(schema.accountTable.userId, admin.user.id));
    await db
      .update(schema.userTable)
      .set({ emailVerified: true })
      .where(eq(schema.userTable.id, admin.user.id));
    await db
      .update(schema.instanceSettingTable)
      .set({
        setupCompletedAt: new Date(),
        localFactorPolicy: { mode: "required_staff", requiredRoleId: null },
      })
      .where(eq(schema.instanceSettingTable.id, "singleton"));

    const protectedRoute = await app.request("/api/workspaces", {
      headers: { cookie: admin.cookie },
    });
    expect(protectedRoute.status).toBe(403);
    expect(await protectedRoute.text()).toBe("mfa_enrollment_required");

    const blockedChallenge = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
        }),
      },
      admin.cookie,
    );
    expect(blockedChallenge.status).toBe(403);
    expect(await blockedChallenge.text()).toBe("step_up_unavailable");

    const blockedStatus = await csrfRequest(
      app,
      "/api/me/step-up/sso/status",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({ challengeId: randomUUID() }),
      },
      admin.cookie,
    );
    expect(blockedStatus.status).toBe(403);
    expect(await blockedStatus.text()).toBe("step_up_unavailable");

    const challengeResponse = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({
          kind: "operation",
          operation: "authenticator_enrollment",
        }),
      },
      admin.cookie,
    );
    expect(
      challengeResponse.status,
      await challengeResponse.clone().text(),
    ).toBe(200);
    const { challengeId, nonce } = (await challengeResponse.json()) as {
      challengeId: string;
      nonce: string;
    };
    const send = await csrfRequest(
      app,
      "/api/me/step-up/email-otp/send",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({ challengeId, nonce }),
      },
      admin.cookie,
    );
    expect(send.status, await send.clone().text()).toBe(200);
    const otp = capturedOtps[0]?.otp ?? "";
    expect(otp).toMatch(/^\d{6}$/);

    const proof = await csrfRequest(
      app,
      "/api/me/step-up",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: admin.cookie },
        body: JSON.stringify({
          kind: "operation",
          operation: "authenticator_enrollment",
          challengeId,
          nonce,
          method: "email_otp",
          code: otp,
        }),
      },
      admin.cookie,
    );
    expect(proof.status, await proof.clone().text()).toBe(200);
    const { token } = (await proof.json()) as { token: string };

    const refusedEnable = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: admin.cookie,
          "content-type": "application/json",
          "x-taskdesk-step-up-token": "invalid-proof-token",
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      admin.cookie,
    );
    expect(refusedEnable.status).toBe(403);
    expect(await refusedEnable.text()).toContain("step_up_unavailable");
    const [deniedAudit] = await db
      .select({ action: schema.auditLogTable.action })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.actorId, admin.user.id),
          eq(schema.auditLogTable.action, "auth.step_up_denied"),
        ),
      );
    expect(deniedAudit?.action).toBe("auth.step_up_denied");

    const enable = await csrfRequest(
      app,
      "/api/auth/two-factor/enable",
      {
        method: "POST",
        headers: {
          origin: getConfiguredAgentOrigin(),
          cookie: admin.cookie,
          "content-type": "application/json",
          "x-taskdesk-step-up-token": token,
        },
        body: JSON.stringify({ issuer: "TaskDesk" }),
      },
      admin.cookie,
    );
    expect(enable.status, await enable.clone().text()).toBe(200);
    const enrollment = (await enable.json()) as { totpURI: string };
    const encodedSecret = new URL(enrollment.totpURI).searchParams.get(
      "secret",
    );
    if (!encodedSecret) throw new Error("TOTP enrollment URI has no secret");
    const verified = await app.request("/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: {
        origin: getConfiguredAgentOrigin(),
        cookie: admin.cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        code: await createOTP(
          Buffer.from(base32.decode(encodedSecret)).toString("utf8"),
        ).totp(),
      }),
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const verifiedCookie =
      verified.headers
        .getSetCookie()
        .find((value) => value.startsWith("__Host-tdk_agent_session="))
        ?.split(";", 1)[0] ?? admin.cookie;

    // Unfinished first-admin setup stays blocked even on step-up routes.
    await db
      .update(schema.userTable)
      .set({ twoFactorEnabled: false })
      .where(eq(schema.userTable.id, admin.user.id));
    await db
      .update(schema.instanceSettingTable)
      .set({ setupCompletedAt: null })
      .where(eq(schema.instanceSettingTable.id, "singleton"));
    const setupBlocked = await csrfRequest(
      app,
      "/api/me/step-up/challenges",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: verifiedCookie,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "authenticator_enrollment",
        }),
      },
      verifiedCookie,
    );
    expect(setupBlocked.status).toBe(403);
    expect(await setupBlocked.text()).toBe("mfa_enrollment_required");
  });
});
