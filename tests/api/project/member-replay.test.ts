import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveCallerIdentity: vi.fn(),
  resolveRosterActor: vi.fn(),
  listProjectRoster: vi.fn(),
  findProjectMemberReplayPerson: vi.fn(),
  findProjectMemberAuditReplayEvidenceById: vi.fn(),
  findActiveDirectGrantForReplay: vi.fn(),
  listProjectScopeRoles: vi.fn(),
  loadProjectRoleCapabilities: vi.fn(),
  userIsActiveUnsuspended: vi.fn(),
  isWorkspaceMemberPerson: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return { ...actual, default: { select: vi.fn(), transaction: vi.fn() } };
});
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  resolveCallerIdentity: mocks.resolveCallerIdentity,
}));
vi.mock("../../../apps/api/src/project/members/actor", () => ({
  assertCanManageProspectiveParent: vi.fn(),
  resolveRosterActor: mocks.resolveRosterActor,
}));
vi.mock("../../../apps/api/src/project/members/service", () => ({
  listProjectRoster: mocks.listProjectRoster,
}));
vi.mock("../../../apps/api/src/project/members/roster.repository", () => ({
  isWorkspaceMemberPerson: mocks.isWorkspaceMemberPerson,
  listProjectScopeRoles: mocks.listProjectScopeRoles,
  loadProjectRoleCapabilities: mocks.loadProjectRoleCapabilities,
  ROSTER_ROLE_DEFINITIONS: {
    "project-lead": { builtIn: "lead" },
    "project-member": { builtIn: "member" },
    "project-viewer": { builtIn: "viewer" },
  },
  userIsActiveUnsuspended: mocks.userIsActiveUnsuspended,
}));
vi.mock("../../../apps/api/src/project/replay.repository", () => ({
  findCustomerAccessTargetReplayRow: vi.fn(),
  findCustomerProjectAccessReplayRow: vi.fn(),
  findDocumentLinkReplayRow: vi.fn(),
  findProjectMemberAuditReplayEvidenceById:
    mocks.findProjectMemberAuditReplayEvidenceById,
  findActiveDirectGrantForReplay: mocks.findActiveDirectGrantForReplay,
  findProjectMemberReplayPerson: mocks.findProjectMemberReplayPerson,
  findProjectReplayRow: vi.fn(),
  findStakeholderReplayRow: vi.fn(),
}));

import { validateProjectMemberReplayReceipt } from "../../../apps/api/src/project/members/replay";
import {
  revalidateAddProjectMemberReplay,
  revalidateJoinProjectReplay,
  revalidateRemoveProjectMemberReplay,
  revalidateUpdateProjectMemberReplay,
} from "../../../apps/api/src/project/replay";

const receipt = {
  __kind: "project_member_replay",
  projectId: "project-1",
  personId: "person-1",
  action: "added",
  outcome: "changed",
  auditId: "audit-1",
} as const;

const roster = [
  {
    personId: "person-1",
    displayName: "Member One",
    active: true,
    jobTitle: null,
    roleId: "role-member",
    roleKey: "project-member",
    roleName: "Member",
    roleRank: 10,
    membershipId: "membership-1",
    source: "direct" as const,
    inheritedFrom: null,
    overridesInherited: null,
    managedExternally: false,
    removable: true,
  },
];

function app(stored: unknown, parkedHeaders: Record<string, string> = {}) {
  const router = new Hono<{
    Variables: { workspaceId: string; userId: string };
  }>();
  router.onError((error, c) => {
    if (error instanceof HTTPException) {
      return c.text(error.message, error.status);
    }
    return c.text("internal_error", 500);
  });
  router.use("*", async (c, next) => {
    c.set("workspaceId", "workspace-1");
    c.set("userId", "user-1");
    await next();
  });
  const replayed = async (c: {
    body: (
      body: string,
      status: 200,
      headers: Record<string, string>,
    ) => Response;
  }) =>
    c.body(JSON.stringify(stored), 200, {
      "content-type": "application/json",
      "idempotent-replayed": "true",
      ...parkedHeaders,
    });
  router.post(
    "/api/projects/:projectId/members",
    revalidateAddProjectMemberReplay,
    replayed,
  );
  router.patch(
    "/api/projects/:projectId/members/:personId",
    revalidateUpdateProjectMemberReplay,
    replayed,
  );
  router.delete(
    "/api/projects/:projectId/members/:personId",
    revalidateRemoveProjectMemberReplay,
    replayed,
  );
  router.post(
    "/api/projects/:projectId/join",
    revalidateJoinProjectReplay,
    replayed,
  );
  return router;
}

