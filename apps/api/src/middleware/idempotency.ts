import { createHash, randomUUID } from "node:crypto";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { isRemoteMcpOAuthRequest } from "../utils/require-session-only";
import { idempotencyBodyLimit } from "./body-limits";

/**
 * `Idempotency-Key` handling for unsafe requests (api-design.md "Idempotency";
 * safety-and-runtime.md PA-4 "The retry rule, stated once").
 *
 * The middleware runs **before** the pending-action layer: a keyed retry of a `DELETE`
 * that already produced its `202` replays the stored response and reaches nothing further,
 * so it creates no second pending action. An unkeyed repeat still reaches the
 * pending-action layer and gets `409 pending_approval`.
 *
 * - Same actor + same key + same request (method, path, query, body) → the stored response,
 *   marked `Idempotent-Replayed: true`. With `deferReplay` the response is parked on the context
 *   and served by the route's strict terminal step (`takeIdempotentReplay`), i.e. only after the
 *   route's current guards and policy passed, so a caller who lost access gets the same 403 as a
 *   fresh request. Still before the handler: no mutation and no second pending action.
 * - Same actor + same key + a different request → `422 idempotency_key_reused`
 *   (draft-ietf-httpapi-idempotency-key-header: a reused key with a different payload is 422).
 * - Same actor + same key while the first request is still running → `409
 *   idempotency_key_in_flight`.
 * - Every `2xx` JSON response is stored, except secret-bearing routes (see `isSecretBearingRoute`),
 *   read-style POSTs (see `isReadOnlyPostRoute`) and non-replayable probe/action POSTs (see
 *   `isNonReplayablePostRoute`). Any other outcome releases the key, so a retry
 *   runs again (and meets, for example, `409 pending_approval`).
 * - Keys are scoped per actor (API key id for key requests, user id otherwise), so one
 *   caller can never replay another caller's response. Stored responses live 24 hours; an
 *   in-flight reservation is a short lease, taken over if its request died.
 * - A request without the header is passed through unchanged; a malformed header is `400`.
 */
/** Routes whose 2xx bodies carry one-time secrets and must never be persisted or replayed. */
const SECRET_BEARING_ROUTES: readonly RegExp[] = [
  /^\/api\/me\/step-up(\/|$)/,
  /\/scim\/(rotate|revoke)-token$/,
  /\/metrics-token\/rotate$/,
  /^\/api\/auth(\/|$)/,
  /^\/api\/me\/(api-keys?|mfa|totp|backup)/,
  /^\/api\/me\/identity-links\/[^/]+\/start$/,
  /^\/api\/me\/security\/password$/,
  /^\/api\/instance\/users\/[^/]+\/impersonate$/,
  /^\/api\/workspaces\/[^/]+\/api-keys/,
  /^\/api\/instance\/mcp\/oauth-clients(\/|$)/,
  /^\/api\/task\/image-upload\//,
  /\/attachments\/presign$/,
  /\/invitations?(\/|$)/,
];

export function isSecretBearingRoute(pathname: string): boolean {
  return SECRET_BEARING_ROUTES.some((pattern) => pattern.test(pathname));
}

function allowsSecretFreeRemoteInvitationReceipt(
  c: Context,
  pathname: string,
): boolean {
  return (
    c.req.method.toUpperCase() === "POST" &&
    /^\/api\/workspace\/[^/]+\/invitations$/.test(pathname) &&
    isRemoteMcpOAuthRequest(c)
  );
}

export function isIfMatchFingerprintedRoute(
  method: string,
  pathname: string,
): boolean {
  const verb = method.toUpperCase();
  return (
    (verb === "PATCH" &&
      (/^\/api\/service-calendars\/[^/]+$/.test(pathname) ||
        /^\/api\/sla-policies\/[^/]+$/.test(pathname))) ||
    (verb === "POST" &&
      (/^\/api\/service-calendars\/[^/]+\/holidays\/(import|preset)$/.test(
        pathname,
      ) ||
        /^\/api\/sla-policies\/[^/]+\/publish$/.test(pathname)))
  );
}

export function idempotencyPreconditionFingerprint(
  method: string,
  pathname: string,
  ifMatchHeader: string | undefined,
): string | undefined {
  if (!isIfMatchFingerprintedRoute(method, pathname)) return undefined;
  if (ifMatchHeader === undefined) return "if-match:absent";
  if (
    /^"[1-9]\d*"$/.test(ifMatchHeader) &&
    Number(ifMatchHeader.slice(1, -1)) <= 2_147_483_647
  )
    return `if-match:version:${ifMatchHeader}`;
  return `if-match:invalid:${ifMatchHeader}`;
}

/**
 * Read-style POSTs whose answers are filtered by the caller's current reach, sometimes inside the
 * handler. Replaying them buys no retry safety and could serve data after access was lost, so they
 * bypass the store entirely (no reservation, no replay of a response stored before this rule).
 */
