import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Capability } from "@taskdesk/permissions";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  READ_ONLY_KEY_CAPABILITIES,
  writeCapabilitiesOf,
} from "../../../apps/api/src/api-key/capability-set";
import db, { schema } from "../../../apps/api/src/database";
import { oauthStepUpTable } from "../../../apps/api/src/database/schema";
import { invalidateFeatureFlagCache } from "../../../apps/api/src/feature-flag/enforce";
import type { createApp } from "../../../apps/api/src/index";
import { bindRequestToUser } from "../../../apps/api/src/mcp-oauth/authorize";
import type { OauthClient } from "../../../apps/api/src/mcp-oauth/client.repository";
import { createClient } from "../../../apps/api/src/mcp-oauth/client-auth";
import { issueAuthCode } from "../../../apps/api/src/mcp-oauth/code";
import { mcpResourceUrl } from "../../../apps/api/src/mcp-oauth/config";
import { capabilitiesHash as hashCapabilities } from "../../../apps/api/src/mcp-oauth/consent-binding";
import { insertEnabledAuthorizationRequest } from "../../../apps/api/src/mcp-oauth/request.repository";
import { prepareAuthenticatedApiFixture } from "./fixtures";

type App = ReturnType<typeof createApp>["app"];

export const REDIRECT_URI = "https://client.example.com/callback";

export type TokenBody = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
};

/** Turns remote MCP on: `feature.mcp` and the instance setting. Default off is the shipped state. */
export async function enableRemoteMcp(
  overrides: Partial<{
    mcpOauthAccessTtlSec: number;
    mcpOauthRefreshIdleSec: number;
    mcpOauthAbsoluteSec: number;
  }> = {},
) {
  await db.execute(
    sql`INSERT INTO "instance_setting" ("id", "setup_completed_at") VALUES ('singleton', ${new Date().toISOString()}::timestamp) ON CONFLICT ("id") DO NOTHING`,
  );
  await db
    .update(schema.instanceSettingTable)
    .set({ mcpRemoteEnabled: true, ...overrides });
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({ featureKey: "feature.mcp", enabled: true })
    .onConflictDoUpdate({
      target: schema.instanceFeatureFlagTable.featureKey,
      set: { enabled: true },
    });
  invalidateFeatureFlagCache();
}

export async function createStaffUser(role: string | null = null) {
  const id = `mcp-oauth-${randomUUID()}`;
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id,
      name: "MCP OAuth fixture user",
      email: `${id}@example.test`,
      emailVerified: true,
      role,
    })
    .returning();
  if (!user) throw new Error("fixture user missing");
  await prepareAuthenticatedApiFixture(user.id);
  const [person] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, user.id));
  if (!person) throw new Error("fixture person missing");
  return { user, person };
}

export async function registerClient(
  input: { isPublic?: boolean; redirectUris?: string[] } = {},
): Promise<{ client: OauthClient; secret?: string }> {
  return createClient({
    clientName: "Fixture connector",
    redirectUris: input.redirectUris ?? [REDIRECT_URI],
    isPublic: input.isPublic ?? true,
  });
}

export function pkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function form(body: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body))
    if (value !== undefined) params.set(key, value);
  return params.toString();
}

export function postForm(
  app: App,
  path: string,
  body: Record<string, string | undefined>,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: form(body),
  });
}

/** A step-up already used for exactly this client and capability set (slice 3 mints these). */
export async function insertUsedStepUp(
  personId: string,
  clientId: string,
  capabilities: string[],
) {
  const capabilitiesHash = hashCapabilities(capabilities);
  const [row] = await db
    .insert(oauthStepUpTable)
    .values({
      personId,
      clientId,
      capabilitiesHash,
      expiresAt: new Date(Date.now() + 600_000),
      usedAt: new Date(),
    })
    .returning();
  if (!row) throw new Error("step-up fixture missing");
  return row.id;
}

/** Enabled authorization-request fixture setup shared by remote-MCP integration tests. */
export async function createAuthorizationRequest(
  input: Parameters<typeof insertEnabledAuthorizationRequest>[0],
): Promise<{ id: string }> {
  const row = await insertEnabledAuthorizationRequest(input);
  if (!row) throw new Error("remote MCP OAuth is disabled");
  return row;
}

/** An authorization code for `user`, issued the way the consent screen will (no HTTP). */
export async function issueCodeFor(input: {
  client: OauthClient;
  userId: string;
  personId: string;
  capabilities?: string[];
  challenge: string;
  redirectUri?: string;
}) {
  const capabilities = input.capabilities ?? [...READ_ONLY_KEY_CAPABILITIES];
  const { id } = await createAuthorizationRequest({
    clientId: input.client.id,
    redirectUri: input.redirectUri ?? REDIRECT_URI,
    codeChallenge: input.challenge,
    resource: mcpResourceUrl(),
    state: null,
  });
  await bindRequestToUser(id, input.userId);
  const stepUpId =
    writeCapabilitiesOf(capabilities as Capability[]).length > 0
      ? await insertUsedStepUp(input.personId, input.client.id, capabilities)
      : null;
  const { code } = await issueAuthCode({
    requestId: id,
    userId: input.userId,
    capabilities,
    stepUpId,
  });
  return code;
}

/** Full flow to a token pair: authorize request, code, and `POST /api/oauth/token`. */
export async function runOAuthFlow(
  app: App,
  input: {
    client: OauthClient;
    secret?: string;
    userId: string;
    personId: string;
    capabilities?: string[];
  },
): Promise<TokenBody & { grantId: string }> {
  const { verifier, challenge } = pkcePair();
  const code = await issueCodeFor({ ...input, challenge });
  const response = await postForm(app, "/api/oauth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: input.client.id,
    client_secret: input.secret,
  });
  if (response.status !== 200)
    throw new Error(`token endpoint returned ${response.status}`);
  const body = (await response.json()) as TokenBody;
  const [grant] = await db
    .select()
    .from(schema.oauthGrantTable)
    .where(
      and(
        eq(schema.oauthGrantTable.clientId, input.client.id),
        eq(schema.oauthGrantTable.personId, input.personId),
      ),
    )
    .orderBy(desc(schema.oauthGrantTable.createdAt))
    .limit(1);
  if (!grant) throw new Error("grant missing after token exchange");
  return { ...body, grantId: grant.id };
}
