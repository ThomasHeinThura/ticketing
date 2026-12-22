import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getConfiguredAgentOrigin,
  getConfiguredCustomerOrigin,
} from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { portalCanonicalPreferences } from "../../apps/api/src/notification/portal-canonical-preferences";
import {
  authenticatedPreferenceHandoff,
  publicPreferenceHandoff,
} from "../../apps/api/src/notification/preference-handoff";
import { deleteExpiredPreferenceHandoffs } from "../../apps/api/src/notification/preference-handoff.repository";
import {
  type PreferenceSelector,
  signNotificationPreferenceLink,
} from "../../apps/api/src/notification/preference-link";
import type { BaseVariables } from "../../apps/api/src/openapi";
import { apiRouter } from "../../apps/api/src/openapi";
import {
  parseConfiguredOrigins,
  type SelectedOrigin,
  selectOriginFromContext,
} from "../../apps/api/src/utils/request-origin";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";

const selector = {
  eventKind: "work_item.mentioned",
  channel: "notify.email",
  scope: "global" as const,
  scopeId: null,
};
const cookieName = "__Host-tdk_notification_preference_handoff";
beforeEach(resetTestDatabase);
async function personFixture() {
  const f = await createWorkspaceMember();
  const person = requireRow(
    await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, f.user.id)),
    "recipient",
  );
  return { ...f, person };
}
// Mount each factory at its production path: the strict policy registry is keyed by the full route.
function publicHandoffPath(audience: "agent" | "customer") {
  return audience === "agent"
    ? "/api/public/agent/notification-preference-handoffs"
    : "/api/public/portal/notification-preference-handoffs";
}
function authenticatedHandoffPath(audience: "agent" | "customer") {
  return audience === "agent"
    ? "/api/notification-preferences"
    : "/api/portal/notification-preferences";
}
function publicRouter(audience: "agent" | "customer") {
  const app = apiRouter<BaseVariables & { appOrigin: SelectedOrigin }>();
  const origins = parseConfiguredOrigins(
    getConfiguredAgentOrigin(),
    getConfiguredCustomerOrigin(),
  );
  app.use("*", async (c, next) => {
    c.set("appOrigin", selectOriginFromContext(c, origins));
    await next();
  });
  return app.route(
    publicHandoffPath(audience),
    publicPreferenceHandoff(audience),
  );
}
function requestExchange(
  router: ReturnType<typeof publicRouter>,
  token: string,
  audience: "agent" | "customer" = "agent",
  origin?: string,
) {
  const target =
    audience === "agent"
      ? getConfiguredAgentOrigin()
      : getConfiguredCustomerOrigin();
  return router.request(`${target}${publicHandoffPath(audience)}`, {
    method: "POST",
    headers: {
      host: new URL(target).host,
      origin: origin ?? target,
      "content-type": "application/json",
    },
    body: JSON.stringify({ token }),
  });
}
function authenticated(
  f: Awaited<ReturnType<typeof personFixture>>,
  audience: "agent" | "customer" = "agent",
) {
  const app = apiRouter();
  app.use("*", async (c, next) => {
    c.set("userId", f.user.id);
    const session = {
      id: `synthetic-${f.user.id}`,
      token: "synthetic-session",
      userId: f.user.id,
      expiresAt: new Date(Date.now() + 600000),
      createdAt: new Date(),
      updatedAt: new Date(),
      ipAddress: null,
      userAgent: null,
      portal: audience,
    };
    c.set("session", session);
    await next();
  });
  return app.route(
    authenticatedHandoffPath(audience),
    authenticatedPreferenceHandoff(audience),
  );
}
async function readHandoff(
  f: Awaited<ReturnType<typeof personFixture>>,
  cookie: string,
) {
  const target = getConfiguredAgentOrigin();
  return authenticated(f).request(
    `${target}${authenticatedHandoffPath("agent")}/email-link-handoff`,
    {
      headers: { host: new URL(target).host, cookie },
    },
  );
}
async function exchangeHandoff(
  personId: string,
  handoffSelector: PreferenceSelector,
  audience: "agent" | "customer" = "agent",
) {
  const response = await requestExchange(
    publicRouter(audience),
    signNotificationPreferenceLink({
      audience,
      recipientPersonId: personId,
      selector: handoffSelector,
    }),
    audience,
  );
  expect(response.status).toBe(202);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}