function addRequest(router: ReturnType<typeof app>) {
  return router.request("http://localhost/api/projects/project-1/members", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ personId: "person-1", roleKey: "project-member" }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveCallerIdentity.mockResolvedValue({
    personId: "person-1",
    credential: "session",
    side: "staff",
    authority: [
      { scope: "workspace", scopeId: "workspace-1", roleKey: "admin" },
    ],
  });
  mocks.resolveRosterActor.mockResolvedValue({
    personId: "person-caller",
    rank: 50,
    actorId: "user-1",
    actorType: "person",
    held: new Set(["project:manage_members"]),
    canManageMembers: true,
    credential: "session",
    eligibleSelfWorkspaceRole: true,
    workspaceSelfHeld: new Set(["project:manage_members"]),
    workspaceSelfRank: 50,
  });
  mocks.findProjectMemberReplayPerson.mockResolvedValue({
    id: "person-1",
    userId: "user-target",
    side: "staff",
    active: true,
    organisationId: "org-1",
  });
  mocks.findProjectMemberAuditReplayEvidenceById.mockImplementation(
    async ({ auditId }: { auditId: string }) => {
      if (auditId !== "audit-1") return undefined;
      return {
        id: "audit-1",
        actorId: "user-1",
        actorType: "person",
        change: "added",
        beforeRole: null,
        afterRole: "project-member",
        granted: "true",
      };
    },
  );
  mocks.findActiveDirectGrantForReplay.mockResolvedValue({ id: "grant-1" });
  mocks.listProjectScopeRoles.mockResolvedValue([
    {
      roleId: "role-member",
      roleKey: "project-member",
      roleName: "Member",
      roleRank: 10,
      isSystem: true,
      description: null,
    },
    {
      roleId: "role-lead",
      roleKey: "project-lead",
      roleName: "Lead",
      roleRank: 30,
      isSystem: true,
      description: null,
    },
  ]);
  mocks.loadProjectRoleCapabilities.mockResolvedValue(
    new Set(["project:manage_members"]),
  );
  mocks.userIsActiveUnsuspended.mockResolvedValue(true);
  mocks.isWorkspaceMemberPerson.mockResolvedValue(true);
  mocks.listProjectRoster.mockResolvedValue(roster);
});

