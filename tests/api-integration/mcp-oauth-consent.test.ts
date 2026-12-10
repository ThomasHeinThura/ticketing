import {
  CAPABILITY_NAMES,
  type Capability,
  capabilityTier,
} from "@taskdesk/permissions";
import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { isReadCapability } from "../../apps/api/src/api-key/capability-set";
import { getConfiguredAgentOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { createAuthorizationRequest } from "../../apps/api/src/mcp-oauth/authorize";
import { issueAuthCode } from "../../apps/api/src/mcp-oauth/code";
import { mcpResourceUrl } from "../../apps/api/src/mcp-oauth/config";
import { apiBodyLimitFor } from "../../apps/api/src/middleware/body-limits";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  enableRemoteMcp,
  pkcePair,
  postForm,
  REDIRECT_URI,
  registerClient,
} from "./helpers/mcp-oauth";
import { signUpUser } from "./helpers/organization-http";
import {
  enableSecurityConfirmation,
  mintStepUpToken,
  STEP_UP_TOKEN_HEADER,
} from "./helpers/step-up";
import { addWorkspaceMemberNative } from "./helpers/workspace-membership-write-http";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

const OPERATION = "mcp_oauth_write_consent";
const HOST = new URL(getConfiguredAgentOrigin()).host;

type Consent = {
  clientId: string;
  clientName: string;
  redirectHost: string;
  signedInAs: { name: string; email: string };
  offeredCapabilities: string[];
  defaultCapabilities: string[];
  writeRequiresStepUp: boolean;
};

async function world() {
  await resetTestDatabase();
  await enableSecurityConfirmation();
  const { app } = createApp();
  const admin = await signUpUser(app);
  const created = await createWorkspaceNative(app, admin.cookie, {
    name: "Consent workspace",
  });
  const workspaceId = ((await created.json()) as { id: string }).id;
  const member = await signUpUser(app);
  const viewer = await signUpUser(app);
  for (const [who, role] of [
    [member, "member"],
    [viewer, "viewer"],
  ] as const) {
    const added = await addWorkspaceMemberNative(
      app,
      admin.cookie,
      workspaceId,
      { userId: who.user.id, role },
    );
    if (added.status !== 200)
      throw new Error(`add member failed ${added.status}`);
  }
  await enableRemoteMcp();
  const { client } = await registerClient();
  const { client: otherClient } = await registerClient();
  return { app, admin, member, viewer, client, otherClient };
}

type World = Awaited<ReturnType<typeof world>>;

async function startRequest(clientId: string) {
  const { verifier, challenge } = pkcePair();
  const { id } = await createAuthorizationRequest({
    clientId,
    redirectUri: REDIRECT_URI,
    codeChallenge: challenge,
    resource: mcpResourceUrl(),
    state: "st-1",
  });
  return { id, verifier };
}

function getConsent(app: World["app"], cookie: string, id: string) {
  return app.request(`/api/oauth/consent/${id}`, {
    headers: { cookie, host: HOST },
  });
}

