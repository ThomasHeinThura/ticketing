import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  results: [] as unknown[][],
  loadAncestors: vi.fn(),
  loadOwnerTeam: vi.fn(),
  projectReadDecision: vi.fn(),
  isCustomerPrincipal: vi.fn(),
  validateWorkspaceAccess: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return { ...actual, default: { select: mocks.select } };
});
vi.mock("../../../apps/api/src/permissions/shadow-config", () => ({
  policyShadowEnabled: false,
}));
vi.mock("../../../apps/api/src/permissions/shadow-context", () => ({
  markShadowLegacyAuthorizationUnknown: vi.fn(),
  setShadowLegacyAuthorization: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/hierarchy.repository", () => ({
  loadProjectAncestorIdsForRequest: mocks.loadAncestors,
  loadProjectOwnerTeamId: mocks.loadOwnerTeam,
}));
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  projectCapabilityRefused: (
    decision: { capable: boolean; ownerCapable: boolean },
    options: {
      deferCapability?: boolean;
      deferApiKeyCapability?: boolean;
      isApiKey: boolean;
    },
  ) => {
    if (options.deferCapability === true) return false;
    if (options.isApiKey && options.deferApiKeyCapability === true)
      return !decision.ownerCapable;
    return !decision.capable;
  },
  projectReadDecision: mocks.projectReadDecision,
}));
vi.mock("../../../apps/api/src/utils/is-customer-principal", () => ({
  isCustomerPrincipal: mocks.isCustomerPrincipal,
}));
vi.mock("../../../apps/api/src/utils/validate-workspace-access", () => ({
  validateWorkspaceAccess: mocks.validateWorkspaceAccess,
}));

import { requireWorkItemReach } from "../../../apps/api/src/work-item/require-work-item-reach";

const currentItem = {
  id: "wi-1",
  projectId: "project-target",
  workspaceId: "workspace-1",
  organisationId: null,
};

function queryChain() {
  const chain: Record<string, unknown> = {};
  chain.innerJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => ({
    limit: vi.fn(async () => mocks.results.shift() ?? []),
  }));
  chain.limit = vi.fn(async () => mocks.results.shift() ?? []);
  return chain;
}

function context(input: { method: "POST" | "GET"; parkedReplay: boolean }): {
  context: Context;
  redirects: string[];
  vars: Map<string, unknown>;
} {
  const vars = new Map<string, unknown>([["userId", "user-1"]]);
  if (input.parkedReplay) vars.set("idempotentReplay", () => new Response());
  const redirects: string[] = [];
  return {
    vars,
    redirects,
    context: {
      req: {
        method: input.method,
        url: "http://localhost/api/v2/work-items/SRC-3/move",
        param: (name: string) => (name === "key" ? "SRC-3" : undefined),
      },
      get: (name: string) => vars.get(name),
      set: (name: string, value: unknown) => vars.set(name, value),
      redirect: (url: string, status: number) => {
        redirects.push(`${status}:${url}`);
        return new Response(null, { status });
      },
    } as unknown as Context,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.results.length = 0;
  mocks.select.mockImplementation(() => ({
    from: vi.fn(() => queryChain()),
  }));
  mocks.loadAncestors.mockResolvedValue([]);
  mocks.loadOwnerTeam.mockResolvedValue(null);
  mocks.projectReadDecision.mockResolvedValue({
    reachable: true,
    capable: true,
    ownerCapable: true,
  });
  mocks.isCustomerPrincipal.mockResolvedValue(false);
  mocks.validateWorkspaceAccess.mockResolvedValue(undefined);
});

describe("move replay alias resolution in requireWorkItemReach", () => {
  const middleware = requireWorkItemReach("key", {
    deferApiKeyCapability: true,
    resolveAliasForParkedReplay: true,
  });

  it("resolves the old key only when this exact write already has a parked replay", async () => {
    mocks.results.push([], [{ currentKey: "TGT-7" }], [currentItem]);
    const { context: c } = context({ method: "POST", parkedReplay: true });
    const next = vi.fn(async () => {});

    await middleware(c, next);

    expect(next).toHaveBeenCalledOnce();
    expect(mocks.projectReadDecision).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "user-1",
      expect.objectContaining({ projectId: "project-target" }),
    );
    expect(c.get("workItemId")).toBe("wi-1");
  });

  it("does not follow the same old key for an ordinary or expired keyed write", async () => {
    mocks.results.push([]);
    const { context: c } = context({ method: "POST", parkedReplay: false });
    const next = vi.fn(async () => {});

    await expect(middleware(c, next)).rejects.toMatchObject({ status: 404 });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.select).toHaveBeenCalledTimes(1);
  });

  it("does not follow the alias when the route did not opt in", async () => {
    const ordinaryWrite = requireWorkItemReach("key", {
      deferApiKeyCapability: true,
    });
    mocks.results.push([]);
    const { context: c } = context({ method: "POST", parkedReplay: true });

    await expect(
      ordinaryWrite(
        c,
        vi.fn(async () => {}),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.select).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing read redirect behavior unchanged", async () => {
    mocks.results.push([], [{ currentKey: "TGT-7" }], [currentItem]);
    const { context: c, redirects } = context({
      method: "GET",
      parkedReplay: false,
    });
    const next = vi.fn(async () => {});

    const response = await middleware(c, next);

    expect(response?.status).toBe(308);
    expect(redirects).toEqual(["308:/api/v2/work-items/TGT-7/move"]);
    expect(next).not.toHaveBeenCalled();
  });
});
