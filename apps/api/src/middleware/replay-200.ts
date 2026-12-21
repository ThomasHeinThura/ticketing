import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "../openapi";

/** Serialized timestamp shape in a parked response: strict RFC 3339, offsets allowed. */
export const replayTimestamp = z.string().datetime({ offset: true });

/** Fail closed when a parked 200 body cannot be tied back to its request. */
export function replayResultUnavailable(message: string): never {
  throw new HTTPException(409, { message });
}

/** PostgreSQL text parameters pass through Node's UTF-8 encoder; compare text in that stored form. */
export function utf8StoredForm(value: string): string {
  return Buffer.from(value, "utf8").toString("utf8");
}

/** Apply the same text encoding recursively inside a JSON document, keys included. */
export function utf8StoredJsonForm(value: unknown): unknown {
  if (typeof value === "string") return utf8StoredForm(value);
  if (Array.isArray(value))
    return value.map((entry) => utf8StoredJsonForm(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        utf8StoredForm(key),
        utf8StoredJsonForm(entry),
      ]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** JSON equality that ignores object member order but keeps array order significant. */
export function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * The one shared post-terminal replay-revalidation core (L3). The strict terminal wrapper has
 * already served the parked response when this runs, so removing the marker before throwing
 * keeps a denial or an unavailable receipt from being mistaken for a successful replay.
 *
 * Both public wrappers are configured instances of this core:
 * - `revalidateIdempotent200` fails closed on a wrong status or an unparseable receipt body
 *   and never revalidates a `202` (pending-action responses are not replay evidence);
 * - `revalidateParked200Replay` (`./replay-revalidation.ts`) revalidates exact `200` replays
 *   only and passes `undefined` to the validator when the body no longer parses, leaving the
 *   fail-closed decision to the route's strict receipt parser.
 */
export function replayRevalidationCore(input: {
  unavailable: () => never;
  validate: (c: Context, receipt: unknown) => void | Promise<void>;
  expectedStatus: 200 | 201;
  onStatusMismatch: "unavailable" | "skip";
  onParseFailure: "unavailable" | "undefined";
  skipStatuses?: readonly number[];
}): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (
      !c.res.headers.has("idempotent-replayed") ||
      c.res.status < 200 ||
      c.res.status >= 300 ||
      input.skipStatuses?.includes(c.res.status) === true
    )
      return;
    try {
      if (c.res.status !== input.expectedStatus) {
        if (input.onStatusMismatch === "skip") return;
        input.unavailable();
      }
      let receipt: unknown;
      try {
        receipt = await c.res.clone().json();
      } catch {
        if (input.onParseFailure === "unavailable") input.unavailable();
        receipt = undefined;
      }
      await input.validate(c, receipt);
    } catch (error) {
      c.header("idempotent-replayed");
      throw error;
    }
  };
}

/**
 * Run a route-specific receipt check after the terminal step, failing closed when the parked
 * response is not the expected status or no longer parses as JSON.
 */
export function revalidateIdempotent200(
  unavailable: () => never,
  validate: (c: Context, receipt: unknown) => void | Promise<void>,
  expectedStatus: 200 | 201 = 200,
): MiddlewareHandler {
  return replayRevalidationCore({
    unavailable,
    validate,
    expectedStatus,
    onStatusMismatch: "unavailable",
    onParseFailure: "unavailable",
    skipStatuses: [202],
  });
}

/**
 * Replace the parked response with a re-projected body after revalidation (for example when
 * rate visibility or project reach narrowed since the original write). The replay marker is
 * preserved; the parked response's byte count is cleared both on the copied headers and on
 * the context, so the rewritten body is never truncated or over-read.
 */
export function replaceReplayedResponse(c: Context, body: unknown): void {
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  c.header("Content-Length", undefined);
  c.res = new Response(JSON.stringify(body), {
    status: c.res.status,
    headers,
  });
}

/** Compare a serialized response timestamp with the live row's Date value. */
export function timestampEqual(serialized: string, value: Date): boolean {
  const at = new Date(serialized).getTime();
  return Number.isFinite(at) && at === value.getTime();
}

/** Strictly parse a parked response body, failing closed when its shape drifted. */
export function parseReplayReceipt<T>(
  schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: T } | { success: false; error?: unknown };
  },
  value: unknown,
  unavailable: () => never,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailable();
  return parsed.data;
}

function declaresJsonBody(c: Context): boolean {
  const mediaType = (c.req.header("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  return (
    mediaType === "application/json" || mediaType?.endsWith("+json") === true
  );
}

/**
 * Parse the replayed request body with the route's own schema, failing closed as a bad receipt.
 * Mirrors Hono's JSON validator on optional-body routes: a missing or non-JSON Content-Type
 * validates `{}` rather than throwing, while a declared JSON body that is malformed is a bad
 * receipt.
 */
export async function parseReplayBody<T>(
  c: Context,
  schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: T } | { success: false; error?: unknown };
  },
  unavailable: () => never,
): Promise<T> {
  let value: unknown = {};
  if (declaresJsonBody(c)) {
    try {
      value = await c.req.json();
    } catch {
      unavailable();
    }
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailable();
  return parsed.data;
}
