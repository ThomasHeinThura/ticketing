import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enforced: new Set<string>(),
  capabilities: new Set<string>(),
  ledTeams: new Set<string>(),
}));

vi.mock("../../apps/api/src/permissions/enforcement-config", () => ({
  enforcedPolicySources: state.enforced,
}));

vi.mock("../../apps/api/src/view/repository", () => ({
  listLedTeamIds: vi.fn(async () => state.ledTeams),
}));

vi.mock("../../apps/api/src/utils/require-workspace-capability", async () => {
  const { HTTPException } = await import("hono/http-exception");
  return {
    capabilityCredential: () => undefined,
    assertCallerHasCapability: vi.fn(
      async (_workspaceId: string, _userId: string, capability: string) => {
        if (!state.capabilities.has(capability)) {
          throw new HTTPException(403, { message: "Insufficient permissions" });
        }
      },
    ),
    assertCallerHasCapabilityOrOwner: vi.fn(),
  };
});

import { savedViewEditGrants } from "../../apps/api/src/view/assert-can-edit-view";
import { listLedTeamIds } from "../../apps/api/src/view/repository";

const TEAM_VIEW = {
  createdBy: "creator-1",
  visibility: "team",
  sharedWithTeamId: "team-1",
};

describe("savedViewEditGrants strict-mode parity (M3)", () => {
  beforeEach(() => {
    state.enforced.clear();
    state.capabilities.clear();
    state.ledTeams.clear();
    vi.mocked(listLedTeamIds).mockClear();
  });

  it("grants team_lead when view policy strict enforcement is off", async () => {
    state.capabilities.add("saved_view:create");
    state.ledTeams.add("team-1");

    const grantFor = await savedViewEditGrants("ws-1", "lead-1", "user-lead-1");
    expect(grantFor(TEAM_VIEW)).toBe("team_lead");
    expect(listLedTeamIds).toHaveBeenCalledTimes(1);
  });

  it("returns null for a non-creator team lead when view policy strict enforcement is on", async () => {
    state.enforced.add("apps/api/src/view/policy.ts");
    state.capabilities.add("saved_view:create");
    state.ledTeams.add("team-1");

    const grantFor = await savedViewEditGrants("ws-1", "lead-1", "user-lead-1");
    expect(grantFor(TEAM_VIEW)).toBeNull();
    expect(listLedTeamIds).not.toHaveBeenCalled();
  });

  it("keeps creator and manager grants when view policy strict enforcement is on", async () => {
    state.enforced.add("apps/api/src/view/policy.ts");
    state.capabilities.add("saved_view:create");

    const creatorGrant = await savedViewEditGrants(
      "ws-1",
      "creator-1",
      "user-creator-1",
    );
    expect(creatorGrant(TEAM_VIEW)).toBe("owner_or_manager");

    state.capabilities.clear();
    state.capabilities.add("workspace:manage_settings");
    const managerGrant = await savedViewEditGrants(
      "ws-1",
      "mgr-1",
      "user-mgr-1",
    );
    expect(managerGrant(TEAM_VIEW)).toBe("owner_or_manager");
  });
});
