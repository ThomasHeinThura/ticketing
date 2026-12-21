import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rowById: vi.fn(),
  rowByKey: vi.fn(),
  projectState: vi.fn(),
  ancestors: vi.fn(),
  ownerTeam: vi.fn(),
  resolveIdentity: vi.fn(),
  assertCapability: vi.fn(),
  can: vi.fn(),
  reaches: vi.fn(),
  keyAlias: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({ default: {} }));
vi.mock("../../../apps/api/src/work-item/replay.repository", () => ({
  findWorkItemReplayRowById: mocks.rowById,
  findWorkItemReplayRow: mocks.rowByKey,
  findWorkItemProjectReplayState: mocks.projectState,
  findLiveWorkItemReplayRow: vi.fn(),
  findStateTemplateIdForReplay: vi.fn(),
  findLatestTransitionReplayEvidence: vi.fn(),
  listWorkItemActorRoleIdsForReplay: vi.fn(),
  workItemKeyAliasExistsForReplay: mocks.keyAlias,
}));
vi.mock("../../../apps/api/src/project/hierarchy.repository", () => ({
  loadProjectAncestorIdsFor: mocks.ancestors,
  loadProjectOwnerTeamIdFor: mocks.ownerTeam,
}));
vi.mock("../../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: mocks.resolveIdentity,
}));
vi.mock("../../../apps/api/src/utils/require-workspace-capability", () => ({
  assertCallerHasCapability: mocks.assertCapability,
  capabilityCredential: () => ({ kind: "session" }),
}));
vi.mock("@taskdesk/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/permissions")>();
  return { ...actual, can: mocks.can, reaches: mocks.reaches };
});

import {
  revalidateCreateWorkItemReplay,
  revalidateUpdateWorkItemReplay,
} from "../../../apps/api/src/work-item/replay";

const workspaceId = "workspace-1";
const projectId = "project-1";

function rowReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: "wi-1",
    projectId,
    workspaceId,
    typeId: "type-1",
    number: 7,
    key: "PRJ-7",
    title: "Created item",
    description: null,
    stateId: "state-1",
    priority: null,
    assigneeId: null,
    requesterId: null,
    parentId: null,
    serviceId: null,
    cycleId: null,
    moduleId: null,
    estimatePointId: null,
    slaStartedAt: null,
    slaPolicyVersionId: null,
    firstResponseAt: null,
    resolvedAt: null,
    position: "1",
    customerVisibility: "private",
    startDate: null,
    dueDate: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    createdAt: "2026-12-19T08:30:00.000Z",
    updatedAt: "2026-12-19T08:30:00.000Z",
    ...overrides,
  };
}

function liveRow(overrides: Record<string, unknown> = {}) {
  return {
    ...rowReceipt(),
    createdAt: new Date("2026-12-19T08:30:00.000Z"),
    updatedAt: new Date("2026-12-19T08:30:00.000Z"),
    ...overrides,
  };
}

function context(input: {
  body: unknown;
  params: Record<string, string>;
}): Context {
  const values: Record<string, unknown> = {
    workspaceId,
    userId: "user-1",
    session: null,
  };
  return {
    req: {
      json: async () => input.body,
      param: (name: string) => input.params[name],
    },
    get: (key: string) => values[key],
  } as unknown as Context;
}

const identity = { personId: "person-1", userId: "user-1", side: "staff" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveIdentity.mockResolvedValue(identity);
  mocks.ancestors.mockResolvedValue([]);
  mocks.ownerTeam.mockResolvedValue(null);
  mocks.reaches.mockReturnValue(true);
  mocks.can.mockReturnValue(true);
  mocks.projectState.mockResolvedValue({
    archivedAt: null,
    deletedAt: null,
    organisationId: "org-1",
  });
  mocks.rowById.mockResolvedValue(liveRow());
  mocks.rowByKey.mockResolvedValue(liveRow());
  mocks.assertCapability.mockResolvedValue(undefined);
  mocks.keyAlias.mockResolvedValue(false);
});

