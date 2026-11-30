import { describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const mocks = vi.hoisted(() => ({
  grant: { id: "g1", apiKeyId: "k1", clientId: "c1", personId: "p1" },
}));

vi.mock("../../../apps/api/src/database", () => ({ default: {} }));
vi.mock("../../../apps/api/src/api-key/repository", () => ({
  lockApiKey: async () => {
    calls.push("lockApiKey");
    return { id: "k1", enabled: true };
  },
  disableApiKey: async () => {
    calls.push("disableApiKey");
    return true;
  },
}));
vi.mock("../../../apps/api/src/mcp-oauth/audit", () => ({
  auditMcpOAuth: async () => false,
  notifyAuditFailure: async () => undefined,
}));
vi.mock("../../../apps/api/src/mcp-oauth/client.repository", () => ({
  findClient: async () => null,
}));
vi.mock("../../../apps/api/src/mcp-oauth/grant.repository", () => ({
  findGrant: async () => ({ ...mocks.grant, revokedAt: null }),
  findGrantByTokenHash: async () => null,
  markGrantRevoked: async () => {
    calls.push("markGrantRevoked");
    return mocks.grant;
  },
  deleteAccessTokensForGrant: async () => undefined,
  insertReuseNotifications: async () => undefined,
  listReuseNotificationTargets: async () => [],
}));

import { revokeGrantIn } from "../../../apps/api/src/mcp-oauth/revoke";

describe("revokeGrantIn lock order", () => {
  it("locks the api key before it touches the grant row", async () => {
    calls.length = 0;
    const result = await revokeGrantIn({} as never, "g1", "admin");
    expect(result.revoked).toBe(true);
    expect(calls.indexOf("lockApiKey")).toBeLessThan(
      calls.indexOf("markGrantRevoked"),
    );
  });
});
