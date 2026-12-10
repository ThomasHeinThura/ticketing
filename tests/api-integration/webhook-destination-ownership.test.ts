/**
 * P4 round-1 review fixes for webhook ownership (`P4R1-H1`, `P4R1-L1`; `WH-6`, `WH-8`, `WH-14`,
 * `WH-15`):
 *
 *  - A destination change is the owner's. A project-limited operator holding `webhook:manage`
 *    cannot repoint an instance administrator's receives-everything webhook (or any webhook they
 *    do not own); the administrator may repoint a receives-everything webhook only.
 *  - A delivery created before the destination or owner changed is never replayed to the new
 *    one: redelivery answers 409 and a stored retry is cancelled.
 *  - A re-own is elevated (step-up) and is for a webhook paused because its owner left, unless
 *    the caller is an instance administrator.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auth } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import {
  webhookDeliveryTable,
  webhookTable,
} from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { encryptSecret } from "../../apps/api/src/notification-preferences/secrets";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { processNextWebhookDelivery } from "../../apps/api/src/webhook/delivery";
import type { WebhookSendResult } from "../../apps/api/src/webhook/safe-http";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";
import { addMember } from "./helpers/reach-world";
import { enableSecurityConfirmation } from "./helpers/step-up";
import { assignLimitedWebhookRole } from "./helpers/webhook-operator";

vi.mock("../../apps/api/src/webhook/safe-http", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../apps/api/src/webhook/safe-http")
  >()),
  assertWebhookDestination: async () => undefined,
}));

process.env.TASKDESK_ENCRYPTION_KEY ??= "e1".repeat(32);

const PASSWORD = "p4-webhook-ownership-password";
const SECRET = "whsec_integration_secret_0000000";
const OLD_URL = "https://hooks.example.com/old";
const NEW_URL = "https://hooks.example.com/new";
const json = { "content-type": "application/json" };
let ipCounter = 40;
const nextIp = () => `198.51.100.${(++ipCounter % 250) + 1}`;

type App = ReturnType<typeof createApp>["app"];

beforeEach(async () => {
  await resetTestDatabase();
  await enableSecurityConfirmation();
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", setupCompletedAt: new Date() });
});

async function withPassword(userId: string) {
  await db.insert(schema.accountTable).values({
    id: `${userId}-account`,
    accountId: userId,
    providerId: "credential",
    userId,
    password: await (await auth.$context).password.hash(PASSWORD),
  });
}

async function signIn(app: App, email: string) {
  const login = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { ...json, "x-forwarded-for": nextIp() },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-tdk_agent_session="))
    ?.split(";", 1)[0];
  expect(cookie).toBeDefined();
  return cookie as string;
}

async function send(
  app: App,
  cookie: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = "POST",
) {
  return csrfRequest(
    app,
    path,
    {
      method,
      headers: { ...json, cookie, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    cookie,
  );
}

async function stepUp(
  app: App,
  cookie: string,
  operation: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const challenge = await send(app, cookie, "/api/me/step-up/challenges", {
    kind: "operation",
    operation,
    ...fields,
  });
  expect(challenge.status, await challenge.clone().text()).toBe(200);
  const issued = (await challenge.json()) as {
    challengeId: string;
    nonce: string;
  };
  const proof = await send(app, cookie, "/api/me/step-up", {
    kind: "operation",
    operation,
    ...fields,
    challengeId: issued.challengeId,
    nonce: issued.nonce,
    method: "password",
    password: PASSWORD,
  });
  expect(proof.status, await proof.clone().text()).toBe(200);
  return ((await proof.json()) as { token: string }).token;
}

async function personOf(userId: string) {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  return requireRow([person], "person").id;
}

async function world() {
  const { workspace } = await createWorkspaceMember({ role: "owner" });
  const adminUser = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id: "wh-admin",
        name: "Admin",
        email: "wh-admin@example.test",
        role: "admin",
      })
      .returning(),
    "admin",
  );
  await ensureStaffPersonForUser(adminUser.id);
  await withPassword(adminUser.id);
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: workspace.id,
    userId: adminUser.id,
    role: "admin",
    joinedAt: new Date(),
  });
  // D-E (12 Nov): custom operators retain the old project-limited webhook denial cases.
  const operator = await addMember(workspace.id, "member");
  await assignLimitedWebhookRole(operator.user.id, workspace.id);
  await withPassword(operator.user.id);
  const otherOperator = await addMember(workspace.id, "member");
  await assignLimitedWebhookRole(otherOperator.user.id, workspace.id);
  await withPassword(otherOperator.user.id);
  const { app } = createApp();
  const adminCookie = await signIn(app, adminUser.email);
  const operatorCookie = await signIn(app, operator.user.email);
  const adminPersonId = await personOf(adminUser.id);
  return {
    workspace,
    app,
    adminUser,
    adminPersonId,
    adminCookie,
    operator,
    operatorCookie,
    otherOperator,
  };
}

async function makeWebhook(
  workspaceId: string,
  ownerPersonId: string,
  overrides: Partial<typeof webhookTable.$inferInsert> = {},
) {
  return requireRow(
    await db
      .insert(webhookTable)
      .values({
        workspaceId,
        name: "Ops hook",
        url: OLD_URL,
        secret: encryptSecret(SECRET) as string,
        events: ["work_item.created"],
        createdBy: ownerPersonId,
        ...overrides,
      })
      .returning(),
    "webhook",
  );
}

async function patchUrl(
  app: App,
  cookie: string,
  workspaceId: string,
  webhookId: string,
  url: string,
) {
  const token = await stepUp(app, cookie, "webhook_update_url", {
    workspaceId,
    webhookId,
    url,
  });
  return send(
    app,
    cookie,
    `/api/webhooks/${webhookId}`,
    { url },
    { "x-taskdesk-step-up-token": token },
    "PATCH",
  );
}

async function urlOf(id: string) {
  const [row] = await db
    .select()
    .from(webhookTable)
    .where(eq(webhookTable.id, id));
  return requireRow([row], "webhook");
}

describe("webhook destination ownership (P4R1-H1, WH-14, WH-15)", () => {
  it.each(["owner", "admin", "manager"])(
    "refuses a system workspace %s creating a full-reach webhook without instance admin",
    async (role) => {
      const w = await world();
      const actor = await addMember(w.workspace.id, role);
      await withPassword(actor.user.id);
      const cookie = await signIn(w.app, actor.user.email);
      // D-E (12 Nov) grants project visibility; WH-15 still requires instance admin.
      const response = await send(
        w.app,
        cookie,
        "/api/webhooks",
        {
          name: "Full workspace hook",
          url: OLD_URL,
          events: ["work_item.created"],
          secret: SECRET,
        },
        { "x-workspace-id": w.workspace.id },
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain(
        "webhook_owner_requires_instance_admin",
      );
      expect(await db.select().from(webhookTable)).toHaveLength(0);
    },
  );

  it("refuses a project-limited operator repointing an administrator's receives-everything webhook", async () => {
    const w = await world();
    const hook = await makeWebhook(w.workspace.id, w.adminPersonId);
    const response = await patchUrl(
      w.app,
      w.operatorCookie,
      w.workspace.id,
      hook.id,
      NEW_URL,
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.text()).toMatch(/webhook_url_requires_owner/u);
    const row = await urlOf(hook.id);
    expect(row.url).toBe(OLD_URL);
    expect(row.destinationChangedAt).toBeNull();
  });

  it("refuses an operator repointing another operator's webhook, even one that is not receives-everything", async () => {
    const w = await world();
    const hook = await makeWebhook(w.workspace.id, w.otherOperator.personId);
    const response = await patchUrl(
      w.app,
      w.operatorCookie,
      w.workspace.id,
      hook.id,
      NEW_URL,
    );
    expect(response.status).toBe(403);
    expect((await urlOf(hook.id)).url).toBe(OLD_URL);
  });

  it("lets the owner repoint their own webhook and stamps the destination change", async () => {
    const w = await world();
    const hook = await makeWebhook(w.workspace.id, w.operator.personId);
    const response = await patchUrl(
      w.app,
      w.operatorCookie,
      w.workspace.id,
      hook.id,
      NEW_URL,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const row = await urlOf(hook.id);
    expect(row.url).toBe(NEW_URL);
    expect(row.destinationChangedAt).toBeInstanceOf(Date);
  });

  it("lets an instance administrator repoint a receives-everything webhook but not an operator's", async () => {
    const w = await world();
    const mine = await makeWebhook(w.workspace.id, w.adminPersonId);
    const ok = await patchUrl(
      w.app,
      w.adminCookie,
      w.workspace.id,
      mine.id,
      NEW_URL,
    );
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect((await urlOf(mine.id)).url).toBe(NEW_URL);

    const operators = await makeWebhook(w.workspace.id, w.operator.personId);
    const refused = await patchUrl(
      w.app,
      w.adminCookie,
      w.workspace.id,
      operators.id,
      NEW_URL,
    );
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect((await urlOf(operators.id)).url).toBe(OLD_URL);
  });

  it("refuses redelivery of a delivery created before the destination changed, and cancels a stored retry", async () => {
    const w = await world();
    const hook = await makeWebhook(w.workspace.id, w.operator.personId);
    const [before] = await db
      .insert(webhookDeliveryTable)
      .values({
        webhookId: hook.id,
        workspaceId: w.workspace.id,
        eventId: "evt_before",
        eventKind: "work_item.created",
        source: "event",
        requestBody: { secret: "payload for the old destination" },
        state: "delivered",
        nextAttemptAt: new Date(),
      })
      .returning();
    const first = await send(
      w.app,
      w.operatorCookie,
      `/api/webhooks/deliveries/${before?.id}/redeliver`,
      undefined,
      { "x-workspace-id": w.workspace.id },
    );
    // The destination is unchanged: the redelivery is queued (the real send is outside this test).
    expect([200, 201]).toContain(first.status);

    const moved = await patchUrl(
      w.app,
      w.operatorCookie,
      w.workspace.id,
      hook.id,
      NEW_URL,
    );
    expect(moved.status).toBe(200);
    const count = async () =>
      (await db.select().from(webhookDeliveryTable)).length;
    const rowsBefore = await count();
    const refused = await send(
      w.app,
      w.operatorCookie,
      `/api/webhooks/deliveries/${before?.id}/redeliver`,
      undefined,
      { "x-workspace-id": w.workspace.id },
    );
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(/webhook_destination_changed/u);
    expect(await count()).toBe(rowsBefore);

    // A retry whose body was stored before the change is cancelled rather than sent.
    const [stale] = await db
      .insert(webhookDeliveryTable)
      .values({
        webhookId: hook.id,
        workspaceId: w.workspace.id,
        eventId: "evt_stale",
        eventKind: "work_item.created",
        source: "event",
        requestBody: { stored: true },
        state: "pending",
        // The claim uses PostgreSQL now(), so schedule with that same clock.
        nextAttemptAt: sql`now() - interval '1 second'`,
        createdAt: new Date(Date.now() - 60_000),
      })
      .returning();
    const sent: string[] = [];
    const result = await processNextWebhookDelivery(
      {
        now: () => new Date(),
        send: async ({ url }): Promise<WebhookSendResult> => {
          sent.push(url);
          return {
            statusCode: 200,
            durationMs: 1,
            responseBody: "ok",
            error: null,
            success: true,
          };
        },
      },
      stale?.id,
    );
    expect(result.kind).toBe("cancelled");
    expect(sent).toEqual([]);
  });
});

describe("webhook re-own (P4R1-L1, WH-14, WH-15)", () => {
  it("refuses an operator taking over an active webhook, and a re-own without a proof", async () => {
    const w = await world();
    const active = await makeWebhook(w.workspace.id, w.adminPersonId);
    const token = await stepUp(w.app, w.operatorCookie, "webhook_update_url", {
      workspaceId: w.workspace.id,
      webhookId: active.id,
      url: active.url,
    });
    const refused = await send(
      w.app,
      w.operatorCookie,
      `/api/webhooks/${active.id}`,
      { reown: true },
      { "x-taskdesk-step-up-token": token },
      "PATCH",
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toMatch(/webhook_reown_requires_owner_left/u);
    expect((await urlOf(active.id)).createdBy).toBe(w.adminPersonId);

    const paused = await makeWebhook(w.workspace.id, w.otherOperator.personId, {
      active: false,
      disabledAt: new Date(),
      disabledReason: "owner_left",
    });
    const noProof = await send(
      w.app,
      w.operatorCookie,
      `/api/webhooks/${paused.id}`,
      { reown: true, active: true },
      {},
      "PATCH",
    );
    expect(noProof.status).toBe(403);
    expect(await noProof.text()).toMatch(/step_up_required/u);
    expect((await urlOf(paused.id)).createdBy).toBe(w.otherOperator.personId);
  });

  it("re-owns a webhook paused because its owner left, with a proof, and stamps the change", async () => {
    const w = await world();
    const paused = await makeWebhook(w.workspace.id, w.otherOperator.personId, {
      active: false,
      disabledAt: new Date(),
      disabledReason: "owner_left",
    });
    const token = await stepUp(w.app, w.operatorCookie, "webhook_update_url", {
      workspaceId: w.workspace.id,
      webhookId: paused.id,
      url: paused.url,
    });
    const response = await send(
      w.app,
      w.operatorCookie,
      `/api/webhooks/${paused.id}`,
      { reown: true, active: true },
      { "x-taskdesk-step-up-token": token },
      "PATCH",
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const row = await urlOf(paused.id);
    expect(row.createdBy).toBe(w.operator.personId);
    expect(row.active).toBe(true);
    expect(row.destinationChangedAt).toBeInstanceOf(Date);
  });

  it("lets an instance administrator take over an active webhook, with a proof", async () => {
    const w = await world();
    const active = await makeWebhook(w.workspace.id, w.operator.personId);
    const token = await stepUp(w.app, w.adminCookie, "webhook_update_url", {
      workspaceId: w.workspace.id,
      webhookId: active.id,
      url: active.url,
    });
    const response = await send(
      w.app,
      w.adminCookie,
      `/api/webhooks/${active.id}`,
      { reown: true },
      { "x-taskdesk-step-up-token": token },
      "PATCH",
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await urlOf(active.id)).createdBy).toBe(w.adminPersonId);
  });

  it("WH-6: returns status, duration, error, and payload for in-reach deliveries while redacting out-of-reach payloads", async () => {
    const w = await world();
    const { project: visibleProject } = await createProjectFixture({
      workspaceId: w.workspace.id,
    });
    const { project: hiddenProject } = await createProjectFixture({
      workspaceId: w.workspace.id,
    });
    await grantProjectRole(w.operator.user.id, visibleProject.id, [
      "project:read",
    ]);
    const hook = await makeWebhook(w.workspace.id, w.operator.personId);
    const now = new Date();
    const [visibleRow, hiddenRow] = await db
      .insert(webhookDeliveryTable)
      .values([
        {
          webhookId: hook.id,
          workspaceId: w.workspace.id,
          eventId: "evt_visible",
          eventKind: "work_item.created",
          source: "event",
          projectId: visibleProject.id,
          attempt: 1,
          state: "delivered",
          statusCode: 200,
          durationMs: 18,
          requestBody: { key: "VIS-1" },
          responseBody: "ok",
          error: null,
          attemptedAt: now,
          createdAt: new Date(now.getTime() + 1000),
        },
        {
          webhookId: hook.id,
          workspaceId: w.workspace.id,
          eventId: "evt_hidden",
          eventKind: "work_item.created",
          source: "event",
          projectId: hiddenProject.id,
          attempt: 1,
          state: "dead",
          statusCode: 500,
          durationMs: 42,
          requestBody: { key: "SEC-1", summary: "restricted" },
          responseBody: "internal error payload",
          error: "http_500",
          attemptedAt: now,
          createdAt: now,
        },
      ])
      .returning();

    const response = await w.app.request(
      `/api/webhooks/${hook.id}/deliveries`,
      {
        method: "GET",
        headers: {
          cookie: w.operatorCookie,
          "x-workspace-id": w.workspace.id,
        },
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as {
      data: Array<{
        id: string;
        statusCode: number | null;
        durationMs: number | null;
        error: string | null;
        requestBody: unknown;
        responseBody: string | null;
        bodyRedacted: boolean;
      }>;
    };
    if (!visibleRow || !hiddenRow) {
      throw new Error("Expected seeded delivery rows");
    }
    const byId = new Map(body.data.map((row) => [row.id, row]));
    expect(byId.get(visibleRow.id)).toMatchObject({
      statusCode: 200,
      durationMs: 18,
      error: null,
      requestBody: { key: "VIS-1" },
      responseBody: "ok",
      bodyRedacted: false,
    });
    expect(byId.get(hiddenRow.id)).toMatchObject({
      statusCode: 500,
      durationMs: 42,
      error: "http_500",
      requestBody: null,
      responseBody: null,
      bodyRedacted: true,
    });
  });
});
