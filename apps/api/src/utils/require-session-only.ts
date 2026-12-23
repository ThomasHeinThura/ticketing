import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { portalForHost } from "../auth/portal-host";
import { mcpTransportPrincipalOf } from "../mcp-oauth/transport-principal";
import {
  markShadowLegacyAuthorizationUnknown,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";

/**
 * Session-only enforcement, applied at request time.
 *
 * **Why this file exists instead of a policy declaration alone.** `packages/permissions`
 * already models a `sessionOnly` policy flag (`policy.ts`) and an evaluator that refuses a
 * non-session credential with `403 session_required` (`evaluator.ts`) -- but as of #8 Slice 0,
 * `apps/api/src/index.ts` only imports `policyRegistry` to construct it at boot (so an invalid
 * registry fails module initialisation); no middleware yet calls `evaluatePolicy` on the
 * request path. Wiring per-request evaluation into the live request path is the remaining
 * runtime authorization integration and is issue #8's, not this lane's -- this lane may not
 * redesign the registry's types or evaluator. Declaring `sessionOnly: true` in a `policy.ts`
 * file alone would therefore still be **inert metadata**: true on paper, unread by anything
 * that runs a request through it. This module is the small, additive piece of enforcement
 * that makes the same restriction real in the runtime that ships on this branch, using the
 * context variables the current runtime actually has
 * (`apps/api/src/utils/authenticate-api-request.ts`), not the future `ResolvedIdentity` shape.
 *
 * **What "session-only" preserves.** Routes using this middleware are browser-administration
 * surfaces that must not become ordinary API-key surfaces merely because they sit below the
 * app-wide auth guard in `index.ts` (retrofit plan, risk R10). The architecture default
 * (2026-09-08) is to preserve that restriction unless a deliberate runtime-policy decision
 * names a narrow exception. The locked 22 Dec 2026 Option A exception is exactly six routes
 * and only the reviewed remote OAuth MCP in-process transport; it is opt-in per route through
 * `allowRemoteMcpOAuth`.
 *
 * **Credential kinds refused.** Mirrors the four-kind model `packages/permissions/src/
 * identity.ts` documents (`session` / `api_key` / `mcp_key` / `impersonation`), translated to
 * what the current runtime can actually observe:
 * - `c.get("apiKey")` set -- an API key (`x-api-key` header, or a Bearer token that resolved to
 *   one). It is refused unless the route opted into `allowRemoteMcpOAuth` and the request is
 *   the remote OAuth MCP transport carrying a personal MCP key: the module-private transport
 *   principal must be present, `isMcp` must be true, the key must not be a workspace service
 *   key, and the host must not be the customer portal. Ordinary REST keys and stdio MCP keys
 *   have no transport principal and remain refused.
 * - `session.impersonatedBy` set -- an impersonation session. No `admin()` / impersonation
 *   plugin is mounted in `apps/api/src/auth.ts` today (`grep -rn "admin(" apps/api/src/auth.ts`
 *   finds nothing), so this branch is currently unreachable. Kept as defence in depth: the
 *   column already exists on `session` (inherited from better-auth), and refusing it now costs
 *   nothing and closes the gap the moment such a plugin is ever mounted, rather than waiting
 *   for that to be a fresh finding.
 * - no `session` at all -- the app-wide guard (`index.ts`) already requires *some*
 *   authenticated caller before any route runs, so this is defence in depth, not the primary
 *   check; a session-only route reaching here with neither an API key nor a session is refused
 *   rather than assumed innocent.
 *
 * A real browser session (cookie or better-auth bearer session token; both populate
 * `c.get("session")` with `apiKey` absent) is accepted, as is the narrow per-route remote
 * OAuth MCP exception above. Nothing else is.
 */
export function isRemoteMcpOAuthRequest(c: Context): boolean {
  const apiKey = c.get("apiKey") as
    | { id?: string; isMcp?: boolean; service?: unknown }
    | undefined;
  return (
    apiKey !== undefined &&
    mcpTransportPrincipalOf(c) !== null &&
    apiKey.isMcp === true &&
    !apiKey.service &&
    portalForHost(c.req.header("host")) !== "customer"
  );
}

export function requireSessionOnly(
  options: { allowImpersonation?: boolean; allowRemoteMcpOAuth?: boolean } = {},
) {
  return async (c: Context, next: Next) => {
    markShadowLegacyAuthorizationUnknown(c);
    const apiKey = c.get("apiKey") as
      | {
          id: string;
          isMcp?: boolean;
          service?: unknown;
        }
      | undefined;
    if (apiKey) {
      const remoteMcpOAuthAllowed =
        options.allowRemoteMcpOAuth === true && isRemoteMcpOAuthRequest(c);
      if (!remoteMcpOAuthAllowed) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(403, {
          message:
            "session_required: this route accepts a browser session only, not an API key",
        });
      }
      setShadowLegacyAuthorization(c, "allowed");
      return next();
    }

    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;

    if (!session) {
      setShadowLegacyAuthorization(c, "denied");
      throw new HTTPException(401, { message: "Unauthorized" });
    }

    if (session.impersonatedBy && !options.allowImpersonation) {
      setShadowLegacyAuthorization(c, "denied");
      throw new HTTPException(403, {
        message:
          "session_required: this route accepts a browser session only, not an impersonation session",
      });
    }

    setShadowLegacyAuthorization(c, "allowed");
    return next();
  };
}
