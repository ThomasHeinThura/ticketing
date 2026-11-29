import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { createAuthorizationRequest } from "../../apps/api/src/mcp-oauth/authorize";
import { purgeExpiredOAuthState } from "../../apps/api/src/mcp-oauth/cleanup.repository";
import { mcpResourceUrl } from "../../apps/api/src/mcp-oauth/config";
import { hashToken } from "../../apps/api/src/mcp-oauth/tokens";
import { resetTestDatabase } from "./helpers/database";
import {
  createStaffUser,
  enableRemoteMcp,
  registerClient,
  runOAuthFlow,
} from "./helpers/mcp-oauth";

beforeEach(async () => {
  await resetTestDatabase();
  await enableRemoteMcp();
});

const HOUR = 3_600_000;

describe("mcp oauth transient state cleanup", () => {
  it("removes expired requests and tokens, keeps live ones and replay detection", async () => {
    const { client } = await registerClient();
    const staff = await createStaffUser();
    const { app } = createApp();
    const flow = await runOAuthFlow(app, {
      client,
      userId: staff.user.id,
      personId: staff.person.id,
    });
    const request = (now: Date) =>
      createAuthorizationRequest({
        clientId: client.id,
        redirectUri: "https://client.example.com/callback",
        codeChallenge: "x".repeat(43),
        resource: mcpResourceUrl(),
        state: null,
        now,
      });
    const stale = await request(new Date(Date.now() - HOUR));
    const live = await request(new Date());

    // Nothing is due yet except the stale request; the live grant keeps its refresh hash.
    expect(await purgeExpiredOAuthState()).toBe(1);
    const requests = await db
      .select({ id: schema.oauthAuthorizationRequestTable.id })
      .from(schema.oauthAuthorizationRequestTable);
    const ids = requests.map((row) => row.id);
    expect(ids).toContain(live.id);
    expect(ids).not.toContain(stale.id);
    const refreshHash = hashToken(flow.refresh_token);
    const refreshRows = () =>
      db
        .select()
        .from(schema.oauthRefreshTokenTable)
        .where(eq(schema.oauthRefreshTokenTable.hash, refreshHash));
    expect(await refreshRows()).toHaveLength(1);

    // Once the grant's absolute expiry passes, its tokens go; the grant record stays.
    await db
      .update(schema.oauthGrantTable)
      .set({ absoluteExpiresAt: new Date(Date.now() - 1000) });
    await db
      .update(schema.oauthAccessTokenTable)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await purgeExpiredOAuthState()).toBe(2);
    expect(await refreshRows()).toHaveLength(0);
    expect(await db.select().from(schema.oauthAccessTokenTable)).toHaveLength(
      0,
    );
    expect(await db.select().from(schema.oauthGrantTable)).toHaveLength(1);
  });
});