function decide(
  app: World["app"],
  cookie: string,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return csrfRequest(
    app,
    `/api/oauth/consent/${id}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie, ...headers },
      body: JSON.stringify(body),
    },
    cookie,
  );
}

async function offered(w: World, cookie: string) {
  const { id } = await startRequest(w.client.id);
  const response = await getConsent(w.app, cookie, id);
  expect(response.status).toBe(200);
  return (await response.json()) as Consent;
}

async function codeRows() {
  const [row] = await db.select({ n: count() }).from(schema.oauthAuthCodeTable);
  return row?.n ?? 0;
}

const split = (names: string[]) => ({
  reads: names.filter((name) => isReadCapability(name as Capability)),
  writes: names.filter((name) => !isReadCapability(name as Capability)),
});

let w: World;
beforeEach(async () => {
  w = await world();
});

describe("mcp oauth consent: what is offered", () => {
  it("a member's screen lists only member capabilities, never instance-tier ones", async () => {
    const consent = await offered(w, w.member.cookie);
    expect(consent.clientName).toBe("Fixture connector");
    expect(consent.redirectHost).toBe("client.example.com");
    expect(consent.signedInAs.email).toBe(w.member.user.email);
    expect(consent.offeredCapabilities.length).toBeGreaterThan(0);
    for (const name of consent.offeredCapabilities)
      expect(capabilityTier(name as Capability), name).toBe("workspace");
    const admin = await offered(w, w.admin.cookie);
    // The member holds strictly less than the instance administrator.
    expect(admin.offeredCapabilities.length).toBeGreaterThan(
      consent.offeredCapabilities.length,
    );
    const missing = admin.offeredCapabilities.filter(
      (name) => !consent.offeredCapabilities.includes(name),
    );
    expect(missing.length).toBeGreaterThan(0);
    expect(consent.offeredCapabilities).not.toContain(missing[0]);
    expect(consent.writeRequiresStepUp).toBe(true);
  });

  it("a viewer is offered no write capability", async () => {
    const consent = await offered(w, w.viewer.cookie);
    expect(split(consent.offeredCapabilities).writes).toEqual([]);
    expect(consent.writeRequiresStepUp).toBe(false);
  });

  it("the default is the read set the person holds", async () => {
    const consent = await offered(w, w.member.cookie);
    expect(consent.defaultCapabilities).toEqual(
      split(consent.offeredCapabilities).reads,
    );
    expect(CAPABILITY_NAMES.length).toBeGreaterThan(0);
  });

  it("is refused without a session", async () => {
    const { id } = await startRequest(w.client.id);
    const response = await w.app.request(`/api/oauth/consent/${id}`, {
      headers: { host: HOST },
    });
    expect(response.status).toBe(401);
  });

  it("sits under the 64 KiB OAuth body limit", () => {
    expect(apiBodyLimitFor("POST", "/api/oauth/consent/x")).toBe(64 * 1024);
  });

  it("is never framed and never cached", async () => {
    // The consent page is an SPA document, which already gets `frame-ancestors 'none'` from the
    // global CSP; the API answers carry the baseline `X-Frame-Options: DENY`.
    const { id } = await startRequest(w.client.id);
    const response = await getConsent(w.app, w.member.cookie, id);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("mcp oauth consent: switching account (RF1)", () => {
  it("a second account on the same request is refused and the first can still approve", async () => {
    const { id } = await startRequest(w.client.id);
    expect((await getConsent(w.app, w.member.cookie, id)).status).toBe(200);
    expect((await getConsent(w.app, w.viewer.cookie, id)).status).toBe(403);
    const other = await decide(w.app, w.viewer.cookie, id, {
      decision: "approve",
      capabilities: ["work_item:read"],
    });
    expect(other.status).toBe(403);
    expect(await codeRows()).toBe(0);
    const reads = split(
      (await offered(w, w.member.cookie)).offeredCapabilities,
    ).reads;
    const own = await decide(w.app, w.member.cookie, id, {
      decision: "approve",
      capabilities: reads,
    });
    expect(own.status).toBe(200);
  });
});

describe("mcp oauth consent: approving", () => {
  it("POST without a CSRF token is refused", async () => {
    const { id } = await startRequest(w.client.id);
    const response = await w.app.request(`/api/oauth/consent/${id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: w.member.cookie,
        host: HOST,
        origin: getConfiguredAgentOrigin(),
      },
      body: JSON.stringify({ decision: "deny", capabilities: [] }),
    });
    expect(response.status).toBe(403);
  });

  it("a read approval issues a code the token endpoint exchanges", async () => {
    const { id, verifier } = await startRequest(w.client.id);
    const reads = split(
      (await offered(w, w.member.cookie)).offeredCapabilities,
    ).reads;
    const response = await decide(w.app, w.member.cookie, id, {
      decision: "approve",
      capabilities: reads,
    });
    expect(response.status).toBe(200);
    const { redirectTo } = (await response.json()) as { redirectTo: string };
    const target = new URL(redirectTo);
    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT_URI);
    expect(target.searchParams.get("state")).toBe("st-1");
    const token = await postForm(w.app, "/api/oauth/token", {
      grant_type: "authorization_code",
      code: target.searchParams.get("code") ?? "",
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: w.client.id,
    });
    expect(token.status).toBe(200);
  });

  it("a request can be approved only once", async () => {
    const { id } = await startRequest(w.client.id);
    const reads = split(
      (await offered(w, w.member.cookie)).offeredCapabilities,
    ).reads;
    const body = { decision: "approve", capabilities: reads };
    expect((await decide(w.app, w.member.cookie, id, body)).status).toBe(200);
    expect((await decide(w.app, w.member.cookie, id, body)).status).toBe(404);
  });

  it("refuses a capability the person does not hold, and an instance-tier one", async () => {
    const admin = await offered(w, w.admin.cookie);
    const member = await offered(w, w.member.cookie);
    const beyond = admin.offeredCapabilities.find(
      (name) => !member.offeredCapabilities.includes(name),
    ) as string;
    const instance = CAPABILITY_NAMES.find(
      (name) => capabilityTier(name) === "instance",
    ) as string;
    for (const capabilities of [[beyond], [instance], []]) {
      const { id } = await startRequest(w.client.id);
      const response = await decide(w.app, w.member.cookie, id, {
        decision: "approve",
        capabilities,
      });
      expect([400, 403], capabilities.join()).toContain(response.status);
    }
    expect(await codeRows()).toBe(0);
  });

  it("a viewer cannot consent to write capabilities, even with a step-up attempt", async () => {
    const member = await offered(w, w.member.cookie);
    const { writes } = split(member.offeredCapabilities);
    const { id } = await startRequest(w.client.id);
    const response = await decide(w.app, w.viewer.cookie, id, {
      decision: "approve",
      capabilities: writes,
    });
    expect(response.status).toBe(403);
    // No proof can be minted for a set the viewer does not hold.
    const proof = await mintStepUpToken(w.app, w.viewer.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: writes,
    });
    expect(proof).toBeNull();
    expect(await codeRows()).toBe(0);
  });

  it("Idempotency-Key is not accepted on the code-bearing response", async () => {
    const { id } = await startRequest(w.client.id);
    const response = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "deny", capabilities: [] },
      { "idempotency-key": "k-1" },
    );
    expect(response.status).toBe(400);
  });
});

