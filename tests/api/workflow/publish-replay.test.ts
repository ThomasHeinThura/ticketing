import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveIdentity: vi.fn(),
  assertCapability: vi.fn(),
  findWorkspace: vi.fn(),
  hasCompleteReach: vi.fn(),
  findVersion: vi.fn(),
  listTransitions: vi.fn(),
}));

vi.mock("../../../apps/api/src/permissions/resolve-identity", () => ({
  resolveIdentity: mocks.resolveIdentity,
}));
vi.mock("../../../apps/api/src/utils/require-workspace-capability", () => ({
  assertCallerHasCapability: mocks.assertCapability,
  capabilityCredential: () => undefined,
}));
vi.mock("../../../apps/api/src/workflow/repository", () => ({
  findWorkflowVersion: mocks.findVersion,
  findWorkflowWorkspaceId: mocks.findWorkspace,
  hasCompleteWorkflowProjectReach: mocks.hasCompleteReach,
  listVersionTransitions: mocks.listTransitions,
}));

import {
  publishedWorkflowReceiptMatches,
  publishedWorkflowRowsMatch,
  revalidatePublishWorkflowReplay,
} from "../../../apps/api/src/workflow/publish-replay";
import {
  corruptingIdempotencyStore,
  createParkedReplayHarness,
  keyedReplayRequest,
} from "../helpers/parked-replay";

const workspaceId = "workspace-1";
const workflowId = "workflow-1";
const versionNumber = 3;
const createdAt = new Date("2026-12-19T08:30:00.000Z");
const updatedAt = new Date("2026-12-19T08:31:00.000Z");
const publishedAt = new Date("2026-12-19T08:32:00.000Z");
const identity = {
  side: "staff",
  credential: "session",
  userId: "user-1",
  personId: "person-1",
  authority: {},
};

function transitionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "transition-1",
    versionId: "version-1",
    fromStateTemplateId: "state-draft",
    toStateTemplateId: "state-live",
    roleId: null,
    notePolicy: "none",
    noteVisibility: "internal",
    requiresApproval: false,
    approvalPolicy: null,
    requiresCab: false,
    isReopen: false,
    guards: [{ kind: "field", field: "resolution" }],
    effects: [],
    createdAt,
    updatedAt,
    ...overrides,
  };
}

function versionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "version-1",
    workflowId,
    number: versionNumber,
    publishedAt,
    publishedBy: "user-1",
    createdAt,
    updatedAt,
    ...overrides,
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  const row = versionRow();
  const transition = transitionRow();
  return {
    id: row.id,
    workflowId: row.workflowId,
    number: row.number,
    publishedAt: row.publishedAt.toISOString(),
    publishedBy: row.publishedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    transitions: [
      {
        id: transition.id,
        versionId: transition.versionId,
        fromStateTemplateId: transition.fromStateTemplateId,
        toStateTemplateId: transition.toStateTemplateId,
        roleId: transition.roleId,
        notePolicy: transition.notePolicy,
        noteVisibility: transition.noteVisibility,
        requiresApproval: transition.requiresApproval,
        approvalPolicy: transition.approvalPolicy,
        requiresCab: transition.requiresCab,
        isReopen: transition.isReopen,
        guards: transition.guards,
        effects: transition.effects,
        createdAt: transition.createdAt.toISOString(),
        updatedAt: transition.updatedAt.toISOString(),
      },
    ],
    ...overrides,
  };
}

function context(): Context {
  return {
    req: {
      param: (name: string) =>
        name === "id"
          ? workflowId
          : name === "number"
            ? String(versionNumber)
            : undefined,
    },
    get: (name: string) => {
      if (name === "userId") return "user-1";
      if (name === "session") return null;
      if (name === "workspaceId") return workspaceId;
      return undefined;
    },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "workflow_publish_replay_result_unavailable",
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveIdentity.mockResolvedValue(identity);
  mocks.assertCapability.mockResolvedValue(undefined);
  mocks.findWorkspace.mockResolvedValue({ workspaceId });
  mocks.hasCompleteReach.mockResolvedValue(true);
  mocks.findVersion.mockResolvedValue(versionRow());
  mocks.listTransitions.mockResolvedValue([transitionRow()]);
});

