import { agentUrl } from "./config";
import type { AppLike } from "./mcp-handler";
import {
  type McpTransportPrincipal,
  markMcpTransport,
} from "./transport-principal";

/** The only request headers a tool call carries inward; credentials and proxy headers never do. */
const FORWARDED_HEADERS = [
  "accept",
  "content-type",
  "idempotency-key",
  "if-match",
  "if-none-match",
];

/**
 * A `fetch` that runs a tool's API call through `app.fetch` in this process. Each call is a
 * fresh request built from the configured agent URL (so the host guard sees the agent host),
 * with an allow-listed header set and no `Authorization`, `Cookie` or `X-Forwarded-For`. It
 * authenticates as the grant key through the symbol flag in `env`, never a header, and so goes
 * through the normal guard: policy, reach, rate limits, audit, pending actions, idempotency.
 */
export function makeInProcessFetch(
  app: AppLike,
  principal: McpTransportPrincipal,
): typeof fetch {
  const base = new URL(agentUrl());
  return async (input, init) => {
    const outer = new Request(input, init);
    const { pathname, search } = new URL(outer.url);
    // A tool only ever calls the API; it can never loop back into the transport or OAuth.
    if (
      !pathname.startsWith("/api/") ||
      pathname === "/api/mcp" ||
      pathname.startsWith("/api/oauth/")
    )
      return new Response(JSON.stringify({ message: "Not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = outer.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("host", base.host);
    const hasBody = outer.method !== "GET" && outer.method !== "HEAD";
    const inner = new Request(`${base.origin}${pathname}${search}`, {
      method: outer.method,
      headers,
      signal: outer.signal,
      ...(hasBody ? { body: await outer.arrayBuffer() } : {}),
    });
    return app.fetch(inner, markMcpTransport(principal));
  };
}