// A step-up-gated export (audit) is here too: a replay would skip its one-use proof.
const READ_ONLY_POST_ROUTES: readonly RegExp[] = [
  /^\/api\/reports\/custom\/(preview|items)$/,
  /^\/api\/views\/[^/]+\/run$/,
  /^\/api\/instance\/audit\/export$/,
  // Report exports enqueue a job after reach checks inside the handler; a retry may enqueue twice.
  /^\/api\/reports\/(custom|[^/]+)\/export$/,
  /^\/api\/dashboards\/[^/]+\/widgets\/[^/]+\/export$/,
  // Import reports and previews check administrator and destination access inside the service.
  /^\/api\/imports\/[^/]+\/(reconciliation|dry-run)$/,
  /^\/api\/work-items\/search$/,
  /^\/api\/projects\/[^/]+\/work-items\/combined$/,
  /^\/api\/work-items\/[^/]+\/comments\/mention-preflight$/,
  /^\/api\/workspace\/[^/]+\/roles\/[^/]+\/preview$/,
  /^\/api\/instance\/terminology\/preview$/,
  /^\/api\/workflows\/[^/]+\/versions\/[^/]+\/validate$/,
  /^\/api\/automations\/[^/]+\/dry-run$/,
];

export function isReadOnlyPostRoute(pathname: string, search = ""): boolean {
  if (READ_ONLY_POST_ROUTES.some((pattern) => pattern.test(pathname)))
    return true;
  // A publish dry run is a reach-checked preview; a real publish keeps its replay.
  return (
    /^\/api\/workflows\/[^/]+\/versions\/[^/]+\/publish$/.test(pathname) &&
    new URLSearchParams(search).get("dryRun") === "true"
  );
}

/**
 * Probe and action POSTs whose live side effect must run for every keyed retry rather than
 * being answered from a stored response. These are not read-only routes, so they stay out of
 * `READ_ONLY_POST_ROUTES`; they bypass the same store entirely.
 */
const NON_REPLAYABLE_POST_ROUTES: readonly RegExp[] = [
  /^\/api\/me\/identity-links\/intents\/[^/]+\/confirm$/,
  /^\/api\/instance\/storage\/(s3-draft\/)?test$/,
  /^\/api\/instance\/notification-providers\/email\/test$/,
  /^\/api\/webhooks\/[^/]+\/test$/,
  /^\/api\/instance\/deliveries\/[^/]+\/requeue$/,
  /^\/api\/webhooks\/deliveries\/[^/]+\/redeliver$/,
];

export function isNonReplayablePostRoute(pathname: string): boolean {
  return NON_REPLAYABLE_POST_ROUTES.some((pattern) => pattern.test(pathname));
}

/**
 * Reads at most `maxBytes` of the body: an oversize `Content-Length` is refused without reading
 * anything, and a body with no or a false length is cut off as soon as it passes the cap. Returns
 * `null` when the cap was exceeded.
 */
async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const reader = request.clone().body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      // Not awaited: cancelling one branch of a cloned body settles only once the other branch is
      // cancelled too, and nothing reads the original until the cap has passed.
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENCY_RESPONSE_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_IN_FLIGHT_LEASE_MS = 60 * 1000;
const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;
export const MAX_STORED_BODY_BYTES = 256 * 1024;

export type IdempotencyActor = {
  actorType: "api_key" | "user";
  actorId: string;
};

export type IdempotencyScope = IdempotencyActor & { key: string };

export type IdempotencyReservation =
  | { kind: "reserved"; token: string }
  | { kind: "replay"; status: number; body: string }
  | { kind: "in_flight" }
  | { kind: "mismatch" };

/** Durable store contract; `idempotency.repository.ts` is the PostgreSQL implementation. */
export interface IdempotencyStore {
  /**
   * Atomically reserves `(actorType, actorId, key)` for this request, or reports the
   * existing row. An expired row (stored response past 24 h, or abandoned in-flight lease)
   * is replaced by the new reservation.
   */
  reserve(
    input: IdempotencyScope & {
      token: string;
      route: string;
      requestHash: string;
      leaseMs: number;
    },
  ): Promise<IdempotencyReservation>;
  /** Stores the response for the reservation `token`; no-op if it was taken over. */
  complete(
    input: IdempotencyScope & {
      token: string;
      status: number;
      body: string;
      ttlMs: number;
    },
  ): Promise<void>;
  /** Deletes the in-flight reservation `token`; no-op if it was taken over. */
  release(input: IdempotencyScope & { token: string }): Promise<void>;
}

