import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { identityConnectionCreateRequestSchema } from "../../../apps/api/src/identity/connection-contract";
import { createAgentSignInConnectionsApi } from "../../../apps/api/src/identity/sign-in-connections";

const row = {
  id: "conn-1",
  displayName: "Microsoft",
  kind: "entra",
  organisationId: null,
  portalScope: "agent",
  enabled: true,
  tenantId: "12345678-1234-4234-8234-123456789012",
  defaultWorkspaceId: null,
  issuer: "https://login.microsoftonline.com/t/v2.0",
  clientId: "client",
  redirectUri: "http://localhost:5173/api/auth/identity/conn-1/callback",
  scopes: ["openid"],
  claimMapping: { version: 1, displayName: "name" },
  jitPolicy: {
    enabled: false,
    default_role_id: null,
    required_entra_app_role: "TaskDesk.User",
  },
};
const connection = { id: "conn-1", displayName: "Microsoft", kind: "entra" };

function get(
  options: Parameters<typeof createAgentSignInConnectionsApi>[0],
  host = "localhost:5173",
) {
  return new Hono()
    .route("/api", createAgentSignInConnectionsApi(options))
    .request("/api/identity/sign-in-connections", { headers: { host } });
}

describe("agent sign-in connections list", () => {
  it("returns only id, display name and kind", async () => {
    const list = vi.fn().mockResolvedValue([row]);
    const response = await get({ consumeRateLimit: async () => true, list });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ connections: [connection] });
  });

  it("answers an empty list when rate limited or the lookup fails", async () => {
    const list = vi.fn().mockResolvedValue([row]);
    const limited = await get({ consumeRateLimit: async () => false, list });
    expect(await limited.json()).toEqual({ connections: [] });
    expect(list).not.toHaveBeenCalled();
    const failed = await get({
      consumeRateLimit: async () => true,
      list: async () => {
        throw new Error("db down");
      },
    });
    expect(await failed.json()).toEqual({ connections: [] });
  });

  it("omits connections the start route would refuse", async () => {
    const invalid = [
      { ...row, tenantId: null },
      { ...row, jitPolicy: { ...row.jitPolicy, enabled: true } },
      { ...row, claimMapping: "bad" },
      { ...row, redirectUri: "https://other.example/callback" },
    ];
    const response = await get({
      consumeRateLimit: async () => true,
      list: async () => [...invalid, row],
    });
    expect(await response.json()).toEqual({ connections: [connection] });
  });

  it("is not served on the customer portal host", async () => {
    const response = await get(
      { consumeRateLimit: async () => true, list: async () => [row] },
      "portal.example.invalid",
    );
    expect(response.status).toBe(404);
  });

  it("IP-1: rejects portalScope 'both', agent with organisationId, and customer without organisationId", () => {
    const base = {
      displayName: "Microsoft",
      tenantId: "12345678-1234-4234-8234-123456789012",
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: "secret",
      scopes: ["openid"],
      domainBindings: [],
      jitPolicy: {
        enabled: false,
        default_role_id: null,
        required_entra_app_role: "TaskDesk.User",
      },
    };
    expect(
      identityConnectionCreateRequestSchema.safeParse({
        ...base,
        portalScope: "both",
        organisationId: null,
        defaultWorkspaceId: null,
        maxRoleRank: 10,
      }).success,
    ).toBe(false);
    expect(
      identityConnectionCreateRequestSchema.safeParse({
        ...base,
        portalScope: "agent",
        organisationId: "org-1",
        defaultWorkspaceId: null,
        maxRoleRank: 10,
      }).success,
    ).toBe(false);
    expect(
      identityConnectionCreateRequestSchema.safeParse({
        ...base,
        portalScope: "customer",
        organisationId: null,
        defaultWorkspaceId: null,
        maxRoleRank: null,
      }).success,
    ).toBe(false);
    expect(
      identityConnectionCreateRequestSchema.safeParse({
        ...base,
        portalScope: "agent",
        organisationId: null,
        defaultWorkspaceId: null,
        maxRoleRank: 10,
      }).success,
    ).toBe(true);
    expect(
      identityConnectionCreateRequestSchema.safeParse({
        ...base,
        portalScope: "customer",
        organisationId: "org-1",
        defaultWorkspaceId: null,
        maxRoleRank: null,
      }).success,
    ).toBe(true);
  });
});
