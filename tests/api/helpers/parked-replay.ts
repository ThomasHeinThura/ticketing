import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import {
  createMemoryIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeyMiddleware,
  takeIdempotentReplay,
} from "../../../apps/api/src/middleware/idempotency";
import { revalidateParked200Replay } from "../../../apps/api/src/middleware/replay-revalidation";

export type ParkedReplayHarness = {
  // biome-ignore lint/suspicious/noExplicitAny: the harness deliberately accepts arbitrary test context variables
  app: Hono<any>;
  writes: () => number;
};

/**
 * Minimal terminal-step harness: the parked replay is consumed exactly where the strict route
 * wrapper consumes it in production, after the route middleware and before handler effects.
 */
export function createParkedReplayHarness(input: {
  method: "post" | "put";
  /** The concrete request path. */
  path: string;
  /** The Hono registration pattern when it differs from the concrete path. */
  routePath?: string;
  response: unknown;
  revalidate: (c: Context, receipt: unknown) => Promise<void>;
  store?: IdempotencyStore;
  context?: (c: Context) => void;
  middleware?: readonly MiddlewareHandler[];
}): ParkedReplayHarness {
  // biome-ignore lint/suspicious/noExplicitAny: the harness deliberately accepts arbitrary test context variables
  const app = new Hono<any>();
  const store = input.store ?? createMemoryIdempotencyStore();
  let writes = 0;
  app.use("*", async (c, next) => {
    c.set("userId", "user-1");
    input.context?.(c);
    await next();
  });
  app.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
  const terminal = async (c: Context) => {
    const replay = takeIdempotentReplay(c);
    if (replay) return replay;
    writes += 1;
    return c.json(input.response, 200);
  };
  const handlers: MiddlewareHandler[] = [
    revalidateParked200Replay(input.revalidate),
    ...(input.middleware ?? []),
    terminal,
  ];
  const routePath = input.routePath ?? input.path;
  const register = app[input.method].bind(app) as unknown as (
    path: string,
    ...routeHandlers: MiddlewareHandler[]
  ) => unknown;
  register(routePath, ...handlers);
  return { app, writes: () => writes };
}

export function keyedReplayRequest(input: {
  // biome-ignore lint/suspicious/noExplicitAny: the harness deliberately accepts arbitrary test context variables
  app: Hono<any>;
  method: "POST" | "PUT";
  path: string;
  key: string;
  body?: unknown;
}) {
  return input.app.request(`http://localhost${input.path}`, {
    method: input.method,
    headers: {
      ...(input.body === undefined
        ? {}
        : { "content-type": "application/json" }),
      "Idempotency-Key": input.key,
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

/** Stores valid JSON initially but rewrites the retained response bytes, as a corrupted receipt row would. */
export function corruptingIdempotencyStore(
  storedBody: string,
  store = createMemoryIdempotencyStore(),
): IdempotencyStore {
  return {
    reserve: (input) => store.reserve(input),
    complete: (input) => store.complete({ ...input, body: storedBody }),
    release: (input) => store.release(input),
  };
}