/** Process-local store for unit tests and single-process tooling. Not for production. */
export function createMemoryIdempotencyStore(
  now: () => number = Date.now,
): IdempotencyStore & { size(): number } {
  type Row = {
    token: string;
    route: string;
    requestHash: string;
    state: "in_flight" | "done";
    status: number | null;
    body: string | null;
    createdAt: number;
    expiresAt: number;
  };
  const rows = new Map<string, Row>();
  const id = (scope: IdempotencyScope) =>
    `${scope.actorType}\u0000${scope.actorId}\u0000${scope.key}`;
  return {
    size: () => rows.size,
    async reserve(input) {
      const current = rows.get(id(input));
      if (!current || current.expiresAt <= now()) {
        const createdAt = now();
        rows.set(id(input), {
          token: input.token,
          route: input.route,
          requestHash: input.requestHash,
          state: "in_flight",
          status: null,
          body: null,
          createdAt,
          expiresAt: createdAt + input.leaseMs,
        });
        return { kind: "reserved", token: input.token };
      }
      if (
        current.route !== input.route ||
        current.requestHash !== input.requestHash
      )
        return { kind: "mismatch" };
      if (
        current.state === "done" &&
        current.status !== null &&
        current.body !== null
      )
        return { kind: "replay", status: current.status, body: current.body };
      return { kind: "in_flight" };
    },
    async complete(input) {
      const current = rows.get(id(input));
      if (!current || current.token !== input.token) return;
      if (current.state !== "in_flight") return;
      rows.set(id(input), {
        ...current,
        state: "done",
        status: input.status,
        body: input.body,
        expiresAt: current.createdAt + input.ttlMs,
      });
    },
    async release(input) {
      const current = rows.get(id(input));
      if (current?.token === input.token && current.state === "in_flight")
        rows.delete(id(input));
    },
  };
}

/** The authenticated caller the key is scoped to, from the runtime's context variables. */
export function idempotencyActor(c: Context): IdempotencyActor | undefined {
  const apiKey = c.get("apiKey") as { id?: unknown } | undefined;
  if (apiKey && typeof apiKey.id === "string" && apiKey.id)
    return { actorType: "api_key", actorId: apiKey.id };
  const userId = c.get("userId") as unknown;
  if (typeof userId === "string" && userId)
    return { actorType: "user", actorId: userId };
  return undefined;
}

/** SHA-256 over method, path, query and raw body bytes; lowercase hex. */
export function idempotencyRequestHash(input: {
  method: string;
  path: string;
  search: string;
  body: Uint8Array;
  precondition?: string;
}): string {
  const hash = createHash("sha256");
  // Rollout invariant: every fingerprinted route, including one with no If-Match, now hashes
  // an explicit precondition, so a legacy four-part row fails closed with 422 during its 24h TTL.
  hash.update(
    `${input.method.toUpperCase()}\n${input.path}\n${input.search}\n${input.precondition === undefined ? "" : `precondition:${input.precondition}\n`}`,
  );
  hash.update(input.body);
  return hash.digest("hex");
}

const REPLAY_CONTEXT_KEY = "idempotentReplay";
const WRITE_RESERVATION_KEY = "idempotentWriteReservation";

export type IdempotentWriteReservation = IdempotencyScope & {
  token: string;
  ttlMs: number;
  completedInTransaction: boolean;
};

export function idempotentWriteReservation(
  c: Context,
): IdempotentWriteReservation | undefined {
  return c.get(WRITE_RESERVATION_KEY) as IdempotentWriteReservation | undefined;
}

/** Whether a replay is currently parked for the strict terminal step, without consuming it. */
export function hasParkedIdempotentReplay(c: Context): boolean {
  return typeof c.get(REPLAY_CONTEXT_KEY) === "function";
}

/** Returns (once) the replay parked by a `deferReplay` middleware; the route's terminal step serves it instead of the handler. */
export function takeIdempotentReplay(c: Context): Response | undefined {
  const replay = c.get(REPLAY_CONTEXT_KEY) as (() => Response) | undefined;
  if (!replay) return undefined;
  c.set(REPLAY_CONTEXT_KEY, undefined);
  return replay();
}

export type IdempotencyMiddlewareOptions = {
  store: IdempotencyStore;
  /** Park a replay for the route's terminal step instead of answering before the route guards ran. Needs a router wrapped by `installStrictPolicyRegistration`. */
  deferReplay?: boolean;
  ttlMs?: number;
  leaseMs?: number;
  newToken?: () => string;
};

