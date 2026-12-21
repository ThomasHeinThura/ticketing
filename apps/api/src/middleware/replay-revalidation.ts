import type { Context, MiddlewareHandler } from "hono";
import { replayRevalidationCore } from "./replay-200";

/**
 * Post-processes a parked idempotent `200` after the route's guards and strict terminal step.
 *
 * Register this before the route's ordinary reach/capability middleware. It calls `next()`
 * first, so the terminal strict-policy step is what consumes and serves the parked replay;
 * this middleware then revalidates the stored receipt against live authority and immutable
 * persisted evidence on the way back out. A refusal replaces the replay with the thrown error,
 * so the cached body is never disclosed after access narrowed. Leaving `c.res` untouched is
 * what preserves byte identity for a still-authorized exact retry.
 */
export type Parked200ReplayRevalidator = (
  c: Context,
  receipt: unknown,
) => Promise<void>;

export function revalidateParked200Replay(
  revalidate: Parked200ReplayRevalidator,
): MiddlewareHandler {
  // Thin wrapper over the shared core in `./replay-200.ts` (L3): exact `200` only, and a body
  // that no longer parses reaches the validator as `undefined`, where the route's strict
  // receipt parser fails closed. The core strips the replay marker before any throw escapes,
  // so even a malformed-receipt refusal never looks like a successful replay.
  return replayRevalidationCore({
    unavailable: () => {
      throw new Error("parked 200 revalidation has no unavailable path");
    },
    validate: revalidate,
    expectedStatus: 200,
    onStatusMismatch: "skip",
    onParseFailure: "undefined",
  });
}
