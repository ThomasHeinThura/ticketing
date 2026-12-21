import { beforeEach, describe, expect, it, vi } from "vitest";

const documentLinkCurrent = {
  id: "dl-1",
  projectId: "project-1",
  url: "https://docs.example.test/contract.pdf",
  title: "Signed contract",
  kind: "contract",
  description: null,
  customerVisible: false,
  createdAt: new Date("2026-12-19T00:00:00.000Z"),
  updatedAt: new Date("2026-12-19T00:00:00.000Z"),
};
const documentLinkUpdated = {
  ...documentLinkCurrent,
  title: "Updated contract",
  updatedAt: new Date("2026-12-20T00:00:00.000Z"),
};
const stakeholderCurrent = {
  id: "stakeholder-1",
  projectId: "project-1",
  personId: "person-1",
  role: "Escalation owner",
  escalationOrder: 1,
  escalationWaitMinutes: 30,
  active: true,
  createdAt: new Date("2026-12-19T00:00:00.000Z"),
  updatedAt: new Date("2026-12-19T00:00:00.000Z"),
};
const projectCurrent = {
  id: "project-1",
  workspaceId: "workspace-1",
  parentId: null,
  ownerTeamId: null,
};
const projectUpdated = { ...projectCurrent, parentId: null };

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  completions: [] as Array<Record<string, unknown>>,
  auditPayloads: [] as Array<Record<string, unknown>>,
  updateRows: [] as unknown[],
  failCompletion: false,
  project: null as unknown,
  updatedProject: null as unknown,
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    transaction: async (
      run: (tx: {
        select: () => {
          from: () => {
            where: () => {
              for: () => { limit: () => Promise<unknown[]> };
            };
          };
        };
        update: () => {
          set: () => {
            where: () => { returning: () => Promise<unknown[]> };
          };
        };
      }) => unknown,
    ) => {
      mocks.calls.push("transaction");
      return run({
        select: () => {
          mocks.calls.push("select");
          return {
            from: () => {
              mocks.calls.push("from");
              return {
                where: () => {
                  mocks.calls.push("where");
                  return {
                    for: () => {
                      mocks.calls.push("for");
                      return {
                        limit: async () => {
                          mocks.calls.push("limit");
                          return [documentLinkCurrent];
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
        update: () => {
          mocks.calls.push("update");
          return {
            set: () => {
              mocks.calls.push("set");
              return {
                where: () => {
                  mocks.calls.push("where");
                  return {
                    returning: async () => {
                      mocks.calls.push("returning");
                      return mocks.updateRows;
                    },
                  };
                },
              };
            },
          };
        },
      });
    },
  },
}));

vi.mock("../../../apps/api/src/database/schema", () => ({
  documentLinkTable: {},
  personTable: {},
  stakeholderTable: {},
  teamMemberTable: {},
  teamTable: {},
}));
vi.mock("../../../apps/api/src/audit/audit-writer", () => ({
  appendAuditLog: async (_tx: unknown, payload: Record<string, unknown>) => {
    mocks.calls.push("audit");
    mocks.auditPayloads.push(payload);
  },
}));
vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: async () => {
    mocks.calls.push("project");
  },
}));
vi.mock("../../../apps/api/src/middleware/idempotency.repository", () => ({
  completeIdempotentWrite: async (
    _tx: unknown,
    reservation: unknown,
    result: unknown,
  ) => {
    mocks.calls.push("complete");
    mocks.completions.push({ reservation, result });
    if (mocks.failCompletion) throw new Error("receipt write failed");
  },
}));
vi.mock("../../../apps/api/src/ws", () => ({
  invalidateNativeAuthorization: async () => {
    mocks.calls.push("invalidate");
  },
}));
vi.mock("../../../apps/api/src/project/hierarchy", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../apps/api/src/project/hierarchy")
    >();
  return { ...actual, checkReparent: () => null };
});
vi.mock("../../../apps/api/src/project/hierarchy.repository", () => ({
  findLiveProject: async () => mocks.project,
  loadWorkspaceParentMap: async () => new Map(),
  lockProjectHierarchy: async () => {
    mocks.calls.push("hierarchy-lock");
  },
  setProjectOwnerTeam: async () => mocks.updatedProject,
  setProjectParent: async () => mocks.updatedProject,
}));

import standDownStakeholder from "../../../apps/api/src/project/controllers/stand-down-stakeholder";
import updateDocumentLink from "../../../apps/api/src/project/controllers/update-document-link";
import updateProjectOwnership from "../../../apps/api/src/project/controllers/update-project-ownership";
import updateStakeholder from "../../../apps/api/src/project/controllers/update-stakeholder";

const actor = {
  actorId: "person-1",
  actorType: "api_key" as const,
  apiKeyId: "key-1",
};
const reservation = {
  actorType: "api_key" as const,
  actorId: "key-1",
  key: "project-write-1",
  token: "reservation-1",
  ttlMs: 86_400_000,
  completedInTransaction: false,
};

beforeEach(() => {
  mocks.calls = [];
  mocks.completions = [];
  mocks.auditPayloads = [];
  mocks.updateRows = [];
  mocks.failCompletion = false;
  mocks.project = projectCurrent;
  mocks.updatedProject = projectUpdated;
});

describe("project write idempotency completion", () => {
  it("completes an unchanged document-link receipt inside the no-op transaction branch", async () => {
    const result = await updateDocumentLink(
      "project-1",
      "dl-1",
      "workspace-1",
      { title: documentLinkCurrent.title },
      actor,
      reservation,
    );

    expect(result).toBe(documentLinkCurrent);
    expect(mocks.calls).not.toContain("update");
    expect(mocks.completions).toEqual([
      { reservation, result: documentLinkCurrent },
    ]);
    expect(mocks.calls.at(-1)).toBe("complete");
  });

  it("audits then completes a changed document-link receipt inside the transaction", async () => {
    mocks.updateRows = [documentLinkUpdated];
    const result = await updateDocumentLink(
      "project-1",
      "dl-1",
      "workspace-1",
      { title: "Updated contract" },
      actor,
      reservation,
    );

    expect(result).toBe(documentLinkUpdated);
    expect(mocks.calls.indexOf("audit")).toBeGreaterThan(-1);
    expect(mocks.calls.indexOf("complete")).toBeGreaterThan(
      mocks.calls.indexOf("audit"),
    );
    expect(mocks.completions).toEqual([
      { reservation, result: documentLinkUpdated },
    ]);
  });

  it("completes an update-stakeholder receipt when the submitted values are unchanged", async () => {
    const unchanged = { ...stakeholderCurrent };
    mocks.updateRows = [unchanged];
    const result = await updateStakeholder(
      "project-1",
      "stakeholder-1",
      "workspace-1",
      {
        role: stakeholderCurrent.role,
        escalationOrder: stakeholderCurrent.escalationOrder,
        escalationWaitMinutes: stakeholderCurrent.escalationWaitMinutes,
      },
      reservation,
    );

    expect(result).toBe(unchanged);
    expect(mocks.completions).toEqual([{ reservation, result: unchanged }]);
    expect(mocks.calls.at(-1)).toBe("complete");
  });

  it("completes a stand-down receipt even when the stakeholder was already inactive", async () => {
    const inactive = { ...stakeholderCurrent, active: false };
    mocks.updateRows = [inactive];
    const result = await standDownStakeholder(
      "project-1",
      "stakeholder-1",
      "workspace-1",
      reservation,
    );

    expect(result).toBe(inactive);
    expect(mocks.completions).toEqual([{ reservation, result: inactive }]);
    expect(mocks.calls.at(-1)).toBe("complete");
  });

  it("completes the ownership receipt inside the no-op transaction branch", async () => {
    const result = await updateProjectOwnership({
      projectId: "project-1",
      workspaceId: "workspace-1",
      parentId: null,
      ownerTeamId: null,
      actorId: "user-1",
      actorType: "person",
      reservation,
    });

    expect(result).toBe(projectCurrent);
    expect(mocks.completions).toEqual([
      { reservation, result: projectCurrent },
    ]);
    expect(mocks.calls).not.toContain("audit");
    expect(mocks.calls).not.toContain("invalidate");
  });

  it("audits then completes a changed ownership receipt before authorization invalidation", async () => {
    mocks.project = { ...projectCurrent, parentId: "old-parent" };
    mocks.updatedProject = { ...projectCurrent, parentId: null };
    const result = await updateProjectOwnership({
      projectId: "project-1",
      workspaceId: "workspace-1",
      parentId: null,
      actorId: "user-1",
      actorType: "person",
      reservation,
    });

    expect(result).toBe(mocks.updatedProject);
    expect(mocks.completions).toEqual([
      { reservation, result: mocks.updatedProject },
    ]);
    expect(mocks.calls.indexOf("complete")).toBeGreaterThan(
      mocks.calls.indexOf("audit"),
    );
    expect(mocks.calls.indexOf("invalidate")).toBeGreaterThan(
      mocks.calls.indexOf("complete"),
    );
  });

  it("propagates receipt-completion failure from inside the write transaction", async () => {
    mocks.failCompletion = true;
    await expect(
      updateProjectOwnership({
        projectId: "project-1",
        workspaceId: "workspace-1",
        parentId: null,
        ownerTeamId: null,
        actorId: "user-1",
        actorType: "person",
        reservation,
      }),
    ).rejects.toThrow("receipt write failed");
    expect(mocks.calls.at(-1)).toBe("complete");
  });
});
