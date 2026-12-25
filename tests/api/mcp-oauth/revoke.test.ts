import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const grant = {
  id: "g1",
  apiKeyId: "k1",
  clientId: "c1",
  personId: "p1",
  revokedAt: null as Date | null,
};

vi.mock("../../../apps/api/src/database", () => ({ default: {} }));
vi.mock("../../../apps/api/src/api-key/repository", () => ({
  lockApiKey: vi.fn(async () => {
    calls.push("lock:apikey");
    return { id: "k1", enabled: true };
  }),
  disableApiKey: vi.fn(async () => {
    calls.push("disable:apikey");
    return true;
  }),
}));
vi.mock("../../../apps/api/src/mcp-oauth/audit", () => ({
  auditMcpOAuth: vi.fn(async () => false),
  notifyAuditFailure: vi.fn(async () => undefined),
}));
vi.mock("../../../apps/api/src/mcp-oauth/client.repository", () => ({
  findClient: vi.fn(async () => null),
}));
vi.mock("../../../apps/api/src/pending-action/lifecycle-invalidation", () => ({
  lockPendingActionLifecycle: vi.fn(async () => {
    calls.push("lock:lifecycle");
  }),
  reportPendingActionAuditFailures: vi.fn(),
}));
vi.mock("../../../apps/api/src/pending-action/credential-invalidation", () => ({
  invalidatePendingActionsForCredential: vi.fn(async () => 0),
}));
vi.mock("../../../apps/api/src/mcp-oauth/tokens", () => ({
  hashToken: vi.fn(),
}));
vi.mock("../../../apps/api/src/mcp-oauth/grant.repository", () => ({
  findGrant: vi.fn(async () => {
    calls.push("read:grant");
    return grant;
  }),
  markGrantRevoked: vi.fn(async () => {
    calls.push("lock:oauth_grant");
    return grant;
  }),
  deleteAccessTokensForGrant: vi.fn(async () => undefined),
  findGrantByTokenHash: vi.fn(async () => null),
  insertReuseNotifications: vi.fn(async () => undefined),
  listReuseNotificationTargets: vi.fn(async () => []),
}));

import { revokeGrantIn } from "../../../apps/api/src/mcp-oauth/revoke";

beforeEach(() => {
  calls.length = 0;
  grant.revokedAt = null;
});

describe("revokeGrantIn lock order", () => {
  it("locks the api key row before the oauth_grant row", async () => {
    const result = await revokeGrantIn({} as never, "g1", "security");
    expect(result.revoked).toBe(true);
    expect(calls.indexOf("lock:lifecycle")).toBeLessThan(
      calls.indexOf("lock:apikey"),
    );
    expect(calls.indexOf("lock:apikey")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("lock:apikey")).toBeLessThan(
      calls.indexOf("lock:oauth_grant"),
    );
  });

  it("takes no lock for an already revoked grant", async () => {
    grant.revokedAt = new Date();
    const result = await revokeGrantIn({} as never, "g1", "user");
    expect(result.revoked).toBe(false);
    expect(calls).toEqual(["lock:lifecycle", "read:grant"]);
  });
});