export function idempotencyKeyMiddleware(
  options: IdempotencyMiddlewareOptions,
) {
  const ttlMs = options.ttlMs ?? IDEMPOTENCY_RESPONSE_TTL_MS;
  const leaseMs = options.leaseMs ?? IDEMPOTENCY_IN_FLIGHT_LEASE_MS;
  const newToken = options.newToken ?? randomUUID;
  return async (c: Context, next: Next) => {
    const key = c.req.header(IDEMPOTENCY_KEY_HEADER);
    if (key === undefined) return next();
    if (!KEY_PATTERN.test(key))
      throw new HTTPException(400, { message: "idempotency_key_invalid" });
    // Before the store: excluded read-only, non-replayable and secret-bearing routes never
    // reserve or replay, even a response stored earlier. Use Hono's decoded `c.req.path` so
    // percent-encoded segments cannot bypass route exclusions.
    const requestUrl = new URL(c.req.url);
    const secretBearing =
      isSecretBearingRoute(c.req.path) &&
      !allowsSecretFreeRemoteInvitationReceipt(c, c.req.path);
    if (
      secretBearing ||
      isReadOnlyPostRoute(c.req.path, requestUrl.search) ||
      isNonReplayablePostRoute(c.req.path)
    )
      return next();
    const actor = idempotencyActor(c);
    // The app-wide auth guard runs first; with no caller there is nothing to scope a key to.
    if (!actor) return next();

    const url = new URL(c.req.url);
    const limit = idempotencyBodyLimit(c.req.method, url.pathname);
    const body =
      limit === undefined
        ? new Uint8Array(await c.req.raw.clone().arrayBuffer())
        : await readBodyCapped(c.req.raw, limit);
    // Before any reservation: the key stays usable, and nothing past the cap was buffered.
    if (body === null)
      return c.json({ message: "Request body too large" }, 413);
    const scope: IdempotencyScope = { ...actor, key };
    const route = `${c.req.method.toUpperCase()} ${routePath(c) || url.pathname}`;
    const reservation = await options.store.reserve({
      ...scope,
      token: newToken(),
      route,
      requestHash: idempotencyRequestHash({
        method: c.req.method,
        path: url.pathname,
        search: url.search,
        body,
        precondition: idempotencyPreconditionFingerprint(
          c.req.method,
          c.req.path,
          c.req.header("if-match"),
        ),
      }),
      leaseMs,
    });
    if (reservation.kind === "replay") {
      const replay = () =>
        c.body(reservation.body, reservation.status as 200, {
          "content-type": "application/json; charset=UTF-8",
          "idempotent-replayed": "true",
        });
      if (!options.deferReplay) return replay();
      c.set(REPLAY_CONTEXT_KEY, replay);
      return next();
    }
    if (reservation.kind === "in_flight")
      throw new HTTPException(409, { message: "idempotency_key_in_flight" });
    if (reservation.kind === "mismatch")
      throw new HTTPException(422, { message: "idempotency_key_reused" });

    const writeReservation: IdempotentWriteReservation = {
      ...scope,
      token: reservation.token,
      ttlMs,
      completedInTransaction: false,
    };
    c.set(WRITE_RESERVATION_KEY, writeReservation);
    const release = () =>
      options.store.release({ ...scope, token: reservation.token });
    try {
      await next();
    } catch (error) {
      await release();
      throw error;
    }
    const response = c.res;
    const contentType = response.headers.get("content-type") ?? "";
    // Every 2xx JSON response is stored and replayed (the contract's "a repeat returns the
    // original response"), EXCEPT responses of secret-bearing routes (step-up nonces, rotated
    // tokens, signed URLs, API keys, MFA material): their bodies are never persisted, the key
    // is released, and a keyed retry simply runs again.
    if (
      response.status < 200 ||
      response.status > 299 ||
      (isSecretBearingRoute(c.req.path) &&
        !allowsSecretFreeRemoteInvitationReceipt(c, c.req.path)) ||
      isReadOnlyPostRoute(c.req.path, url.search) ||
      isNonReplayablePostRoute(c.req.path) ||
      !contentType.toLowerCase().startsWith("application/json")
    ) {
      await release();
      return;
    }
    if (allowsSecretFreeRemoteInvitationReceipt(c, c.req.path)) {
      if (response.status !== 201) {
        await release();
        return;
      }
      let parsed: unknown;
      try {
        parsed = await response.clone().json();
      } catch {
        await release();
        return;
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        Object.getPrototypeOf(parsed) !== Object.prototype ||
        "id" in parsed ||
        "link" in parsed
      ) {
        await release();
        return;
      }
    }
    if (writeReservation.completedInTransaction) return;
    const text = await response.clone().text();
    if (Buffer.byteLength(text, "utf8") > MAX_STORED_BODY_BYTES) {
      await release();
      return;
    }
    try {
      JSON.parse(text);
    } catch {
      await release();
      return;
    }
    try {
      await options.store.complete({
        ...scope,
        token: reservation.token,
        status: response.status,
        body: text,
        ttlMs,
      });
    } catch {
      // The request itself committed; answer it. The unstored reservation lapses with its
      // lease, after which a keyed retry reaches the pending-action layer (409 pending_approval).
    }
  };
}
