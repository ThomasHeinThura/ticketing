import type { Context } from "hono";
import { findClient } from "./client.repository";
import { MCP_OAUTH_SCOPE, mcpResourceUrl } from "./config";
import { mcpOAuthDisabledResponse } from "./enabled-guard";
import { isS256Challenge } from "./pkce";
import { redirectUriMatches } from "./redirect-uri";
import {
  bindAuthorizationRequest,
  findAuthorizationRequest,
  insertEnabledAuthorizationRequest,
} from "./request.repository";

export {
  bindAuthorizationRequest as bindRequestToUser,
  findAuthorizationRequest as loadRequest,
};

/** The SPA consent route (slice 3). Only the request id travels in the URL. */
export const CONSENT_PATH = "/agent/oauth/consent";

export type AuthorizeQuery = {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  resource?: string;
  scope?: string;
  state?: string;
};

function noStore(c: Context) {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
}

/**
 * `GET /api/oauth/authorize`. The client and `redirect_uri` are validated first; until both
 * pass, an error is a plain 400 and the browser is never sent to the supplied URI. After that,
 * errors go back to the (now trusted) redirect URI as `error=` parameters, and a valid request
 * is stored server-side and the browser is sent to the consent screen with only its id.
 */
export async function handleAuthorize(c: Context, query: AuthorizeQuery) {
  noStore(c);
  const bad = (description: string) =>
    c.json({ error: "invalid_request", error_description: description }, 400);

  if (!query.client_id) return bad("client_id is required");
  const client = await findClient(query.client_id);
  if (!client?.enabled) return bad("unknown client");
  if (
    !query.redirect_uri ||
    !redirectUriMatches(client.redirectUris, query.redirect_uri)
  )
    return bad("redirect_uri is not registered for this client");

  const redirectBack = (error: string, description: string) => {
    const target = new URL(query.redirect_uri as string);
    target.searchParams.set("error", error);
    target.searchParams.set("error_description", description);
    if (query.state) target.searchParams.set("state", query.state);
    return c.redirect(target.toString(), 302);
  };

  if (query.response_type !== "code")
    return redirectBack(
      "unsupported_response_type",
      "response_type must be code",
    );
  if (
    query.code_challenge_method !== "S256" ||
    !query.code_challenge ||
    !isS256Challenge(query.code_challenge)
  )
    return redirectBack(
      "invalid_request",
      "PKCE with code_challenge_method S256 is required",
    );
  const resource = query.resource ?? mcpResourceUrl();
  if (resource !== mcpResourceUrl())
    return redirectBack(
      "invalid_target",
      "resource must be the TaskDesk MCP URL",
    );
  if (
    query.scope !== undefined &&
    query.scope !== "" &&
    query.scope !== MCP_OAUTH_SCOPE
  )
    return redirectBack("invalid_scope", "the only scope is mcp");

  const created = await insertEnabledAuthorizationRequest({
    clientId: client.id,
    redirectUri: query.redirect_uri,
    codeChallenge: query.code_challenge,
    resource,
    state: query.state ?? null,
  });
  if (!created) return mcpOAuthDisabledResponse(c);
  return c.redirect(`${CONSENT_PATH}?request=${created.id}`, 302);
}
