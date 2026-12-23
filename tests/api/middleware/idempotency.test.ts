import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it } from "vitest";
import { IMPORT_SOURCE_BODY_LIMIT_BYTES } from "../../../apps/api/src/imports/engine/body-limit";
import { markMcpTransport } from "../../../apps/api/src/mcp-oauth/transport-principal";
import {
  createMemoryIdempotencyStore,
  IDEMPOTENCY_RESPONSE_TTL_MS,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
  idempotencyPreconditionFingerprint,
  idempotencyRequestHash,
  isIfMatchFingerprintedRoute,
  isNonReplayablePostRoute,
  isReadOnlyPostRoute,
  isSecretBearingRoute,
} from "../../../apps/api/src/middleware/idempotency";
import { installStrictPolicyRegistration } from "../../../apps/api/src/permissions/strict-route-registration";

type Vars = {
  userId: string;
  apiKey?: { id: string; isMcp?: boolean; service?: unknown };
};

let clock = 0;
let store: ReturnType<typeof createMemoryIdempotencyStore>;
let calls = 0;
let nextStatus: 202 | 409 = 202;
let gate: Promise<void> | undefined;

function app() {
  const router = new Hono<{ Variables: Vars }>();
  router.use("*", async (c, next) => {
    c.set("userId", c.req.header("x-test-user") ?? "user-1");
    const key = c.req.header("x-test-key");
    if (key) c.set("apiKey", { id: key });
    await next();
  });
  const handler = async (c: import("hono").Context) => {
    calls += 1;
    if (gate) await gate;
    if (nextStatus === 409)
      return c.json({ message: "pending_approval: pa-existing" }, 409);
    return c.json(
      {
        pendingActionId: `pa-${calls}`,
        action: "delete",
        confirmation: "click",
      },
      202,
    );
  };
  const idempotency = idempotencyKeyMiddleware({ store });
  router.delete("/api/work-items/:key", idempotency, handler);
  router.post("/api/work-items/bulk-delete", idempotency, handler);
  return router;
}

function del(path: string, headers: Record<string, string> = {}) {
  return app().request(path, { method: "DELETE", headers });
}

beforeEach(() => {
  clock = 1_000_000;
  store = createMemoryIdempotencyStore(() => clock);
  calls = 0;
  nextStatus = 202;
  gate = undefined;
});

