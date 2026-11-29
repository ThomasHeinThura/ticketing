import { randomBytes } from "node:crypto";
import {
  hashApiKeySecretArgon2id,
  verifyApiKeySecret,
} from "../api-key/secret-hash";
import {
  findClient,
  insertClient,
  type OauthClient,
} from "./client.repository";
import { isAllowedRedirectUri } from "./redirect-uri";

export class ClientInputError extends Error {}

export async function getClient(id: string): Promise<OauthClient | null> {
  return findClient(id);
}

/**
 * An administrator pre-registers a client. A confidential client's secret is returned once and
 * stored only as an Argon2id hash.
 */
export async function createClient(input: {
  clientName: string;
  redirectUris: string[];
  isPublic: boolean;
}): Promise<{ client: OauthClient; secret?: string }> {
  const redirectUris = [...new Set(input.redirectUris)];
  if (redirectUris.length === 0 || redirectUris.length > 10)
    throw new ClientInputError("redirect_uris: between 1 and 10 are required");
  if (!redirectUris.every(isAllowedRedirectUri))
    throw new ClientInputError(
      "redirect_uris: https or loopback http only, no userinfo or fragment",
    );
  const secret = input.isPublic
    ? undefined
    : `tds_${randomBytes(32).toString("base64url")}`;
  const client = await insertClient({
    clientName: input.clientName,
    redirectUris,
    isPublic: input.isPublic,
    secretHash: secret ? await hashApiKeySecretArgon2id(secret) : null,
  });
  return { client, secret };
}

export async function verifyClientSecret(
  client: OauthClient,
  secret: string,
): Promise<boolean> {
  if (client.isPublic || !client.secretHash || secret.length === 0)
    return false;
  return (await verifyApiKeySecret(secret, client.secretHash)).valid;
}

export type ClientCredentials = {
  clientId: string | null;
  clientSecret: string | null;
  viaBasic: boolean;
};

/** `client_secret_basic` wins over body credentials; a malformed header yields none. */
export function readClientCredentials(
  authorization: string | undefined,
  body: Record<string, unknown>,
): ClientCredentials {
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0 ? value : null;
  if (authorization?.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(
        authorization.slice(6).trim(),
        "base64",
      ).toString("utf8");
      const split = decoded.indexOf(":");
      if (split > 0)
        return {
          clientId: decodeURIComponent(decoded.slice(0, split)),
          clientSecret: decodeURIComponent(decoded.slice(split + 1)),
          viaBasic: true,
        };
    } catch {
      // fall through: no usable credentials
    }
    return { clientId: null, clientSecret: null, viaBasic: true };
  }
  return {
    clientId: text(body.client_id),
    clientSecret: text(body.client_secret),
    viaBasic: false,
  };
}

/**
 * Authenticates the calling client: a confidential client needs its secret, a public client
 * only presents its id (PKCE protects the code). A disabled or unknown client fails.
 */
export async function authenticateClient(
  credentials: ClientCredentials,
): Promise<OauthClient | null> {
  if (!credentials.clientId) return null;
  const client = await findClient(credentials.clientId);
  if (!client?.enabled) return null;
  if (client.isPublic) return credentials.clientSecret === null ? client : null;
  if (
    credentials.clientSecret === null ||
    !(await verifyClientSecret(client, credentials.clientSecret))
  )
    return null;
  return client;
}