const createBody = { typeId: "type-1", title: "Created item" };

describe("work item create replay hardening (M6)", () => {
  function invoke(replay: unknown, body: unknown = createBody) {
    return revalidateCreateWorkItemReplay(
      context({ body, params: { projectId } }),
      replay,
    );
  }

  it("passes while reach and capabilities hold", async () => {
    await expect(invoke(rowReceipt())).resolves.toBeUndefined();
  });

  it("fails closed 409 on a malformed receipt", async () => {
    await expect(invoke({ nope: true })).rejects.toMatchObject({ status: 409 });
  });

  it("fails closed 409 when the receipt names another project than the path", async () => {
    await expect(
      invoke(rowReceipt({ projectId: "project-other" })),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("404s when the row no longer resolves by its stable id", async () => {
    mocks.rowById.mockResolvedValue(null);
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
  });

  it("404s when the row is deleted", async () => {
    mocks.rowById.mockResolvedValue(liveRow({ deletedAt: new Date() }));
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
  });

  it("fails closed 409 when the stable id now binds a different key", async () => {
    mocks.rowById.mockResolvedValue(liveRow({ key: "PRJ-99" }));
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 409 });
  });

  it("accepts a real rekeyed move through its persisted alias when the item stays reachable", async () => {
    mocks.rowById.mockResolvedValue(
      liveRow({ key: "TGT-9", projectId: "project-2" }),
    );
    mocks.keyAlias.mockResolvedValue(true);

    await expect(invoke(rowReceipt())).resolves.toBeUndefined();

    expect(mocks.keyAlias).toHaveBeenCalledWith("PRJ-7", "wi-1");
    expect(mocks.reaches).toHaveBeenCalledWith(
      identity,
      expect.objectContaining({ projectId: "project-2" }),
    );
    expect(mocks.can).toHaveBeenCalledWith(
      identity,
      "work_item:create",
      "project",
      expect.objectContaining({
        projectId,
        workItemProjectId: projectId,
      }),
    );
  });

  it("404s a real rekeyed move into a project outside the caller's reach", async () => {
    mocks.rowById.mockResolvedValue(
      liveRow({ key: "TGT-9", projectId: "project-2" }),
    );
    mocks.keyAlias.mockResolvedValue(true);
    mocks.reaches.mockImplementation(
      (_identity: unknown, facts: { projectId: string }) =>
        facts.projectId !== "project-2",
    );

    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it("checks reach before receipt key consistency for a moved item", async () => {
    mocks.rowById.mockResolvedValue(
      liveRow({ key: "TGT-9", projectId: "project-2" }),
    );
    mocks.reaches.mockReturnValue(false);

    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
    expect(mocks.keyAlias).not.toHaveBeenCalled();
  });

  it("checks initial-field authority against the original project after a move", async () => {
    mocks.rowById.mockResolvedValue(
      liveRow({ key: "TGT-9", projectId: "project-2" }),
    );
    mocks.keyAlias.mockResolvedValue(true);
    mocks.can.mockImplementation(
      (
        _identity: unknown,
        capability: string,
        _scope: unknown,
        target: { projectId?: string },
      ) =>
        !(capability === "work_item:update" && target.projectId === projectId),
    );

    await expect(
      invoke(rowReceipt(), { ...createBody, labelIds: ["label-1"] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.can).toHaveBeenCalledWith(
      identity,
      "work_item:update",
      "work_item",
      expect.objectContaining({
        projectId,
        workItemProjectId: projectId,
      }),
    );
  });

  it("404s when the containing project is gone", async () => {
    mocks.projectState.mockResolvedValue(null);
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
  });

  it("404s when the item moved outside the caller's reach", async () => {
    mocks.reaches.mockReturnValue(false);
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
  });

  it("403s when the destination stays reachable but work_item:read is denied", async () => {
    mocks.ownerTeam.mockResolvedValue("team-1");
    mocks.reaches.mockReturnValue(true);
    mocks.can.mockImplementation(
      (_identity: unknown, capability: string) =>
        capability !== "work_item:read",
    );

    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 403 });
    expect(mocks.reaches).toHaveBeenCalledWith(
      identity,
      expect.objectContaining({ ownerTeamId: "team-1" }),
    );
    expect(mocks.can).toHaveBeenCalledWith(
      identity,
      "work_item:read",
      "work_item",
      expect.objectContaining({
        projectId,
        workItemProjectId: projectId,
        workItemId: "wi-1",
        workspaceId,
      }),
    );
  });

  it("403s when the caller lost work_item:create", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) => capability !== "work_item:create",
    );
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 403 });
  });

  it("403s when the body set priority and work_item:set_priority is revoked", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) =>
        capability !== "work_item:set_priority",
    );
    await expect(
      invoke(rowReceipt(), { ...createBody, priority: "high" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("passes a priority-setting body while set_priority holds", async () => {
    await expect(
      invoke(rowReceipt(), { ...createBody, priority: "high" }),
    ).resolves.toBeUndefined();
  });

  it("403s when the body set labels and work_item:update is revoked", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) => capability !== "work_item:update",
    );
    await expect(
      invoke(rowReceipt(), { ...createBody, labelIds: ["label-1"] }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("403s when the body assigned another person and work_item:assign is revoked", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) => capability !== "work_item:assign",
    );
    await expect(
      invoke(rowReceipt(), { ...createBody, assigneeId: "person-other" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("passes a self-assigning body with work_item:update alone", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) => capability !== "work_item:assign",
    );
    await expect(
      invoke(rowReceipt(), { ...createBody, assigneeId: "person-1" }),
    ).resolves.toBeUndefined();
  });

  it("403s a self-assigning body when even work_item:update is revoked", async () => {
    mocks.can.mockImplementation(
      (_i: unknown, capability: string) =>
        capability !== "work_item:assign" && capability !== "work_item:update",
    );
    await expect(
      invoke(rowReceipt(), { ...createBody, assigneeId: "person-1" }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("work item update replay hardening (M6)", () => {
  function invoke(replay: unknown, body: unknown = { title: "Renamed" }) {
    return revalidateUpdateWorkItemReplay(
      context({ body, params: { key: "PRJ-7" } }),
      replay,
    );
  }

  it("passes while the receipt binds the live row", async () => {
    await expect(invoke(rowReceipt())).resolves.toBeUndefined();
    expect(mocks.assertCapability).not.toHaveBeenCalled();
  });

  it("re-checks work_item:set_priority when the body set priority", async () => {
    await expect(
      invoke(rowReceipt(), { priority: "urgent" }),
    ).resolves.toBeUndefined();
    expect(mocks.assertCapability).toHaveBeenCalledWith(
      workspaceId,
      "user-1",
      "work_item:set_priority",
      { kind: "session" },
    );
  });

  it("propagates the 403 when set_priority is revoked", async () => {
    const { HTTPException } = await import("hono/http-exception");
    mocks.assertCapability.mockRejectedValue(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );
    await expect(
      invoke(rowReceipt(), { priority: "urgent" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("fails closed 409 when the receipt id does not match the live row", async () => {
    await expect(invoke(rowReceipt({ id: "wi-other" }))).rejects.toMatchObject({
      status: 409,
    });
  });

  it("fails closed 409 on a malformed receipt", async () => {
    await expect(invoke({ nope: true })).rejects.toMatchObject({ status: 409 });
  });

  it("404s when the row is gone", async () => {
    mocks.rowByKey.mockResolvedValue(null);
    await expect(invoke(rowReceipt())).rejects.toMatchObject({ status: 404 });
  });
});
