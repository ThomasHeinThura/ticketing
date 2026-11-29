import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import * as grantRepository from "../../apps/api/src/mcp-oauth/grant.repository";
import { exchangeAuthCode } from "../../apps/api/src/mcp-oauth/token";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  createStaffUser,
  enableRemoteMcp,
  issueCodeFor,
  pkcePair,
  REDIRECT_URI,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";

const BASE = "/api/instance/mcp/oauth-clients";

function request(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  init?: RequestInit,
) {
  const r = withConfiguredAgentAuthority(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  return app.request(r.input, r.init);
}

const confidential = {
  clientName: "Copilot Studio",
  redirectUris: ["https://copilot.example.com/callback"],
  isPublic: false,
};

type ClientBody = {
  client: {
    id: string;
    clientName: string;
    isPublic: boolean;
    enabled: boolean;
  };
  secret?: string;
};

async function asAdmin() {
  const admin = await createStaffUser("admin");
  mockAuthenticatedSession(admin.user);
  return admin;
}

beforeEach(async () => {
  await resetTestDatabase();
});

describe("mcp oauth client administration", () => {
  it("non-admin cannot register a client", async () => {
    const { user } = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(user);
    const { app } = createApp();
    const response = await request(app, BASE, {
      method: "POST",
      body: JSON.stringify(confidential),
    });
    expect(response.status).toBe(403);
    expect(await db.select().from(schema.oauthClientTable)).toHaveLength(0);
    expect((await request(app, BASE)).status).toBe(403);
  });

  it("confidential secret is returned once and never listed", async () => {
    await asAdmin();
    const { app } = createApp();
    const created = await request(app, BASE, {
      method: "POST",
      body: JSON.stringify(confidential),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as ClientBody;
    expect(body.secret?.startsWith("tds_")).toBe(true);
    expect(body.client.isPublic).toBe(false);
    const listed = await request(app, BASE);
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(text).toContain(body.client.id);
    expect(text).not.toContain(body.secret as string);
    expect(text).not.toMatch(/secret/i);
    const [row] = await db
      .select()
      .from(schema.oauthClientTable)
      .where(eq(schema.oauthClientTable.id, body.client.id));
    expect(row?.secretHash?.startsWith("$argon2id$")).toBe(true);
    expect(JSON.stringify(row)).not.toContain(body.secret as string);
  });

  it("a public client has no secret and bad redirect URIs are refused", async () => {
    await asAdmin();
    const { app } = createApp();
    const publicClient = await request(app, BASE, {
      method: "POST",
      body: JSON.stringify({ ...confidential, isPublic: true }),
    });
    expect(publicClient.status).toBe(201);
    expect(((await publicClient.json()) as ClientBody).secret).toBeUndefined();
    for (const redirectUri of [
      "http://example.com/callback",
      "https://user@example.com/callback",
      "https://example.com/callback#fragment",
    ]) {
      const refused = await request(app, BASE, {
        method: "POST",
        body: JSON.stringify({ ...confidential, redirectUris: [redirectUri] }),
      });
      expect(refused.status, redirectUri).toBe(400);
    }
  });

  it("client_registered is audited", async () => {
    const admin = await asAdmin();
    const { app } = createApp();
    const created = (await (
      await request(app, BASE, {
        method: "POST",
        body: JSON.stringify(confidential),
      })
    ).json()) as ClientBody;
    const rows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.client_registered"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entityId).toBe(created.client.id);
    expect(rows[0]?.actorId).toBe(admin.user.id);
    expect(JSON.stringify(rows[0]?.after)).not.toContain(
      created.secret as string,
    );
  });

  it("an admin can disable a client, which stops its sign-ins", async () => {
    await asAdmin();
    const { app } = createApp();
    const created = (await (
      await request(app, BASE, {
        method: "POST",
        body: JSON.stringify({ ...confidential, isPublic: true }),
      })
    ).json()) as ClientBody;
    const patched = await request(app, `${BASE}/${created.client.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as ClientBody["client"]).enabled).toBe(
      false,
    );
    expect(
      (
        await request(app, `${BASE}/no-such-client`, {
          method: "PATCH",
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(404);
  });

  it("deleting a client revokes its grants first", async () => {
    await enableRemoteMcp();
    const { client } = await registerClient();
    const staff = await createStaffUser();
    const flow = await runOAuthFlow(createApp().app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const [grant] = await db
      .select()
      .from(schema.oauthGrantTable)
      .where(eq(schema.oauthGrantTable.id, flow.grantId));
    await asAdmin();
    const { app } = createApp();
    const deleted = await request(app, `${BASE}/${client.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(204);
    expect(await db.select().from(schema.oauthClientTable)).toHaveLength(0);
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
    const [key] = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.id, grant?.apiKeyId ?? ""));
    expect(key?.enabled).toBe(false);
    expect(
      (await request(app, `${BASE}/${client.id}`, { method: "DELETE" })).status,
    ).toBe(404);
  });

  it("a code exchange racing the delete cannot leave an enabled orphan key", async () => {
    await enableRemoteMcp();
    const { client } = await registerClient();
    const staff = await createStaffUser();
    const { verifier, challenge } = pkcePair();
    const code = await issueCodeFor({
      client,
      userId: staff.user.id,
      personId: staff.person.id,
      challenge,
    });
    await asAdmin();
    const { app } = createApp();
    // Start the exchange right after the delete has listed the client's grants (none yet).
    let exchange: Promise<unknown> = Promise.resolve();
    const real = grantRepository.listActiveGrantIdsForClient;
    const spy = vi
      .spyOn(grantRepository, "listActiveGrantIdsForClient")
      .mockImplementation(async (...args) => {
        const ids = await real(...args);
        exchange = exchangeAuthCode({
          code,
          verifier,
          redirectUri: REDIRECT_URI,
          client,
        }).then(
          () => "issued",
          () => "refused",
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        return ids;
      });
    try {
      const deleted = await request(app, `${BASE}/${client.id}`, {
        method: "DELETE",
      });
      expect(deleted.status).toBe(204);
    } finally {
      spy.mockRestore();
    }
    expect(await exchange).toBe("refused");
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(0);
    const keys = await db
      .select({ enabled: schema.apikeyTable.enabled })
      .from(schema.apikeyTable)
      .where(eq(schema.apikeyTable.name, `${client.clientName} (OAuth)`));
    expect(keys.filter((key) => key.enabled)).toEqual([]);
  });
});