describe("If-Match idempotency fingerprints", () => {
  const base = {
    method: "PATCH",
    path: "/api/service-calendars/cal-1",
    search: "",
    body: new TextEncoder().encode("{}"),
  };
  it("distinguishes revisions, absence and legacy hashes", () => {
    const first = idempotencyRequestHash({
      ...base,
      precondition: 'if-match:version:"1"',
    });
    const second = idempotencyRequestHash({
      ...base,
      precondition: 'if-match:version:"2"',
    });
    const absent = idempotencyRequestHash({
      ...base,
      precondition: "if-match:absent",
    });
    const legacy = idempotencyRequestHash(base);
    expect(new Set([first, second, absent, legacy]).size).toBe(4);
    expect(
      idempotencyPreconditionFingerprint("PATCH", base.path, undefined),
    ).toBe("if-match:absent");
    expect(idempotencyPreconditionFingerprint("PATCH", base.path, '"1"')).toBe(
      'if-match:version:"1"',
    );
    expect(
      idempotencyPreconditionFingerprint("PATCH", base.path, '"2147483648"'),
    ).toBe('if-match:invalid:"2147483648"');
    expect(
      isIfMatchFingerprintedRoute("POST", "/api/sla-policies/sla-1/publish"),
    ).toBe(true);
    expect(
      idempotencyPreconditionFingerprint("POST", "/api/other/1", undefined),
    ).toBeUndefined();
  });

  it.each([
    ["PATCH", "/api/service-calendars/:id"],
    ["PATCH", "/api/sla-policies/:id"],
    ["POST", "/api/sla-policies/:id/publish"],
  ])("binds %s %s to If-Match", async (method, route) => {
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", (c, next) => {
      c.set("userId", "user-1");
      return next();
    });
    r.on(method as "PATCH", route, idempotencyKeyMiddleware({ store }), (c) => {
      calls += 1;
      return c.json({ version: calls }, 200);
    });
    const path = route.replace(":id", "target-1");
    const request = (ifMatch?: string) =>
      r.request(path, {
        method,
        headers: {
          "Idempotency-Key": "revision-key",
          ...(ifMatch === undefined ? {} : { "If-Match": ifMatch }),
        },
      });
    expect((await request('"1"')).status).toBe(200);
    const same = await request('"1"');
    expect(same.status).toBe(200);
    expect(same.headers.get("idempotent-replayed")).toBe("true");
    const changed = await request('"2"');
    expect(changed.status).toBe(422);
    expect(await changed.text()).toContain("idempotency_key_reused");
    const omitted = await request();
    expect(omitted.status).toBe(422);
    expect(await omitted.text()).toContain("idempotency_key_reused");
  });
  it("rejects absent-to-present and legacy pre-rollout hashes", async () => {
    const path = "/api/service-calendars/cal-legacy";
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", (c, next) => {
      c.set("userId", "user-1");
      return next();
    });
    r.patch(path, idempotencyKeyMiddleware({ store }), (c) =>
      c.json({ ok: true }, 200),
    );
    const legacyHash = idempotencyRequestHash({
      method: "PATCH",
      path,
      search: "",
      body: new Uint8Array(),
    });
    await store.reserve({
      actorType: "user",
      actorId: "user-1",
      key: "legacy-key",
      token: "legacy-token",
      route: "PATCH /api/service-calendars/:id",
      requestHash: legacyHash,
      leaseMs: 60_000,
    });
    await store.complete({
      actorType: "user",
      actorId: "user-1",
      key: "legacy-key",
      token: "legacy-token",
      status: 200,
      body: '{"ok":true}',
      ttlMs: 60_000,
    });
    const legacyHeaders: Array<Record<string, string>> = [
      { "Idempotency-Key": "legacy-key" },
      { "Idempotency-Key": "legacy-key", "If-Match": '"1"' },
    ];
    for (const headers of legacyHeaders) {
      const response = await r.request(path, { method: "PATCH", headers });
      expect(response.status).toBe(422);
      expect(await response.text()).toContain("idempotency_key_reused");
    }
  });

  it("rejects a supplied revision after an omitted revision", async () => {
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", (c, next) => {
      c.set("userId", "user-1");
      return next();
    });
    r.patch("/api/sla-policies/:id", idempotencyKeyMiddleware({ store }), (c) =>
      c.json({ ok: true }, 200),
    );
    const first = await r.request("/api/sla-policies/sla-1", {
      method: "PATCH",
      headers: { "Idempotency-Key": "absent-first" },
    });
    const second = await r.request("/api/sla-policies/sla-1", {
      method: "PATCH",
      headers: { "Idempotency-Key": "absent-first", "If-Match": '"1"' },
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(422);
  });
});

