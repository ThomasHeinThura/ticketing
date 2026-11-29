import type { Context } from "hono";
import {
  authenticateClient,
  type ClientCredentials,
  readClientCredentials,
} from "./client-auth";
import { OAuthFlowError } from "./code";
import { chargeClientRateLimit } from "./rate-limit";
import { rotateRefreshToken } from "./refresh";
import { revokeByToken } from "./revoke";
import { exchangeAuthCode } from "./token";

export type TokenForm = {
  grant_type?: string;
  code?: string;
  redirect_uri?: string;
  code_verifier?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  resource?: string;
  token?: string;
  token_type_hint?: string;
};

function noStore(c: Context) {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
}

function oauthError(
  c: Context,
  status: 400 | 401,
  error: string,
  description?: string,
) {
  return c.json(
    description ? { error, error_description: description } : { error },
    status,
  );
}

/** Charges the per-client bound, then authenticates; null means `invalid_client`. */
async function authenticate(c: Context, credentials: ClientCredentials) {
  if (credentials.clientId)
    await chargeClientRateLimit(c, credentials.clientId);
  return authenticateClient(credentials);
}

function invalidClient(c: Context, credentials: ClientCredentials) {
  if (credentials.viaBasic) c.header("WWW-Authenticate", 'Basic realm="oauth"');
  return oauthError(c, 401, "invalid_client", "client authentication failed");
}

/** `POST /api/oauth/token`: `authorization_code` and `refresh_token` grants. */
export async function handleToken(c: Context, form: TokenForm) {
  noStore(c);
  const credentials = readClientCredentials(
    c.req.header("authorization"),
    form,
  );
  const client = await authenticate(c, credentials);
  if (!client) return invalidClient(c, credentials);
  try {
    if (form.grant_type === "authorization_code") {
      if (!form.code || !form.code_verifier || !form.redirect_uri)
        return oauthError(
          c,
          400,
          "invalid_request",
          "code, code_verifier and redirect_uri are required",
        );
      return c.json(
        await exchangeAuthCode({
          code: form.code,
          verifier: form.code_verifier,
          redirectUri: form.redirect_uri,
          client,
          resource: form.resource ?? null,
        }),
        200,
      );
    }
    if (form.grant_type === "refresh_token") {
      if (!form.refresh_token)
        return oauthError(
          c,
          400,
          "invalid_request",
          "refresh_token is required",
        );
      return c.json(
        await rotateRefreshToken({ token: form.refresh_token, client }),
        200,
      );
    }
    return oauthError(c, 400, "unsupported_grant_type");
  } catch (error) {
    if (error instanceof OAuthFlowError) return oauthError(c, 400, error.error);
    throw error;
  }
}

/** `POST /api/oauth/revoke` (RFC 7009): always 200 for an authenticated client. */
export async function handleRevoke(c: Context, form: TokenForm) {
  noStore(c);
  const credentials = readClientCredentials(
    c.req.header("authorization"),
    form,
  );
  const client = await authenticate(c, credentials);
  if (!client) return invalidClient(c, credentials);
  if (!form.token)
    return oauthError(c, 400, "invalid_request", "token is required");
  await revokeByToken(form.token, client.id);
  return c.body(null, 200);
}
