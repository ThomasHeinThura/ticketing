import { createRequire } from "node:module";
import { like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { resetTestDatabase } from "./helpers/database";

const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const bcrypt = apiRequire("bcryptjs") as {
  hash(value: string, rounds: number): Promise<string>;
};
const AGENT_ORIGIN = "http://localhost:1337";
const PORTAL_ORIGIN = "http://portal.localhost:5174";

beforeEach(async () => {
  await resetTestDatabase();
  await db.insert(schema.instanceSettingTable).values({
    id: "singleton",
    setupCompletedAt: new Date(),
  });
});

async function createAgentSession(id: string) {
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id,
      name: "CSRF Agent",
      email: `${id}@example.test`,
      role: "admin",
    })
    .returning();
  if (!user) throw new Error("agent fixture was not created");
  await ensureStaffPersonForUser(user.id);
  const password = "csrf-fixture-password";
  await db.insert(schema.accountTable).values({
    id: `${id}-account`,
    accountId: user.id,
    providerId: "credential",
    userId: user.id,
    password: await bcrypt.hash(password, 4),
  });
  const app = createApp().app;
  const login = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: user.email, password }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-tdk_agent_session="))
    ?.split(";", 1)[0];
  expect(cookie).toBeDefined();
  return { app, cookie: cookie! };
}