describe("mcp oauth consent: write grants need a bound, one-use step-up", () => {
  async function memberSets() {
    const all = (await offered(w, w.member.cookie)).offeredCapabilities;
    const { reads, writes } = split(all);
    return { all, reads, writes };
  }

  it("write without a step-up is refused", async () => {
    const { all } = await memberSets();
    const { id } = await startRequest(w.client.id);
    const response = await decide(w.app, w.member.cookie, id, {
      decision: "approve",
      capabilities: all,
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("step_up_required");
    expect(await codeRows()).toBe(0);
  });

  it("a valid step-up issues a code and records a used step-up for this client and set", async () => {
    const { all } = await memberSets();
    const { id } = await startRequest(w.client.id);
    const proof = await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: all,
    });
    expect(proof).not.toBeNull();
    const response = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "approve", capabilities: [...all].reverse() },
      { [STEP_UP_TOKEN_HEADER]: proof as string },
    );
    expect(response.status).toBe(200);
    const [row] = await db.select().from(schema.oauthStepUpTable);
    expect(row?.clientId).toBe(w.client.id);
    expect(row?.usedAt).not.toBeNull();
    expect(await codeRows()).toBe(1);
  });

  it("a step-up is single use", async () => {
    const { all } = await memberSets();
    const proof = (await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: all,
    })) as string;
    const first = await startRequest(w.client.id);
    const second = await startRequest(w.client.id);
    const body = { decision: "approve", capabilities: all };
    const headers = { [STEP_UP_TOKEN_HEADER]: proof };
    expect(
      (await decide(w.app, w.member.cookie, first.id, body, headers)).status,
    ).toBe(200);
    const reuse = await decide(
      w.app,
      w.member.cookie,
      second.id,
      body,
      headers,
    );
    expect(reuse.status).toBe(403);
    expect(await reuse.text()).toContain("step_up_unavailable");
    expect(await codeRows()).toBe(1);
  });

  it("a step-up for client A is refused for client B", async () => {
    const { all } = await memberSets();
    const proof = (await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: all,
    })) as string;
    const { id } = await startRequest(w.otherClient.id);
    const response = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "approve", capabilities: all },
      { [STEP_UP_TOKEN_HEADER]: proof },
    );
    expect(response.status).toBe(403);
    expect(await codeRows()).toBe(0);
  });

  it("a step-up for capability set X is refused for set Y", async () => {
    const { all, writes } = await memberSets();
    const narrower = all.filter((name) => name !== writes[0]);
    expect(narrower.length).toBeGreaterThan(0);
    const proof = (await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: narrower,
    })) as string;
    const { id } = await startRequest(w.client.id);
    const response = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "approve", capabilities: all },
      { [STEP_UP_TOKEN_HEADER]: proof },
    );
    expect(response.status).toBe(403);
    expect(await codeRows()).toBe(0);
  });

  it("a failed approval does not burn the proof", async () => {
    const { all } = await memberSets();
    const proof = (await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: all,
    })) as string;
    const headers = { [STEP_UP_TOKEN_HEADER]: proof };
    const stale = await startRequest(w.client.id);
    await decide(w.app, w.member.cookie, stale.id, {
      decision: "deny",
      capabilities: [],
    });
    // The consumed request is refused before the proof is spent...
    const refused = await decide(
      w.app,
      w.member.cookie,
      stale.id,
      { decision: "approve", capabilities: all },
      headers,
    );
    expect(refused.status).toBe(404);
    // ...so the same proof still works on a live request.
    const live = await startRequest(w.client.id);
    const ok = await decide(
      w.app,
      w.member.cookie,
      live.id,
      { decision: "approve", capabilities: all },
      headers,
    );
    expect(ok.status).toBe(200);
  });
});