describe("Idempotency-Key middleware for 202 pending-action requests", () => {
  it("passes requests without the header straight through", async () => {
    const first = await del("/api/work-items/SUP-1");
    const second = await del("/api/work-items/SUP-1");
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(calls).toBe(2);
    expect(store.size()).toBe(0);
  });

  it("replays the stored 202 for the same key and request without reaching the handler", async () => {
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    r.delete(
      "/api/work-items/:key",
      idempotencyKeyMiddleware({ store }),
      async (c) => {
        calls += 1;
        return c.json({ pendingActionId: `pa-${calls}` }, 202);
      },
    );
    const headers = { "Idempotency-Key": "retry-1" };
    const first = await r.request("/api/work-items/SUP-1", {
      method: "DELETE",
      headers,
    });
    const second = await r.request("/api/work-items/SUP-1", {
      method: "DELETE",
      headers,
    });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual(await first.json());
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(calls).toBe(1);
  });

  it("never stores read-style POSTs, so a repeat runs the handler and its reach checks again", async () => {
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    r.post(
      "/api/reports/custom/preview",
      idempotencyKeyMiddleware({ store }),
      async (c) => {
        calls += 1;
        return c.json({ rows: calls }, 200);
      },
    );
    const init = {
      method: "POST",
      headers: {
        "Idempotency-Key": "preview-1",
        "content-type": "application/json",
      },
      body: "{}",
    };
    const first = await r.request("/api/reports/custom/preview", init);
    const second = await r.request("/api/reports/custom/preview", init);
    expect(first.status).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(calls).toBe(2);
    expect(store.size()).toBe(0);
  });

  it("never replays an excluded POST, even a response stored before the rule", async () => {
    const EXCLUDED_NON_REPLAYABLE_POSTS = [
      "/api/reports/custom/items",
      "/api/views/v1/run",
      "/api/instance/audit/export",
      "/api/reports/custom/export",
      "/api/reports/sla/export",
      "/api/dashboards/d1/widgets/w1/export",
      "/api/imports/i1/reconciliation",
      "/api/imports/i1/dry-run",
      "/api/workflows/w1/versions/2/publish?dryRun=true",
      "/api/me/identity-links/intents/intent_1/confirm",
      "/api/instance/storage/test",
      "/api/instance/storage/s3-draft/test",
      "/api/instance/notification-providers/email/test",
      "/api/webhooks/wh_1/test",
      "/api/instance/deliveries/evt_1/requeue",
      "/api/webhooks/deliveries/dlv_1/redeliver",
    ];
    const stale: IdempotencyStore = {
      reserve: async () => ({
        kind: "replay",
        status: 200,
        body: '{"rows":"stale"}',
      }),
      complete: async () => undefined,
      release: async () => undefined,
    };
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    for (const path of EXCLUDED_NON_REPLAYABLE_POSTS)
      r.post(
        new URL(path, "http://test").pathname,
        idempotencyKeyMiddleware({ store: stale }),
        (c) => c.json({ rows: "fresh" }, 200),
      );
    for (const path of EXCLUDED_NON_REPLAYABLE_POSTS) {
      const res = await r.request(path, {
        method: "POST",
        headers: {
          "Idempotency-Key": "k-1",
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(await res.json(), path).toEqual({ rows: "fresh" });
    }
  });

  it("matches probe and action exclusions exactly without treating them as read-only", () => {
    const nonReplayable = [
      "/api/me/identity-links/intents/intent_1/confirm",
      "/api/instance/storage/test",
      "/api/instance/storage/s3-draft/test",
      "/api/instance/notification-providers/email/test",
      "/api/webhooks/wh_1/test",
      "/api/instance/deliveries/evt_1/requeue",
      "/api/webhooks/deliveries/dlv_1/redeliver",
    ];
    for (const path of nonReplayable) {
      expect(isNonReplayablePostRoute(path), path).toBe(true);
      expect(isReadOnlyPostRoute(path), path).toBe(false);
    }

    const siblings = [
      "/api/me/identity-links/intents/intent_1",
      "/api/me/identity-links/intents/intent_1/confirm/extra",
      "/api/me/identity-links/intents/confirm",
      "/api/instance/storage",
      "/api/instance/storage/usage",
      "/api/instance/storage/test/",
      "/api/instance/storage/s3-draft",
      "/api/instance/storage/s3-draft/test/extra",
      "/api/instance/notification-providers/email",
      "/api/webhooks",
      "/api/webhooks/wh_1",
      "/api/webhooks/wh_1/rotate-secret",
      "/api/webhooks/wh_1/deliveries",
      "/api/webhooks/deliveries",
      "/api/webhooks/deliveries/dlv_1",
      "/api/instance/deliveries",
      "/api/instance/deliveries/evt_1",
    ];
    for (const path of siblings)
      expect(isNonReplayablePostRoute(path), path).toBe(false);
  });

  it("rejects the same key reused for a different request with 422", async () => {
    const headers = { "Idempotency-Key": "retry-2" };
    expect((await del("/api/work-items/SUP-1", headers)).status).toBe(202);
    const reused = await del("/api/work-items/SUP-2", headers);
    expect(reused.status).toBe(422);
    expect(await reused.text()).toContain("idempotency_key_reused");
    expect(calls).toBe(1);
  });

  it("rejects the same key with a different body with 422", async () => {
    const send = (body: string) =>
      app().request("/api/work-items/bulk-delete", {
        method: "POST",
        headers: {
          "Idempotency-Key": "bulk-1",
          "content-type": "application/json",
        },
        body,
      });
    expect((await send('{"keys":["SUP-1"]}')).status).toBe(202);
    expect((await send('{"keys":["SUP-1"]}')).status).toBe(202);
    expect((await send('{"keys":["SUP-2"]}')).status).toBe(422);
    expect(calls).toBe(1);
  });

  it("scopes keys per actor so one caller never replays another's response", async () => {
    const key = { "Idempotency-Key": "shared" };
    await del("/api/work-items/SUP-1", { ...key, "x-test-user": "user-1" });
    const other = await del("/api/work-items/SUP-1", {
      ...key,
      "x-test-user": "user-2",
    });
    const viaApiKey = await del("/api/work-items/SUP-1", {
      ...key,
      "x-test-user": "user-1",
      "x-test-key": "key-1",
    });
    expect(other.headers.get("idempotent-replayed")).toBeNull();
    expect(viaApiKey.headers.get("idempotent-replayed")).toBeNull();
    expect(calls).toBe(3);
  });

  it("answers 409 for a duplicate that arrives while the first is in flight", async () => {
    let open: () => void = () => {};
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const headers = { "Idempotency-Key": "concurrent" };
    const first = del("/api/work-items/SUP-1", headers);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const duplicate = await del("/api/work-items/SUP-1", headers);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.text()).toContain("idempotency_key_in_flight");
    open();
    expect((await first).status).toBe(202);
    expect(calls).toBe(1);
  });

  it("releases the key when the request did not succeed, so a retry runs again", async () => {
    nextStatus = 409;
    const headers = { "Idempotency-Key": "after-conflict" };
    expect((await del("/api/work-items/SUP-1", headers)).status).toBe(409);
    expect(store.size()).toBe(0);
    nextStatus = 202;
    const retry = await del("/api/work-items/SUP-1", headers);
    expect(retry.status).toBe(202);
    expect(retry.headers.get("idempotent-replayed")).toBeNull();
    expect(calls).toBe(2);
  });

  it("forgets a stored response after 24 hours", async () => {
    const headers = { "Idempotency-Key": "day-old" };
    await del("/api/work-items/SUP-1", headers);
    clock += IDEMPOTENCY_RESPONSE_TTL_MS - 1;
    expect(
      (await del("/api/work-items/SUP-1", headers)).headers.get(
        "idempotent-replayed",
      ),
    ).toBe("true");
    clock += 1;
    const fresh = await del("/api/work-items/SUP-1", headers);
    expect(fresh.headers.get("idempotent-replayed")).toBeNull();
    expect(calls).toBe(2);
  });

  it.each(["", "has space", "x".repeat(256), "naïve"])(
    "rejects a malformed key %#",
    async (key) => {
      const response = await del("/api/work-items/SUP-1", {
        "Idempotency-Key": key,
      });
      expect(response.status).toBe(400);
      expect(calls).toBe(0);
    },
  );

  it("hashes method, path, query and body", () => {
    const base = {
      method: "DELETE",
      path: "/api/work-items/SUP-1",
      search: "",
      body: new Uint8Array(),
    };
    const hash = idempotencyRequestHash(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(idempotencyRequestHash({ ...base, method: "delete" })).toBe(hash);
    expect(idempotencyRequestHash({ ...base, search: "?force=1" })).not.toBe(
      hash,
    );
    expect(
      idempotencyRequestHash({ ...base, body: new Uint8Array([1]) }),
    ).not.toBe(hash);
  });
});

describe("remote invitation receipts", () => {
  const path = "/api/workspace/ws-1/invitations";
  const receipt = {
    email: "new@example.test",
    role: "member",
    status: "pending",
    delivered: true,
  };
  function remoteApp(responseBody: Record<string, unknown> = receipt) {
    const r = new Hono<{ Variables: Vars }>();
    r.use("*", async (c, next) => {
      c.set("apiKey", { id: "mcp-key", isMcp: true });
      await next();
    });
    r.post(path, idempotencyKeyMiddleware({ store }), (c) => {
      calls += 1;
      return c.json(responseBody, 201);
    });
    r.post(
      "/api/workspace/ws-1/invitations/inv-1/copy-link",
      idempotencyKeyMiddleware({ store }),
      (c) => {
        calls += 1;
        return c.json({ link: "secret" }, 200);
      },
    );
    return r;
  }
  function request(
    r: Hono<{ Variables: Vars }>,
    target = path,
    key = "invite-key",
  ) {
    return r.fetch(
      new Request(`http://ticketing.localhost${target}`, {
        method: "POST",
        headers: {
          Host: "ticketing.localhost",
          "Idempotency-Key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "new@example.test", role: "member" }),
      }),
      markMcpTransport({
        keyId: "mcp-key",
        grantId: "grant",
        clientId: "client",
        clientIp: null,
      }),
    );
  }
  it("bypasses browser and copy-link requests, while the remote secret-free receipt replays", async () => {
    const r = remoteApp();
    const browser = new Hono<{ Variables: Vars }>();
    browser.post(path, idempotencyKeyMiddleware({ store }), (c) =>
      c.json({ id: "secret-id" }, 200),
    );
    const browserResponse = await browser.request(path, {
      method: "POST",
      headers: { "Idempotency-Key": "browser-key" },
    });
    expect(browserResponse.status).toBe(200);
    expect(store.size()).toBe(0);
    const first = await request(
      r,
      "/api/workspace/ws-1/invitations/inv-1/copy-link",
      "copy-key",
    );
    expect(first.status).toBe(200);
    expect(store.size()).toBe(0);
    const created = await request(r);
    const replay = await request(r);
    expect(created.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(store.size()).toBe(1);
  });
  it("refuses concurrent, changed-payload and secret-bearing remote receipts", async () => {
    let unblock!: () => void;
    gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const r = remoteApp();
    const firstPromise = request(r);
    await Promise.resolve();
    const concurrent = await request(r);
    expect(concurrent.status).toBe(409);
    expect(await concurrent.text()).toContain("idempotency_key_in_flight");
    unblock();
    await firstPromise;
    const mismatch = await r.fetch(
      new Request(`http://ticketing.localhost${path}`, {
        method: "POST",
        headers: {
          Host: "ticketing.localhost",
          "Idempotency-Key": "invite-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "other@example.test", role: "member" }),
      }),
      markMcpTransport({
        keyId: "mcp-key",
        grantId: "grant",
        clientId: "client",
        clientIp: null,
      }),
    );
    expect(mismatch.status).toBe(422);
    const withId = remoteApp({ ...receipt, id: "secret" });
    const rejected = await request(withId, path, "bad-receipt");
    expect(rejected.status).toBe(201);
    const withLink = remoteApp({ ...receipt, link: "secret" });
    await request(withLink, path, "bad-link-receipt");
    expect(store.size()).toBe(1);
  });
});

describe("Idempotency-Key stores every 2xx except secret-bearing routes", () => {
  function secretApp(path: string, status: 200 | 201) {
    const router = new Hono<{ Variables: Vars }>();
    router.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    let runs = 0;
    router.post(path, idempotencyKeyMiddleware({ store }), (c) => {
      runs += 1;
      return c.json({ value: `v-${runs}` }, status);
    });
    const send = () =>
      router.request(path, {
        method: "POST",
        headers: { "idempotency-key": "k-1" },
      });
    return { send, runs: () => runs };
  }

  it("replays a keyed POST create (201) instead of running it twice", async () => {
    const t = secretApp("/api/work-items/SUP-1/comments", 201);
    const first = await t.send();
    const second = await t.send();
    expect(await first.json()).toEqual({ value: "v-1" });
    expect(await second.json()).toEqual({ value: "v-1" });
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(t.runs()).toBe(1);
  });

  it.each([
    "/api/me/step-up/challenges",
    "/api/instance/identity-connections/c1/scim/rotate-token",
    "/api/instance/observability/metrics-token/rotate",
    "/api/work-items/SUP-1/attachments/presign",
    "/api/me/identity-links/conn_1/start",
    "/api/instance/users/user_1/impersonate",
    "/api/me/security/password",
  ])("never stores or replays %s; a keyed retry runs again", async (path) => {
    expect(isSecretBearingRoute(path)).toBe(true);
    const t = secretApp(path, 200);
    const first = await t.send();
    const second = await t.send();
    expect(await first.json()).toEqual({ value: "v-1" });
    expect(await second.json()).toEqual({ value: "v-2" });
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(t.runs()).toBe(2);
  });

  it("does not over-match identity, impersonation or password siblings", () => {
    const siblings = [
      "/api/me/identity-links",
      "/api/me/identity-links/intents/intent_1",
      "/api/me/identity-links/intents/intent_1/confirm",
      "/api/me/identity-links/conn_1/start/extra",
      "/api/me/security",
      "/api/me/security/password/change",
      "/api/instance/users/user_1",
      "/api/instance/users/user_1/reset-mfa",
      "/api/instance/users/user_1/impersonate/extra",
    ];
    for (const path of siblings)
      expect(isSecretBearingRoute(path), path).toBe(false);
  });
});

describe("Idempotency-Key body cap on routes that take a large body", () => {
  const LIMIT = IMPORT_SOURCE_BODY_LIMIT_BYTES;

  function bodyApp() {
    const router = new Hono<{ Variables: Vars }>();
    router.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    let runs = 0;
    const idempotency = idempotencyKeyMiddleware({ store });
    const handler = async (c: import("hono").Context) => {
      runs += 1;
      return c.json({ bytes: (await c.req.arrayBuffer()).byteLength }, 200);
    };
    router.post("/api/import-sources", idempotency, handler);
    router.post("/api/work-items/bulk", idempotency, handler);
    return { router, runs: () => runs };
  }

  /** A body of `total` bytes that records how much of it was actually pulled. */
  function stream(total: number) {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= total) return controller.close();
        const size = Math.min(chunk.length, total - sent);
        sent += size;
        controller.enqueue(chunk.subarray(0, size));
      },
    });
    return { body, pulled: () => sent };
  }

  it("refuses an oversize Content-Length with 413 before reading anything or taking the key", async () => {
    const t = bodyApp();
    const { body, pulled } = stream(LIMIT + 1);
    const response = await t.router.request(
      new Request("http://localhost/api/import-sources", {
        method: "POST",
        headers: {
          "idempotency-key": "k-big",
          "content-length": String(LIMIT + 1),
        },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      message: "Request body too large",
    });
    expect(t.runs()).toBe(0);
    // Only the stream's own eager first chunk: nothing was read on behalf of the middleware.
    expect(pulled()).toBeLessThanOrEqual(2 * 1024 * 1024);
    // The key was never reserved: the same key works for a legitimate body.
    const retry = await t.router.request(
      "http://localhost/api/import-sources",
      {
        method: "POST",
        headers: { "idempotency-key": "k-big" },
        body: "{}",
      },
    );
    expect(retry.status).toBe(200);
  });

  it("cuts off a body with no declared length as soon as it passes the cap", async () => {
    const t = bodyApp();
    const total = LIMIT * 4;
    const { body, pulled } = stream(total);
    const response = await t.router.request(
      new Request("http://localhost/api/import-sources", {
        method: "POST",
        headers: { "idempotency-key": "k-chunked" },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(t.runs()).toBe(0);
    // Read to just past the cap, never the whole 80 MiB.
    expect(pulled()).toBeLessThan(LIMIT + 4 * 1024 * 1024);
  });

  it("keeps full idempotency semantics for an in-limit body on the capped route", async () => {
    const t = bodyApp();
    const send = () =>
      t.router.request("http://localhost/api/import-sources", {
        method: "POST",
        headers: { "idempotency-key": "k-ok" },
        body: "x".repeat(1024),
      });
    const first = await send();
    const second = await send();
    expect(await first.json()).toEqual({ bytes: 1024 });
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(t.runs()).toBe(1);
  });

  it("replays a deferred response only after the route's authorization passed", async () => {
    const guarded = installStrictPolicyRegistration(
      new Hono<{ Variables: Vars }>(),
      // Stand-in for enforceRegisteredPolicy: refuses, else lets the terminal step continue.
      async (c: unknown, next) => {
        if ((c as Context).req.header("x-revoked"))
          throw new HTTPException(403);
        return next();
      },
    );
    guarded.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    guarded.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
    let runs = 0;
    guarded.post("/api/task-relation", async (c) => {
      runs += 1;
      return c.json({ rows: runs });
    });
    const send = (headers: Record<string, string> = {}) =>
      guarded.request("/api/task-relation", {
        method: "POST",
        headers: { "Idempotency-Key": "k-1", ...headers },
        body: "{}",
      });
    expect((await send()).status).toBe(200);
    const replay = await send();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ rows: 1 });
    const denied = await send({ "x-revoked": "1" });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("idempotent-replayed")).toBeNull();
    expect(runs).toBe(1);
  });

  it("does not cap any other route (unchanged behaviour)", async () => {
    const t = bodyApp();
    const response = await t.router.request(
      "http://localhost/api/work-items/bulk",
      {
        method: "POST",
        headers: { "idempotency-key": "k-other" },
        body: "x".repeat(LIMIT + 1024),
      },
    );
    expect(response.status).toBe(200);
    expect(t.runs()).toBe(1);
  });

  it("excludes OAuth client creation and task image upload URLs from idempotency persistence", async () => {
    expect(isSecretBearingRoute("/api/instance/mcp/oauth-clients")).toBe(true);
    expect(isSecretBearingRoute("/api/instance/mcp/oauth-clients/123")).toBe(
      true,
    );
    expect(isSecretBearingRoute("/api/task/image-upload/abc123")).toBe(true);
    expect(isSecretBearingRoute("/api/me/security/password")).toBe(true);
    expect(isSecretBearingRoute("/api/me/security/password/extra")).toBe(false);
    expect(isSecretBearingRoute("/api/me/security")).toBe(false);

    const encodedRouter = new Hono<{ Variables: Vars }>();
    encodedRouter.use("*", async (c, next) => {
      c.set("userId", "user-1");
      await next();
    });
    encodedRouter.use("*", idempotencyKeyMiddleware({ store }));
    let calls = 0;
    encodedRouter.post("/api/instance/mcp/oauth-clients", (c) => {
      calls += 1;
      return c.json({ secret: `sec-${calls}` }, 201);
    });
    const send = () =>
      encodedRouter.request(
        "http://localhost/api/instance/mcp/%6fauth-clients",
        {
          method: "POST",
          headers: { "Idempotency-Key": "k-enc-1" },
        },
      );
    expect(await (await send()).json()).toEqual({ secret: "sec-1" });
    expect(await (await send()).json()).toEqual({ secret: "sec-2" });
    expect(store.size()).toBe(0);
  });
});