describe("agent session CSRF boundary", () => {
  it("issues one token to concurrent first reads and reuses it, rejecting foreign issuer origins before setting cookies", async () => {
    const { app, cookie } = await createAgentSession("csrf-issuer-user");
    const issue = (headers: Record<string, string>) =>
      app.request("/api/me/csrf-token", { headers: { cookie, ...headers } });

    const actualNow = Date.now;
    const issueAtSkew = async (offset: number) => {
      vi.spyOn(Date, "now").mockImplementation(() => actualNow() + offset);
      try {
        return await issue({ origin: AGENT_ORIGIN });
      } finally {
        vi.restoreAllMocks();
      }
    };
    vi.spyOn(Date, "now").mockImplementation(() => actualNow() - 16_000);
    const coldResponses = await Promise.all(
      Array.from({ length: 6 }, () => issue({ origin: AGENT_ORIGIN })),
    );
    vi.restoreAllMocks();
    const [first, ...siblings] = coldResponses;
    if (!first) throw new Error("Missing first CSRF response");
    expect(first.status).toBe(200);
    const body = (await first.json()) as { token: string; expiresAt: string };
    expect(body.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT/u);
    const setCookie = first.headers
      .getSetCookie()
      .find((value) => value.startsWith("tdk_csrf_dev="));
    expect(setCookie).toBeDefined();
    expect(setCookie?.split(";", 1)[0]).toBe(`tdk_csrf_dev=${body.token}`);
    for (const sibling of siblings) {
      expect(sibling.status).toBe(200);
      expect(await sibling.json()).toEqual(body);
      expect(
        sibling.headers.getSetCookie().map((value) => value.split(";", 1)[0]),
      ).toContain(`tdk_csrf_dev=${body.token}`);
    }
    const ahead = await issueAtSkew(16_000);
    expect(ahead.status).toBe(200);
    const aheadBody = (await ahead.json()) as {
      token: string;
      expiresAt: string;
    };
    expect(aheadBody.token).toBe(body.token);
    expect(aheadBody.expiresAt).toBe(body.expiresAt);
    const cookieName = "tdk_csrf_dev";
    for (const response of [first, ahead]) {
      const cookie = response.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${cookieName}=`));
      expect(cookie?.split(";", 1)[0]).toBe(`${cookieName}=${body.token}`);
    }
    const claims = JSON.parse(
      Buffer.from(body.token.split(".")[0] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(claims).sort()).toEqual([
      "expiresAt",
      "issuedAt",
      "nonce",
      "origin",
      "sessionId",
      "version",
    ]);
    expect(claims.version).toBe(1);
    expect(claims.origin).toBe(AGENT_ORIGIN);
    expect(typeof claims.sessionId).toBe("string");
    expect(typeof claims.nonce).toBe("string");
    expect(typeof claims.issuedAt).toBe("number");
    expect(typeof claims.expiresAt).toBe("number");
    expect(new Date(claims.expiresAt as number).toISOString()).toBe(
      body.expiresAt,
    );
    expect((claims.expiresAt as number) - (claims.issuedAt as number)).toBe(
      10 * 60_000,
    );

    expect(setCookie).toMatch(/HttpOnly/u);
    expect(setCookie).toMatch(/SameSite=Strict/u);
    expect(setCookie).toMatch(/Path=\//u);
    expect(setCookie).not.toMatch(/Secure/u);

    const reused = await issue({
      origin: AGENT_ORIGIN,
      cookie: `${cookie}; ${setCookie!.split(";", 1)[0]}`,
    });
    expect(reused.status).toBe(200);
    expect(await reused.json()).toEqual(body);
    expect(reused.headers.getSetCookie()).toHaveLength(0);

    await db
      .update(schema.verificationTable)
      .set({
        value: sql`${Date.now() - 31_000} || '.' || right(value, 22)`,
      })
      .where(
        like(schema.verificationTable.identifier, "taskdesk:csrf-issue:%"),
      );
    const renewed = await issue({ origin: AGENT_ORIGIN });
    expect(renewed.status).toBe(200);
    const renewedBody = await renewed.json();
    expect(renewedBody).not.toEqual(body);
    await db
      .update(schema.verificationTable)
      .set({ expiresAt: new Date(0) })
      .where(
        like(schema.verificationTable.identifier, "taskdesk:csrf-issue:%"),
      );
    const physicallyExpired = await issue({ origin: AGENT_ORIGIN });
    expect(physicallyExpired.status).toBe(200);
    expect(await physicallyExpired.json()).not.toEqual(renewedBody);

    const blocked = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE "verification" IN ACCESS EXCLUSIVE MODE`);
      return issue({ origin: AGENT_ORIGIN });
    });
    expect(blocked.status).toBe(503);
    expect(blocked.headers.getSetCookie()).toHaveLength(0);
    await db.execute(sql`SELECT 1`);
    const recovered = await issue({ origin: AGENT_ORIGIN });
    expect(recovered.status).toBe(200);

    const refererFallback = await issue({
      referer: `${AGENT_ORIGIN}/dashboard`,
    });
    expect(refererFallback.status).toBe(200);
    const fetchMetadataFallback = await issue({
      "sec-fetch-site": "same-origin",
    });
    expect(fetchMetadataFallback.status).toBe(200);

    const deniedOrigins: Record<string, string>[] = [
      { origin: PORTAL_ORIGIN },
      { origin: "null" },
      { referer: `${PORTAL_ORIGIN}/settings` },
    ];
    for (const headers of deniedOrigins) {
      const denied = await issue(headers);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ message: "csrf_origin_invalid" });
      expect(denied.headers.getSetCookie()).toHaveLength(0);
    }
  });

  it("requires a session-bound double-submit token before unsafe custom API handlers", async () => {
    const first = await createAgentSession("csrf-mutation-user-a");
    const second = await createAgentSession("csrf-mutation-user-b");
    const tokenResponse = await first.app.request("/api/me/csrf-token", {
      headers: { cookie: first.cookie, origin: AGENT_ORIGIN },
    });
    const { token } = (await tokenResponse.json()) as { token: string };
    const csrfCookie = tokenResponse.headers
      .getSetCookie()
      .find((value) => value.startsWith("tdk_csrf_dev="))
      ?.split(";", 1)[0];
    expect(csrfCookie).toBeDefined();

    const post = (headers: Record<string, string>) =>
      first.app.request("/api/me/step-up/challenges", {
        method: "POST",
        headers: {
          cookie: first.cookie,
          origin: AGENT_ORIGIN,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          kind: "operation",
          operation: "metrics_token_rotate",
          version: 1,
        }),
      });
    const missing = await post({});
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ message: "csrf_token_missing" });
    const refererOnly = await first.app.request("/api/me/step-up/challenges", {
      method: "POST",
      headers: {
        cookie: first.cookie,
        referer: `${AGENT_ORIGIN}/god-mode/observability`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "operation",
        operation: "metrics_token_rotate",
        version: 1,
      }),
    });
    expect(refererOnly.status).toBe(403);
    expect(await refererOnly.json()).toEqual({ message: "csrf_token_missing" });
    const mismatch = await post({
      "x-taskdesk-csrf": `${token}x`,
      cookie: `${first.cookie}; ${csrfCookie}`,
    });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toEqual({ message: "csrf_token_mismatch" });
    const invalid = await first.app.request("/api/me/step-up/challenges", {
      method: "POST",
      headers: {
        cookie: `${second.cookie}; ${csrfCookie}`,
        origin: AGENT_ORIGIN,
        "x-taskdesk-csrf": token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "operation",
        operation: "metrics_token_rotate",
        version: 1,
      }),
    });
    expect(invalid.status).toBe(403);
    expect(await invalid.json()).toEqual({ message: "csrf_token_invalid" });
    const foreign = await post({ origin: PORTAL_ORIGIN });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ message: "csrf_origin_invalid" });
  });
});