async function staffAppSession(f: Awaited<ReturnType<typeof personFixture>>) {
  await db.insert(schema.sessionTable).values({
    id: `session-${f.user.id}`,
    token: `token-${f.user.id}`,
    userId: f.user.id,
    portal: "agent",
    expiresAt: new Date(Date.now() + 3600000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  mockAuthenticatedSession(f.user);
  const { app } = createApp();
  return {
    app,
    cookie: `__Host-tdk_agent_session=token-${f.user.id}`,
  };
}
function saveStaffCanonical(
  session: Awaited<ReturnType<typeof staffAppSession>>,
  value: Record<string, unknown>,
  handoffCookie?: string,
) {
  const cookie = handoffCookie
    ? `${session.cookie}; ${handoffCookie}`
    : session.cookie;
  return csrfRequest(
    session.app,
    "/api/notification-preferences",
    {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ canonicalPreference: value }),
    },
    session.cookie,
  );
}

const portalHost = "portal.localhost:5174";
const portalCanonicalPath = "/api/portal/notification-preferences/canonical";
function portalCanonicalRouter(userId: string) {
  const app = apiRouter<BaseVariables>();
  app.use("*", async (c, next) => {
    c.set("userId", userId);
    c.set("session", {
      portal: "customer",
      userId,
      id: `session-${userId}`,
    } as unknown as NonNullable<BaseVariables["session"]>);
    await next();
  });
  return app.route(portalCanonicalPath, portalCanonicalPreferences);
}

describe("persisted signed preference handoff factories", () => {
  it("stores only verified selector and hashed handle, then reads without consuming or changing preferences", async () => {
    const f = await personFixture();
    const token = signNotificationPreferenceLink({
      audience: "agent",
      recipientPersonId: f.person.id,
      selector,
    });
    const response = await requestExchange(publicRouter("agent"), token);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const setCookie = response.headers.get("set-cookie") ?? "";
    for (const attribute of [
      "HttpOnly",
      "Secure",
      "SameSite=Lax",
      "Path=/",
      "Max-Age=600",
    ])
      expect(setCookie).toContain(attribute);
    const cookie = setCookie.split(";")[0] ?? "";
    const handle = cookie.slice(cookieName.length + 1);
    const rows = await db.execute(
      sql`SELECT handle_hash, audience, recipient_person_id, event_kind, channel, scope, scope_id, expires_at - created_at AS lifetime FROM notification_preference_handoff`,
    );
    expect(rows.rows).toHaveLength(1);
    const stored = rows.rows[0] as {
      handle_hash: Buffer;
      recipient_person_id: string;
    };
    expect(stored.handle_hash).toHaveLength(32);
    expect(stored.handle_hash.toString("base64url")).not.toBe(handle);
    expect(stored.recipient_person_id).toBe(f.person.id);
    expect(JSON.stringify(rows.rows)).not.toContain(token);
    expect(JSON.stringify(rows.rows)).not.toContain(handle);
    for (let n = 0; n < 2; n++) {
      const read = await readHandoff(f, cookie);
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        ...selector,
        enabled: true,
        digest: "off",
      });
      expect(read.headers.get("cache-control")).toBe("no-store");
      expect(read.headers.get("set-cookie")).toBeNull();
    }
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference`)).rows,
    ).toHaveLength(0);
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference_handoff`))
        .rows,
    ).toHaveLength(1);
  });
  it("keeps mismatches generic and leaves a handoff available for its recipient", async () => {
    const recipient = await personFixture();
    const other = await personFixture();
    const response = await requestExchange(
      publicRouter("agent"),
      signNotificationPreferenceLink({
        audience: "agent",
        recipientPersonId: recipient.person.id,
        selector,
      }),
    );
    const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    const denied = await readHandoff(other, cookie);
    expect(denied.status).toBe(404);
    expect(denied.headers.get("set-cookie")).toBeNull();
    expect(await denied.text()).not.toContain(recipient.person.id);
    expect((await readHandoff(recipient, cookie)).status).toBe(200);
    await db.execute(
      sql`UPDATE notification_preference_handoff SET created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes'`,
    );
    expect((await readHandoff(recipient, cookie)).status).toBe(404);
  });
  it("treats invalid, expired and wrong-audience token submissions uniformly without persisting them", async () => {
    const f = await personFixture();
    const router = publicRouter("agent");
    const tokens = [
      "invalid",
      signNotificationPreferenceLink({
        audience: "customer",
        recipientPersonId: f.person.id,
        selector,
      }),
      signNotificationPreferenceLink(
        { audience: "agent", recipientPersonId: f.person.id, selector },
        Date.now() - 31 * 86400000,
      ),
    ];
    for (const token of tokens) {
      const response = await requestExchange(router, token);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ accepted: true });
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference_handoff`))
        .rows,
    ).toHaveLength(0);
    expect(
      (
        await requestExchange(
          router,
          "invalid",
          "agent",
          getConfiguredCustomerOrigin(),
        )
      ).status,
    ).toBe(403);
  });
  it("saves the explicit self canonical preference through the persisted API without changing legacy rows", async () => {
    const f = await personFixture();
    const other = await personFixture();
    await db.insert(schema.sessionTable).values({
      id: `session-${f.user.id}`,
      token: `token-${f.user.id}`,
      userId: f.user.id,
      portal: "agent",
      expiresAt: new Date(Date.now() + 3600000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockAuthenticatedSession(f.user);
    const { app } = createApp();
    const cookie = `__Host-tdk_agent_session=token-${f.user.id}`;
    const before = await app.request("/api/notification-preferences");
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      canonicalPreferences: [
        { ...selector, enabled: true, digest: "off", source: "default" },
        {
          ...selector,
          eventKind: "work_item.commented",
          enabled: false,
          digest: "off",
          source: "default",
        },
        {
          ...selector,
          eventKind: "automation.notification_sent",
          enabled: false,
          digest: "off",
          source: "default",
        },
        {
          ...selector,
          eventKind: "report.export_ready",
          enabled: true,
          digest: "off",
          source: "default",
        },
      ],
    });
    const saved = await csrfRequest(
      app,
      "/api/notification-preferences",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          canonicalPreference: { ...selector, enabled: false, digest: "off" },
        }),
      },
      cookie,
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      canonicalPreferences: [
        { ...selector, enabled: false, digest: "off", source: "global" },
        {
          ...selector,
          eventKind: "work_item.commented",
          enabled: false,
          digest: "off",
          source: "default",
        },
        {
          ...selector,
          eventKind: "automation.notification_sent",
          enabled: false,
          digest: "off",
          source: "default",
        },
        {
          ...selector,
          eventKind: "report.export_ready",
          enabled: true,
          digest: "off",
          source: "default",
        },
      ],
    });
    expect(
      (await db.execute(sql`SELECT person_id FROM notification_preference`))
        .rows,
    ).toEqual([{ person_id: f.person.id }]);
    const commentSaved = await csrfRequest(
      app,
      "/api/notification-preferences",
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          canonicalPreference: {
            ...selector,
            eventKind: "work_item.commented",
            enabled: true,
            digest: "daily",
          },
        }),
      },
      cookie,
    );
    expect(commentSaved.status).toBe(200);
    expect(await commentSaved.json()).toMatchObject({
      canonicalPreferences: [
        { ...selector, enabled: false, digest: "off", source: "global" },
        {
          ...selector,
          eventKind: "work_item.commented",
          enabled: true,
          digest: "daily",
          source: "global",
        },
        {
          ...selector,
          eventKind: "automation.notification_sent",
          enabled: false,
          digest: "off",
          source: "default",
        },
        {
          ...selector,
          eventKind: "report.export_ready",
          enabled: true,
          digest: "off",
          source: "default",
        },
      ],
    });
    expect(
      (
        await db.execute(
          sql`SELECT event_kind, digest FROM notification_preference ORDER BY event_kind`,
        )
      ).rows,
    ).toEqual([
      { event_kind: "work_item.commented", digest: "daily" },
      { event_kind: "work_item.mentioned", digest: "off" },
    ]);
    expect(
      (await db.execute(sql`SELECT 1 FROM user_notification_preference`)).rows,
    ).toHaveLength(0);
    expect(
      (
        await db.execute(
          sql`SELECT 1 FROM notification_preference WHERE person_id = ${other.person.id}`,
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("saves a default-enabled global assignment through its verified handoff", async () => {
    const f = await personFixture();
    const assignment: PreferenceSelector = {
      eventKind: "work_item.assigned",
      channel: "notify.email",
      scope: "global",
      scopeId: null,
    };
    const handoffCookie = await exchangeHandoff(f.person.id, assignment);
    const session = await staffAppSession(f);
    const saved = await saveStaffCanonical(
      session,
      { ...assignment, enabled: false, digest: "off", useHandoff: true },
      handoffCookie,
    );
    expect(saved.status).toBe(200);
    expect(
      (
        await db.execute(
          sql`SELECT event_kind, scope, scope_id, enabled, digest FROM notification_preference`,
        )
      ).rows,
    ).toEqual([
      {
        event_kind: "work_item.assigned",
        scope: "global",
        scope_id: null,
        enabled: false,
        digest: "off",
      },
    ]);
  });

  it("saves a staff project-scoped handoff against the exact project selector", async () => {
    const f = await personFixture();
    const { project } = await createProjectFixture({
      workspaceId: f.workspace.id,
    });
    await grantProjectRole(f.user.id, project.id, ["project:read"]);
    const projectSelector: PreferenceSelector = {
      eventKind: "work_item.commented",
      channel: "notify.email",
      scope: "project",
      scopeId: project.id,
    };
    const handoffCookie = await exchangeHandoff(f.person.id, projectSelector);
    const before = await readHandoff(f, handoffCookie);
    expect(await before.json()).toEqual({
      ...projectSelector,
      enabled: false,
      digest: "off",
    });
    const session = await staffAppSession(f);
    const saved = await saveStaffCanonical(
      session,
      { ...projectSelector, enabled: true, digest: "daily", useHandoff: true },
      handoffCookie,
    );
    expect(saved.status).toBe(200);
    expect(
      (
        await db.execute(
          sql`SELECT event_kind, scope, scope_id, enabled, digest FROM notification_preference`,
        )
      ).rows,
    ).toEqual([
      {
        event_kind: "work_item.commented",
        scope: "project",
        scope_id: project.id,
        enabled: true,
        digest: "daily",
      },
    ]);
    const after = await readHandoff(f, handoffCookie);
    expect(await after.json()).toEqual({
      ...projectSelector,
      enabled: true,
      digest: "daily",
    });
  });

  it("ignores an ambient assignment handoff cookie for an ordinary global comments save", async () => {
    const f = await personFixture();
    const assignment: PreferenceSelector = {
      eventKind: "work_item.assigned",
      channel: "notify.email",
      scope: "global",
      scopeId: null,
    };
    const handoffCookie = await exchangeHandoff(f.person.id, assignment);
    const session = await staffAppSession(f);
    const saved = await saveStaffCanonical(
      session,
      {
        eventKind: "work_item.commented",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: true,
        digest: "daily",
      },
      handoffCookie,
    );
    expect(saved.status).toBe(200);
    expect(
      (
        await db.execute(
          sql`SELECT event_kind, scope, scope_id, enabled, digest FROM notification_preference`,
        )
      ).rows,
    ).toEqual([
      {
        event_kind: "work_item.commented",
        scope: "global",
        scope_id: null,
        enabled: true,
        digest: "daily",
      },
    ]);
  });

  it("requires the explicit handoff flag and a valid cookie for default-enabled staff handoff kinds", async () => {
    const f = await personFixture();
    const session = await staffAppSession(f);
    for (const eventKind of ["work_item.unassigned", "sla.breached"]) {
      const handoffSelector: PreferenceSelector = {
        eventKind,
        channel: "notify.email",
        scope: "global",
        scopeId: null,
      };
      const handoffCookie = await exchangeHandoff(f.person.id, handoffSelector);
      const withoutFlag = await saveStaffCanonical(
        session,
        { ...handoffSelector, enabled: false, digest: "off" },
        handoffCookie,
      );
      expect(withoutFlag.status).toBe(400);
      const withoutCookie = await saveStaffCanonical(session, {
        ...handoffSelector,
        enabled: false,
        digest: "off",
        useHandoff: true,
      });
      expect(withoutCookie.status).toBe(403);
      const saved = await saveStaffCanonical(
        session,
        {
          ...handoffSelector,
          enabled: false,
          digest: "off",
          useHandoff: true,
        },
        handoffCookie,
      );
      expect(saved.status).toBe(200);
    }
    expect(
      (
        await db.execute(
          sql`SELECT event_kind, scope, scope_id, enabled, digest FROM notification_preference ORDER BY event_kind`,
        )
      ).rows,
    ).toEqual([
      {
        event_kind: "sla.breached",
        scope: "global",
        scope_id: null,
        enabled: false,
        digest: "off",
      },
      {
        event_kind: "work_item.unassigned",
        scope: "global",
        scope_id: null,
        enabled: false,
        digest: "off",
      },
    ]);
  });

  it("keeps ordinary non-handoff staff writes inside the legacy global-only policy", async () => {
    const f = await personFixture();
    const session = await staffAppSession(f);
    for (const value of [
      {
        eventKind: "work_item.commented",
        channel: "notify.email",
        scope: "project",
        scopeId: "project-1",
        enabled: true,
        digest: "off",
      },
      {
        eventKind: "work_item.assigned",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: false,
        digest: "off",
      },
    ]) {
      const saved = await saveStaffCanonical(session, value);
      expect(saved.status).toBe(400);
    }
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference`)).rows,
    ).toHaveLength(0);
  });

  it("rejects a selector from another valid handoff when the presented handle does not match", async () => {
    const f = await personFixture();
    const { project: first } = await createProjectFixture({
      workspaceId: f.workspace.id,
      name: "First project",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: f.workspace.id,
      name: "Second project",
    });
    await grantProjectRole(f.user.id, first.id, ["project:read"]);
    await grantProjectRole(f.user.id, second.id, ["project:read"]);
    const firstSelector: PreferenceSelector = {
      eventKind: "work_item.commented",
      channel: "notify.email",
      scope: "project",
      scopeId: first.id,
    };
    const secondSelector: PreferenceSelector = {
      ...firstSelector,
      scopeId: second.id,
    };
    const firstCookie = await exchangeHandoff(f.person.id, firstSelector);
    await exchangeHandoff(f.person.id, secondSelector);
    const session = await staffAppSession(f);
    const saved = await saveStaffCanonical(
      session,
      { ...secondSelector, enabled: false, digest: "off", useHandoff: true },
      firstCookie,
    );
    expect(saved.status).toBe(403);
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference`)).rows,
    ).toHaveLength(0);
  });

  it("rejects a handoff whose project reach was revoked before the write", async () => {
    const f = await personFixture();
    const { project } = await createProjectFixture({
      workspaceId: f.workspace.id,
    });
    await grantProjectRole(f.user.id, project.id, ["project:read"]);
    const projectSelector: PreferenceSelector = {
      eventKind: "work_item.commented",
      channel: "notify.email",
      scope: "project",
      scopeId: project.id,
    };
    const handoffCookie = await exchangeHandoff(f.person.id, projectSelector);
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, f.person.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, project.id),
        ),
      );
    const session = await staffAppSession(f);
    const saved = await saveStaffCanonical(
      session,
      { ...projectSelector, enabled: true, digest: "off", useHandoff: true },
      handoffCookie,
    );
    expect(saved.status).toBe(404);
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference`)).rows,
    ).toHaveLength(0);
  });

  it("saves a customer project-scoped handoff against the exact selector", async () => {
    const customer = await createCustomerPrincipal();
    const workspace = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ organisationId: customer.orgId })
      .where(eq(schema.projectTable.id, project.id));
    await db.insert(schema.customerProjectAccessTable).values({
      personId: customer.person.id,
      projectId: project.id,
    });
    const projectSelector: PreferenceSelector = {
      eventKind: "work_item.commented",
      channel: "notify.email",
      scope: "project",
      scopeId: project.id,
    };
    const handoffCookie = await exchangeHandoff(
      customer.person.id,
      projectSelector,
      "customer",
    );
    const response = await portalCanonicalRouter(customer.user.id).request(
      `http://${portalHost}${portalCanonicalPath}`,
      {
        method: "PUT",
        headers: {
          host: portalHost,
          cookie: handoffCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...projectSelector,
          enabled: true,
          digest: "daily",
          useHandoff: true,
        }),
      },
    );
    expect(response.status).toBe(200);
    expect(
      (
        await db.execute(
          sql`SELECT person_id, event_kind, scope, scope_id, enabled, digest FROM notification_preference`,
        )
      ).rows,
    ).toEqual([
      {
        person_id: customer.person.id,
        event_kind: "work_item.commented",
        scope: "project",
        scope_id: project.id,
        enabled: true,
        digest: "daily",
      },
    ]);
  });

  it("keeps ordinary non-handoff portal writes global-only", async () => {
    const customer = await createCustomerPrincipal();
    const response = await portalCanonicalRouter(customer.user.id).request(
      `http://${portalHost}${portalCanonicalPath}`,
      {
        method: "PUT",
        headers: { host: portalHost, "content-type": "application/json" },
        body: JSON.stringify({
          eventKind: "work_item.commented",
          channel: "notify.email",
          scope: "workspace",
          scopeId: "workspace-1",
          enabled: false,
          digest: "off",
        }),
      },
    );
    expect(response.status).toBe(400);
    expect(
      (await db.execute(sql`SELECT 1 FROM notification_preference`)).rows,
    ).toHaveLength(0);
  });

  it("purges expired handoffs while preserving current recipient selectors", async () => {
    const f = await personFixture();
    const router = publicRouter("agent");
    const token = signNotificationPreferenceLink({
      audience: "agent",
      recipientPersonId: f.person.id,
      selector,
    });
    await requestExchange(router, token);
    await db.execute(
      sql`UPDATE notification_preference_handoff SET created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes'`,
    );
    const current = await requestExchange(router, token);
    const cookie = current.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(await deleteExpiredPreferenceHandoffs()).toBe(1);
    expect((await readHandoff(f, cookie)).status).toBe(200);
    expect(await deleteExpiredPreferenceHandoffs()).toBe(0);
  });

  it("rate limits by the trusted peer bucket even when forwarded IP headers are forged", async () => {
    const router = publicRouter("agent");
    const origin = getConfiguredAgentOrigin();
    for (let n = 0; n < 21; n++) {
      const response = await router.request(
        `${origin}${publicHandoffPath("agent")}`,
        {
          method: "POST",
          headers: {
            host: new URL(origin).host,
            origin,
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${n}`,
          },
          body: JSON.stringify({ token: "invalid" }),
        },
      );
      expect(response.status).toBe(n < 20 ? 202 : 429);
    }
  });
});