describe("project member replay receipts", () => {
  it("is bounded and strictly tied to project, person and action", () => {
    expect(Buffer.byteLength(JSON.stringify(receipt), "utf8")).toBeLessThan(
      220,
    );
    expect(
      validateProjectMemberReplayReceipt(receipt, {
        projectId: "project-1",
        personId: "person-1",
        action: "added",
      }),
    ).toEqual(receipt);
    expect(
      validateProjectMemberReplayReceipt(receipt, {
        projectId: "project-1",
        personId: "person-1",
        action: "removed",
      }),
    ).toBeUndefined();
    expect(
      validateProjectMemberReplayReceipt([roster], {
        projectId: "project-1",
        personId: "person-1",
        action: "added",
      }),
    ).toBeUndefined();
  });

  it("requires outcome and auditId as a strict pair", () => {
    const input = {
      projectId: "project-1",
      personId: "person-1",
      action: "added" as const,
    };
    expect(
      validateProjectMemberReplayReceipt(
        { ...receipt, outcome: "noop", auditId: undefined },
        input,
      ),
    ).toEqual({ ...receipt, outcome: "noop", auditId: undefined });
    expect(
      validateProjectMemberReplayReceipt(
        { ...receipt, outcome: "noop", auditId: "audit-1" },
        input,
      ),
    ).toBeUndefined();
    expect(
      validateProjectMemberReplayReceipt(
        { ...receipt, outcome: "changed", auditId: undefined },
        input,
      ),
    ).toBeUndefined();
    expect(
      validateProjectMemberReplayReceipt(
        { ...receipt, outcome: undefined },
        input,
      ),
    ).toBeUndefined();
  });

  it("hydrates the current roster on an authorized add retry", async () => {
    const response = await addRequest(app(receipt));

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(await response.json()).toEqual(roster);
    expect(mocks.listProjectRoster).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-1",
        projectId: "project-1",
      }),
    );
  });

  it("hydrates a keyed self-join retry for the same authenticated person", async () => {
    mocks.resolveRosterActor.mockResolvedValue({
      personId: "person-1",
      rank: 50,
      actorId: "user-1",
      actorType: "person",
      held: new Set(["project:manage_members"]),
      canManageMembers: true,
      credential: "session",
      eligibleSelfWorkspaceRole: true,
      workspaceSelfHeld: new Set(["project:manage_members"]),
      workspaceSelfRank: 50,
    });

    const response = await app(receipt).request(
      "http://localhost/api/projects/project-1/join",
      { method: "POST" },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual(roster);
    expect(mocks.resolveCallerIdentity).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
    );
  });

  it.each([
    ["drift", { ...receipt, personId: "person-2" }],
    ["another action", { ...receipt, action: "removed" }],
    ["a malformed legacy roster array", [roster]],
    [
      "an unattributed pre-#1469 bounded receipt",
      {
        __kind: "project_member_replay",
        projectId: "project-1",
        personId: "person-1",
        action: "added",
      },
    ],
  ])(
    "fails closed and strips the replay marker on %s",
    async (_label, stored) => {
      const response = await addRequest(app(stored));

      expect(response.status).toBe(409);
      expect(await response.text()).toBe("project_replay_result_unavailable");
      expect(response.headers.get("idempotent-replayed")).toBeNull();
      expect(mocks.listProjectRoster).not.toHaveBeenCalled();
    },
  );

  it("fails closed on corrupt stored JSON", async () => {
    const router = app(receipt);
    router.post(
      "/api/projects/:projectId/corrupt-members",
      revalidateAddProjectMemberReplay,
      async (c) =>
        c.body("{not-json", 200, {
          "content-type": "application/json",
          "idempotent-replayed": "true",
        }),
    );
    const response = await router.request(
      "http://localhost/api/projects/project-1/corrupt-members",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          personId: "person-1",
          roleKey: "project-member",
        }),
      },
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("idempotent-replayed")).toBeNull();
  });

  it("matches update and remove retries to their path person and live roster", async () => {
    const leadRoster = [
      { ...roster[0], roleId: "role-lead", roleKey: "project-lead" },
    ];
    mocks.listProjectRoster.mockResolvedValueOnce(leadRoster);
    mocks.findProjectMemberAuditReplayEvidenceById.mockResolvedValueOnce({
      id: "audit-1",
      actorId: "user-1",
      actorType: "person",
      change: "role_changed",
      beforeRole: "project-member",
      afterRole: "project-lead",
      granted: "true",
    });
    const updated = { ...receipt, action: "updated" };
    const patch = await app(updated).request(
      "http://localhost/api/projects/project-1/members/person-1",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleKey: "project-lead" }),
      },
    );
    expect(patch.status, await patch.clone().text()).toBe(200);
    expect(await patch.json()).toEqual(leadRoster);

    mocks.listProjectRoster.mockResolvedValueOnce([]);
    mocks.findProjectMemberAuditReplayEvidenceById.mockResolvedValueOnce({
      id: "audit-1",
      actorId: "user-1",
      actorType: "person",
      change: "removed",
      beforeRole: "project-member",
      afterRole: null,
      granted: "false",
    });
    mocks.findActiveDirectGrantForReplay.mockResolvedValueOnce(undefined);
    const removed = { ...receipt, action: "removed" };
    const del = await app(removed).request(
      "http://localhost/api/projects/project-1/members/person-1",
      { method: "DELETE" },
    );
    expect(del.status, await del.clone().text()).toBe(200);
    expect(await del.json()).toEqual([]);
  });

  it("preserves a retained externally managed row on a removal replay", async () => {
    const idpRow = { ...roster[0], managedExternally: true, removable: false };
    mocks.listProjectRoster.mockResolvedValue([idpRow]);
    mocks.findProjectMemberAuditReplayEvidenceById.mockResolvedValue({
      id: "audit-1",
      actorId: "user-1",
      actorType: "person",
      change: "removed",
      beforeRole: "project-member",
      afterRole: null,
      granted: "false",
    });
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);

    const response = await app({ ...receipt, action: "removed" }).request(
      "http://localhost/api/projects/project-1/members/person-1",
      { method: "DELETE" },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual([idpRow]);
  });

  it("clears a stale short Content-Length when hydrating a roster", async () => {
    const response = await addRequest(app(receipt, { "content-length": "1" }));
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).not.toBe("1");
    expect(text).toBe(JSON.stringify(roster));
  });

  it("denies unauthorized callers with 403 before hydrating the roster", async () => {
    mocks.resolveRosterActor.mockResolvedValue({
      personId: "person-caller",
      rank: 50,
      actorId: "user-1",
      actorType: "person",
      held: new Set(),
      canManageMembers: false,
      credential: "session",
      eligibleSelfWorkspaceRole: false,
      workspaceSelfHeld: new Set(),
      workspaceSelfRank: 0,
    });

    const response = await addRequest(app(receipt));

    expect(response.status).toBe(403);
    expect(response.headers.get("idempotent-replayed")).toBeNull();
    expect(mocks.listProjectRoster).not.toHaveBeenCalled();
  });
});
