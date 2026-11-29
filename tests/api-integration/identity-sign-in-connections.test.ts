import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { isOidcStartConfigurationValid } from "../../apps/api/src/identity/oidc-login";
import {
  getOidcConnectionForStart,
  listAgentSignInConnections,
} from "../../apps/api/src/identity/repository";
import { createAgentSignInConnectionsApi } from "../../apps/api/src/identity/sign-in-connections";
import { resetTestDatabase } from "./helpers/database";

const AGENT_HOST = "ticketing.localhost";
const TENANT_ID = "12345678-1234-4234-8234-123456789012";
// auth.ts reads the agent origin once at import, so set it before any module loads.
const oldAgentUrl = vi.hoisted(() => {
  const previous = process.env.TASKDESK_AGENT_URL;
  process.env.TASKDESK_AGENT_URL = "https://ticketing.localhost";
  return previous;
});
let sequence = 0;

async function connection(
  displayName: string,
  values: Partial<typeof schema.identityConnectionTable.$inferInsert> = {},
) {
  const id = `sso-list-${++sequence}`;
  const [row] = await db
    .insert(schema.identityConnectionTable)
    .values({
      id,
      providerType: "entra",
      portalScope: "agent",
      displayName,
      issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      tenantId: TENANT_ID,
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: Buffer.from([1]),
      redirectUri: `https://${AGENT_HOST}/api/auth/identity/${id}/callback`,
      scopes: ["openid", "profile"],
      claimMapping: { version: 1, displayName: "name" },
      jitPolicy: {
        enabled: false,
        default_role_id: null,
        required_entra_app_role: "TaskDesk.User",
      },
      maxRoleRank: 10,
      enabled: true,
      ...values,
    })
    .returning();
  return row;
}

async function listed() {
  const response = await new Hono()
    .route(
      "/api",
      createAgentSignInConnectionsApi({ consumeRateLimit: async () => true }),
    )
    .request("/api/identity/sign-in-connections", {
      headers: { host: AGENT_HOST },
    });
  const body = (await response.json()) as {
    connections: { id: string; displayName: string; kind: string }[];
  };
  return body.connections;
}

describe("agent sign-in connection list", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    process.env.TASKDESK_AGENT_URL = `https://${AGENT_HOST}`;
  });
  afterEach(() => {
    if (oldAgentUrl === undefined) delete process.env.TASKDESK_AGENT_URL;
    else process.env.TASKDESK_AGENT_URL = oldAgentUrl;
  });

  it("returns only enabled, live, tenant-bound staff connections and no secret fields", async () => {
    const shown = await connection("Zz Shown staff SSO");
    const disabled = await connection("Zz Disabled", { enabled: false });
    await db.insert(schema.organisationTable).values({
      id: "org-sso-test",
      key: "SSOTEST",
      name: "Customer",
      isInternal: false,
      portalAccess: true,
    });
    const portal = await connection("Zz Portal", {
      portalScope: "customer",
      organisationId: "org-sso-test",
      maxRoleRank: null,
    });
    const noTenant = await connection("Zz No tenant", { tenantId: null });
    const deleted = await connection("Zz Deleted", {
      deletedAt: new Date(),
      enabled: false,
    });
    const rows = await listed();
    const ids = rows.map((row) => row.id);
    expect(ids).toContain(shown?.id);
    for (const hidden of [disabled, portal, noTenant, deleted])
      expect(ids).not.toContain(hidden?.id);
    for (const row of rows)
      expect(Object.keys(row).sort()).toEqual(["displayName", "id", "kind"]);
  });

  it("lists a connection exactly when the start eligibility check accepts it", async () => {
    const valid = await connection("Zz Valid");
    const badRedirect = await connection("Zz Bad redirect", {
      redirectUri: "https://example.test/callback",
    });
    const badClaims = await connection("Zz Bad claims", {
      claimMapping: { version: 99 },
    });
    const jitNoWorkspace = await connection("Zz JIT without workspace", {
      jitPolicy: {
        enabled: true,
        default_role_id: null,
        required_entra_app_role: "TaskDesk.User",
      },
    });
    const noTenant = await connection("Zz No tenant", { tenantId: null });
    const ids = (await listed()).map((row) => row.id);
    for (const row of await listAgentSignInConnections()) {
      const [start] = await getOidcConnectionForStart(row.id);
      expect(start).toBeDefined();
      if (!start) continue;
      expect(ids.includes(row.id)).toBe(
        isOidcStartConfigurationValid(start, "agent"),
      );
    }
    expect(ids).toContain(valid?.id);
    for (const hidden of [badRedirect, badClaims, jitNoWorkspace, noTenant])
      expect(ids).not.toContain(hidden?.id);
  });
});