describe("workflow publish replay evidence and live authority", () => {
  it("rechecks workflow management and complete project reach before preserving a valid receipt", async () => {
    await expect(
      revalidatePublishWorkflowReplay(context(), receipt()),
    ).resolves.toBeUndefined();
    expect(mocks.assertCapability).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      "user-1",
      "workflow:manage",
      undefined,
    );
    expect(mocks.hasCompleteReach).toHaveBeenCalledExactlyOnceWith(
      identity,
      workflowId,
    );
    expect(mocks.findVersion).toHaveBeenCalledExactlyOnceWith(
      identity,
      workflowId,
      versionNumber,
    );
    expect(mocks.listTransitions).toHaveBeenCalledExactlyOnceWith(
      identity,
      "version-1",
    );
  });

  it("denies after complete project reach is narrowed", async () => {
    mocks.hasCompleteReach.mockResolvedValue(false);
    await expect(
      revalidatePublishWorkflowReplay(context(), receipt()),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.findVersion).not.toHaveBeenCalled();
  });

  it("denies after workflow-management capability is revoked", async () => {
    mocks.assertCapability.mockRejectedValue(
      new HTTPException(403, { message: "Insufficient permissions" }),
    );
    await expect(
      revalidatePublishWorkflowReplay(context(), receipt()),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.hasCompleteReach).not.toHaveBeenCalled();
  });

  it("hides an unreachable or deleted workflow and version", async () => {
    mocks.findWorkspace.mockResolvedValue(undefined);
    await expect(
      revalidatePublishWorkflowReplay(context(), receipt()),
    ).rejects.toMatchObject({ status: 404 });

    mocks.findWorkspace.mockResolvedValue({ workspaceId });
    mocks.findVersion.mockResolvedValue(null);
    await expect(
      revalidatePublishWorkflowReplay(context(), receipt()),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("fails closed for malformed, wrong-path, or dry-run-shaped parked bodies", async () => {
    for (const candidate of [
      undefined,
      "not json",
      { valid: true, errors: [] },
      { ...receipt(), extra: true },
      { ...receipt(), workflowId: "workflow-other" },
      { ...receipt(), number: versionNumber + 1 },
      { ...receipt(), publishedAt: null },
    ]) {
      await expectUnavailable(
        revalidatePublishWorkflowReplay(context(), candidate),
      );
    }
    expect(mocks.resolveIdentity).not.toHaveBeenCalled();
  });

  it("fails closed when immutable publication rows no longer match the receipt", async () => {
    const row = versionRow();
    const transition = transitionRow();
    for (const mismatch of [
      { ...row, publishedAt: new Date("2026-12-19T08:32:00.001Z") },
      { ...row, publishedBy: "user-other" },
      { ...row, updatedAt: new Date("2026-12-19T08:31:00.001Z") },
    ]) {
      mocks.findVersion.mockResolvedValueOnce(mismatch);
      await expectUnavailable(
        revalidatePublishWorkflowReplay(context(), receipt()),
      );
    }
    for (const mismatch of [
      { ...transition, toStateTemplateId: "state-other" },
      { ...transition, guards: [{ kind: "changed" }] },
      { ...transition, updatedAt: new Date("2026-12-19T08:31:00.001Z") },
    ]) {
      mocks.listTransitions.mockResolvedValueOnce([mismatch]);
      await expectUnavailable(
        revalidatePublishWorkflowReplay(context(), receipt()),
      );
    }
  });

  it("compares transitions as an id-keyed set and rejects duplicate rows", () => {
    expect(
      publishedWorkflowRowsMatch({
        receipt: receipt() as never,
        version: versionRow() as never,
        transitions: [transitionRow() as never],
      }),
    ).toBe(true);
    expect(
      publishedWorkflowRowsMatch({
        receipt: receipt() as never,
        version: versionRow() as never,
        transitions: [transitionRow() as never, transitionRow() as never],
      }),
    ).toBe(false);
    expect(
      publishedWorkflowReceiptMatches({
        receipt: receipt(),
        workflowId,
        number: versionNumber,
      }),
    ).toBeDefined();
  });
});

describe("parked workflow publish replay middleware contract", () => {
  function harness(
    store?: Parameters<typeof createParkedReplayHarness>[0]["store"],
  ) {
    return createParkedReplayHarness({
      method: "post",
      path: `/api/workflows/${workflowId}/versions/${versionNumber}/publish`,
      routePath: "/api/workflows/:id/versions/:number/publish",
      response: receipt(),
      revalidate: revalidatePublishWorkflowReplay,
      store,
      context: (c) => {
        c.set("workspaceId", workspaceId);
        c.set("session", null);
      },
    });
  }

  function send(parked: ReturnType<typeof harness>, key: string) {
    return keyedReplayRequest({
      app: parked.app,
      method: "POST",
      path: `/api/workflows/${workflowId}/versions/${versionNumber}/publish`,
      key,
    });
  }

  it("returns an authorized exact retry byte-for-byte with the replay header and no duplicate publish", async () => {
    const parked = harness();
    const first = await send(parked, "workflow-publish-replay-test");
    const second = await send(parked, "workflow-publish-replay-test");

    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect(parked.writes()).toBe(1);
    expect(mocks.hasCompleteReach).toHaveBeenCalledOnce();
  });

  it("returns denial without the replay header or cached body after project reach narrows", async () => {
    const parked = harness();
    expect((await send(parked, "workflow-publish-denial-test")).status).toBe(
      200,
    );
    mocks.hasCompleteReach.mockResolvedValueOnce(false);

    const replay = await send(parked, "workflow-publish-denial-test");
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(await replay.text()).not.toContain("version-1");
    expect(parked.writes()).toBe(1);
  });

  it("returns 409 without the replay header for malformed or mismatched stored receipts", async () => {
    for (const stored of [
      "{not-json",
      JSON.stringify({ ...receipt(), publishedBy: "user-other" }),
    ]) {
      const parked = harness(corruptingIdempotencyStore(stored));
      const key = `workflow-publish-corrupt-${stored.length}`;
      expect((await send(parked, key)).status).toBe(200);
      const replay = await send(parked, key);
      expect(replay.status).toBe(409);
      expect(await replay.text()).toBe(
        "workflow_publish_replay_result_unavailable",
      );
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      expect(parked.writes()).toBe(1);
    }
  });
});
