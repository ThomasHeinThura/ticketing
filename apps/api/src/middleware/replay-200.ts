import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";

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
 * Run a route-specific receipt check after the terminal step. The strict terminal wrapper has
 * already served the parked response by then, so removing the marker before throwing keeps a
 * denial or an unavailable receipt from being mistaken for a successful replay.
 */
export function revalidateIdempotent200(
  unavailable: () => never,
  validate: (c: Context, receipt: unknown) => void | Promise<void>,
): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
      return;
    try {
      let receipt: unknown;
      try {
        receipt = await c.res.clone().json();
      } catch {
        unavailable();
      }
      await validate(c, receipt);
    } catch (error) {
      c.header("idempotent-replayed");
      throw error;
    }
  };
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