describe("mcp oauth consent: deny, remote off, logout", () => {
  it("a client disabled after authorize gets no code, and the proof is not burned", async () => {
    const all = (await offered(w, w.member.cookie)).offeredCapabilities;
    const proof = (await mintStepUpToken(w.app, w.member.cookie, OPERATION, {
      clientId: w.client.id,
      capabilities: all,
    })) as string;
    const { id } = await startRequest(w.client.id);
    await db
      .update(schema.oauthClientTable)
      .set({ enabled: false })
      .where(eq(schema.oauthClientTable.id, w.client.id));
    const approve = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "approve", capabilities: all },
      { [STEP_UP_TOKEN_HEADER]: proof },
    );
    expect(approve.status).toBe(404);
    const deny = await decide(w.app, w.member.cookie, id, {
      decision: "deny",
      capabilities: [],
    });
    expect(deny.status).toBe(404);
    expect(await codeRows()).toBe(0);
    // Re-enabled, the same request and the same proof still work.
    await db
      .update(schema.oauthClientTable)
      .set({ enabled: true })
      .where(eq(schema.oauthClientTable.id, w.client.id));
    const ok = await decide(
      w.app,
      w.member.cookie,
      id,
      { decision: "approve", capabilities: all },
      { [STEP_UP_TOKEN_HEADER]: proof },
    );
    expect(ok.status).toBe(200);
  });

  it("issueAuthCode refuses a client disabled after the route check", async () => {
    const { defaultCapabilities } = await offered(w, w.member.cookie);
    const { id } = await startRequest(w.client.id);
    // Opening the screen binds the request to this account.
    expect((await getConsent(w.app, w.member.cookie, id)).status).toBe(200);
    await db
      .update(schema.oauthClientTable)
      .set({ enabled: false })
      .where(eq(schema.oauthClientTable.id, w.client.id));
    await expect(
      issueAuthCode({
        requestId: id,
        userId: w.member.user.id,
        capabilities: defaultCapabilities,
        stepUpId: null,
      }),
    ).rejects.toMatchObject({ error: "access_denied" });
    expect(await codeRows()).toBe(0);
  });

  it("deny redirects with access_denied, audits and consumes the request", async () => {
    const { id } = await startRequest(w.client.id);
    const response = await decide(w.app, w.member.cookie, id, {
      decision: "deny",
      capabilities: [],
    });
    expect(response.status).toBe(200);
    const { redirectTo } = (await response.json()) as { redirectTo: string };
    const target = new URL(redirectTo);
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.get("state")).toBe("st-1");
    expect(target.searchParams.get("code")).toBeNull();
    const audit = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "mcp_oauth.authorize_denied"));
    expect(audit).toHaveLength(1);
    expect((await getConsent(w.app, w.member.cookie, id)).status).toBe(404);
  });

  it("answers 404 for a signed-in person while remote MCP is off", async () => {
    const { id } = await startRequest(w.client.id);
    await db
      .update(schema.instanceSettingTable)
      .set({ mcpRemoteEnabled: false });
    expect((await getConsent(w.app, w.member.cookie, id)).status).toBe(404);
    const post = await decide(w.app, w.member.cookie, id, {
      decision: "deny",
      capabilities: [],
    });
    expect(post.status).toBe(404);
  });

  it("ordinary sign-out keeps the grant and its refresh token", async () => {
    const { id, verifier } = await startRequest(w.client.id);
    const reads = split(
      (await offered(w, w.member.cookie)).offeredCapabilities,
    ).reads;
    const approved = await decide(w.app, w.member.cookie, id, {
      decision: "approve",
      capabilities: reads,
    });
    const code = new URL(
      ((await approved.json()) as { redirectTo: string }).redirectTo,
    ).searchParams.get("code");
    const token = await postForm(w.app, "/api/oauth/token", {
      grant_type: "authorization_code",
      code: code ?? "",
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: w.client.id,
    });
    const { refresh_token } = (await token.json()) as {
      refresh_token: string;
    };
    const signOut = await csrfRequest(
      w.app,
      "/api/auth/sign-out",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: w.member.cookie,
        },
        body: "{}",
      },
      w.member.cookie,
    );
    expect(signOut.status).toBeLessThan(400);
    const [grant] = await db.select().from(schema.oauthGrantTable);
    expect(grant?.revokedAt).toBeNull();
    const refreshed = await postForm(w.app, "/api/oauth/token", {
      grant_type: "refresh_token",
      refresh_token,
      client_id: w.client.id,
    });
    expect(refreshed.status).toBe(200);
  });
});
