import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveIdentity: vi.fn(),
  resolveIdentityIfActive: vi.fn(),
  loadTargetByKey: vi.fn(),
  loadTargetByApprovalId: vi.fn(),
  loadRequestFacts: vi.fn(),
  resolveFeatureFlag: vi.fn(),
  isCabTeamMember: vi.fn(),
  listApprovalRows: vi.fn(),
  hasWorkItemReach: vi.fn(),
  hasApprovalCapability: vi.fn(),
  canWithdrawApproval: vi.fn(),
}));

vi.mock("../../../apps/api/src/approval/repository", () => ({
  canWithdrawApproval: mocks.canWithdrawApproval,
  hasApprovalCapability: mocks.hasApprovalCapability,
  hasWorkItemReach: mocks.hasWorkItemReach,
  isCabTeamMember: mocks.isCabTeamMember,
  listApprovalRows: mocks.listApprovalRows,
  loadApprovalRequestFacts: mocks.loadRequestFacts,
  loadApprovalTargetByApprovalId: mocks.loadTargetByApprovalId,
  loadApprovalTargetByKey: mocks.loadTargetByKey,
  resolveApprovalFeatureFlag: mocks.resolveFeatureFlag,
  resolveApprovalIdentity: mocks.resolveIdentity,
  resolveApprovalIdentityIfActive: mocks.resolveIdentityIfActive,
}));

import {
  createdApprovalReceiptMatches,
  decidedApprovalReceiptMatches,
  revalidateCreateApprovalReplay,
  revalidateDecideApprovalReplay,
  revalidateWithdrawApprovalReplay,
  withdrawnApprovalReceiptMatches,
} from "../../../apps/api/src/approval/replay";
import {
  corruptingIdempotencyStore,
  createParkedReplayHarness,
  keyedReplayRequest,
} from "../helpers/parked-replay";

const workspaceId = "workspace-1";
const requesterPersonId = "person-requester";
const approverPersonId = "person-approver";
const createdAt = new Date("2026-12-19T08:30:00.000Z");
const expiresAt = new Date("2026-12-26T08:30:00.000Z");
const decidedAt = new Date("2026-12-19T09:30:00.000Z");

const identity = {
  side: "staff",
  credential: "session",
  userId: "user-1",
  personId: requesterPersonId,
  authority: {},
};
const approverIdentity = {
  side: "customer",
  credential: "session",
  userId: "user-approver",
  personId: approverPersonId,
  authority: {},
};
const target = {
  workItemId: "wi-1",
  workItemKey: "SUP-1",
  title: "Approval target",
  workspaceId,
  projectId: "project-1",
  organisationId: "org-1",
  requesterId: null,
  isPrivate: false,
  reachFacts: {
    projectId: "project-1",
    workspaceId,
    organisationId: "org-1",
    ancestorProjectIds: [],
  },
};

function approvalRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "approval-1",
    workItemId: "wi-1",
    workItemKey: "SUP-1",
    workItemTitle: "Approval target",
    transitionId: "transition-1",
    kind: "customer",
    state: "pending",
    createdAt,
    expiresAt,
    reminder50SentAt: null,
    reminder90SentAt: null,
    decidedAt: null,
    decisionNote: null,
    requesterId: requesterPersonId,
    requesterName: "Requester",
    approverId: approverPersonId,
    approverName: "Approver",
    approverUserId: "user-approver",
    ...overrides,
  };
}

function approvalReceipt(overrides: Record<string, unknown> = {}) {
  const { row: rowOverrides, ...receiptOverrides } = overrides;
  const row = approvalRow(rowOverrides as Record<string, unknown>);
  return {
    id: row.id,
    workItemId: row.workItemId,
    workItemKey: row.workItemKey,
    workItemTitle: row.workItemTitle,
    transitionId: row.transitionId,
    kind: row.kind,
    state: row.state,
    requester: { id: row.requesterId, displayName: row.requesterName },
    approver: { id: row.approverId, displayName: row.approverName },
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: (row.decidedAt as Date | null)?.toISOString() ?? null,
    decisionNote: row.decisionNote,
    approverReachLost: false,
    canWithdraw: true,
    ...receiptOverrides,
  } as Record<string, unknown>;
}

function createReceipt() {
  return approvalReceipt();
}

function decideReceipt(note: string | null = "Looks correct") {
  return {
    ...approvalReceipt({
      row: {
        state: "approved",
        decidedAt,
        decisionNote: note,
      },
    }),
    canWithdraw: false,
  };
}

function withdrawReceipt() {
  return {
    ...approvalReceipt({
      row: {
        state: "withdrawn",
        decidedAt,
      },
    }),
    canWithdraw: false,
  };
}

function context(input: {
  body?: unknown;
  id?: string;
  key?: string;
  session?: unknown;
}): Context {
  const session =
    input.session === undefined
      ? { id: "session-1", impersonatedBy: null }
      : input.session;
  return {
    req: {
      json: async () => input.body,
      param: (name: string) =>
        name === "id" ? input.id : name === "key" ? input.key : undefined,
    },
    get: (name: string) => {
      if (name === "userId") return "user-1";
      if (name === "session") return session;
      return undefined;
    },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "approval_replay_result_unavailable",
  });
}

function mockCreateRow(row = approvalRow()) {
  mocks.listApprovalRows.mockResolvedValue([row]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveIdentity.mockResolvedValue(identity);
  mocks.resolveIdentityIfActive.mockResolvedValue(approverIdentity);
  mocks.loadTargetByKey.mockResolvedValue(target);
  mocks.loadTargetByApprovalId.mockResolvedValue(target);
  mocks.loadRequestFacts.mockResolvedValue({
    type: { typeId: "type-1", workflowId: "workflow-1", isChange: false },
    approver: { userId: "user-approver", side: "customer" },
    expiryDays: 7,
  });
  mocks.resolveFeatureFlag.mockResolvedValue({ enabled: true });
  mocks.isCabTeamMember.mockResolvedValue(true);
  mocks.hasWorkItemReach.mockResolvedValue(true);
  mocks.hasApprovalCapability.mockReturnValue(true);
  mocks.canWithdrawApproval.mockResolvedValue({
    authorized: true,
    actionable: false,
  });
  mockCreateRow();
});

describe("approval creation replay authority", () => {
  const body = {
    transitionId: "transition-1",
    kind: "customer",
    approverId: approverPersonId,
  };

  it("revalidates live requester and named-approver authority before preserving a valid receipt", async () => {
    await expect(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.loadTargetByKey).toHaveBeenCalledExactlyOnceWith(
      identity,
      "SUP-1",
    );
    expect(mocks.loadRequestFacts).toHaveBeenCalledExactlyOnceWith(
      identity,
      target.workItemId,
      workspaceId,
      approverPersonId,
    );
    expect(mocks.resolveIdentityIfActive).toHaveBeenCalledExactlyOnceWith(
      "user-approver",
    );
    expect(mocks.listApprovalRows).toHaveBeenCalledOnce();
  });

  it("denies after requester reach or capability narrowing", async () => {
    mocks.hasWorkItemReach.mockResolvedValueOnce(false);
    await expect(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });

    vi.clearAllMocks();
    mocks.hasWorkItemReach.mockResolvedValue(true);
    mocks.hasApprovalCapability.mockReturnValue(false);
    await expect(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("denies when the named approver is inactive or no longer reachable", async () => {
    mocks.loadRequestFacts.mockResolvedValueOnce({
      type: { typeId: "type-1", workflowId: "workflow-1", isChange: false },
      approver: undefined,
      expiryDays: 7,
    });
    await expect(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });

    mocks.hasWorkItemReach
      .mockReset()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("denies a CAB replay when live CAB membership is gone", async () => {
    const cabBody = { ...body, kind: "cab" };
    mocks.loadRequestFacts.mockResolvedValue({
      type: { typeId: "type-1", workflowId: "workflow-1", isChange: true },
      approver: { userId: "user-approver", side: "staff" },
      expiryDays: 7,
    });
    mocks.isCabTeamMember.mockResolvedValue(false);
    await expect(
      revalidateCreateApprovalReplay(
        context({ body: cabBody, key: "SUP-1" }),
        approvalReceipt({ row: { kind: "cab" } }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("fails closed for malformed, request-mismatched, or row-mismatched receipts", async () => {
    for (const candidate of [
      undefined,
      "not json",
      { ...createReceipt(), extra: true },
      { ...createReceipt(), state: "approved" },
      { ...createReceipt(), transitionId: "transition-2" },
      { ...createReceipt(), workItemKey: "OTHER-1" },
    ]) {
      await expectUnavailable(
        revalidateCreateApprovalReplay(
          context({ body, key: "SUP-1" }),
          candidate,
        ),
      );
    }
    mockCreateRow(approvalRow({ approverId: "person-other" }));
    await expectUnavailable(
      revalidateCreateApprovalReplay(
        context({ body, key: "SUP-1" }),
        createReceipt(),
      ),
    );
  });
});

describe("approval decision replay authority", () => {
  const body = { action: "approve", note: "Looks correct" };
  const decidedRow = approvalRow({
    state: "approved",
    decidedAt,
    decisionNote: "Looks correct",
  });

  beforeEach(() => {
    mocks.resolveIdentity.mockResolvedValue(approverIdentity);
    mocks.listApprovalRows.mockResolvedValue([decidedRow]);
  });

  it("revalidates session, reach, capability, and terminal row evidence", async () => {
    await expect(
      revalidateDecideApprovalReplay(
        context({ body, id: "approval-1" }),
        decideReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.loadTargetByApprovalId).toHaveBeenCalledExactlyOnceWith(
      "approval-1",
      approverIdentity,
    );
    expect(mocks.listApprovalRows).toHaveBeenCalledOnce();
  });

  it("denies an impersonated or missing session without touching receipt evidence", async () => {
    for (const session of [
      null,
      { id: "session-1", impersonatedBy: "admin" },
    ]) {
      await expect(
        revalidateDecideApprovalReplay(
          context({ body, id: "approval-1", session }),
          decideReceipt(),
        ),
      ).rejects.toMatchObject({ status: 403, message: "session_required" });
    }
    expect(mocks.loadTargetByApprovalId).not.toHaveBeenCalled();
  });

  it("denies after approver reach, decide capability, or CAB membership narrowing", async () => {
    mocks.hasWorkItemReach.mockResolvedValue(false);
    await expect(
      revalidateDecideApprovalReplay(
        context({ body, id: "approval-1" }),
        decideReceipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });

    mocks.hasWorkItemReach.mockResolvedValue(true);
    mocks.loadTargetByApprovalId.mockResolvedValue(target);
    mocks.listApprovalRows.mockResolvedValue([
      approvalRow({ ...decidedRow, kind: "cab" }),
    ]);
    mocks.hasApprovalCapability.mockReturnValue(true);
    mocks.isCabTeamMember.mockResolvedValue(false);
    await expect(
      revalidateDecideApprovalReplay(context({ body, id: "approval-1" }), {
        ...decideReceipt(),
        kind: "cab",
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("fails closed for malformed, action-mismatched, or terminal-row-mismatched receipts", async () => {
    for (const candidate of [
      undefined,
      { ...decideReceipt(), extra: true },
      { ...decideReceipt(), state: "rejected" },
      { ...decideReceipt(), decisionNote: "different" },
      { ...decideReceipt(), decidedAt: null },
    ]) {
      await expectUnavailable(
        revalidateDecideApprovalReplay(
          context({ body, id: "approval-1" }),
          candidate,
        ),
      );
    }
    mocks.listApprovalRows.mockResolvedValueOnce([
      approvalRow({
        state: "approved",
        decidedAt: new Date("2026-12-19T09:30:00.001Z"),
        decisionNote: "Looks correct",
      }),
    ]);
    await expectUnavailable(
      revalidateDecideApprovalReplay(
        context({ body, id: "approval-1" }),
        decideReceipt(),
      ),
    );
  });

  it("compares decision notes in PostgreSQL's UTF-8 stored form", () => {
    const unpaired = "Approved \uD800 now";
    const stored = Buffer.from(unpaired, "utf8").toString("utf8");
    expect(
      decidedApprovalReceiptMatches({
        receipt: decideReceipt(stored),
        approvalId: "approval-1",
        body: { action: "approve", note: unpaired },
        approverPersonId,
      }),
    ).toBeDefined();
  });
});

describe("approval withdrawal replay authority", () => {
  const withdrawnRow = approvalRow({
    state: "withdrawn",
    decidedAt,
  });

  beforeEach(() => {
    mocks.listApprovalRows.mockResolvedValue([withdrawnRow]);
  });

  it("revalidates requester withdrawal authority against the terminal row", async () => {
    await expect(
      revalidateWithdrawApprovalReplay(
        context({ id: "approval-1" }),
        withdrawReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.canWithdrawApproval).toHaveBeenCalledExactlyOnceWith(
      withdrawnRow,
      identity,
      target,
      { allowInstanceAdmin: false },
    );
  });

  it("denies when live requester authority is gone", async () => {
    mocks.canWithdrawApproval.mockResolvedValue({
      authorized: false,
      actionable: false,
    });
    await expect(
      revalidateWithdrawApprovalReplay(
        context({ id: "approval-1" }),
        withdrawReceipt(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("fails closed for malformed or terminal-row-mismatched withdrawal receipts", async () => {
    for (const candidate of [
      undefined,
      { ...withdrawReceipt(), extra: true },
      { ...withdrawReceipt(), state: "approved" },
      { ...withdrawReceipt(), decisionNote: "changed" },
    ]) {
      await expectUnavailable(
        revalidateWithdrawApprovalReplay(
          context({ id: "approval-1" }),
          candidate,
        ),
      );
    }
    mocks.listApprovalRows.mockResolvedValueOnce([
      approvalRow({ state: "withdrawn", decidedAt: null }),
    ]);
    await expectUnavailable(
      revalidateWithdrawApprovalReplay(
        context({ id: "approval-1" }),
        withdrawReceipt(),
      ),
    );
  });

  it("strictly attributes create and withdraw receipts in their pure validators", () => {
    expect(
      createdApprovalReceiptMatches({
        receipt: createReceipt(),
        key: "SUP-1",
        body: {
          transitionId: "transition-1",
          kind: "customer",
          approverId: approverPersonId,
        },
        requesterPersonId,
      }),
    ).toBeDefined();
    expect(
      withdrawnApprovalReceiptMatches({
        receipt: withdrawReceipt(),
        approvalId: "approval-1",
        requesterPersonId,
      }),
    ).toBeDefined();
    expect(
      withdrawnApprovalReceiptMatches({
        receipt: { ...withdrawReceipt(), canWithdraw: true },
        approvalId: "approval-1",
        requesterPersonId,
      }),
    ).toBeUndefined();
  });
});

describe("parked approval replay middleware contract", () => {
  it("replays an authorized exact approval decision byte-for-byte with no duplicate write", async () => {
    mocks.listApprovalRows.mockResolvedValue([
      approvalRow({
        state: "approved",
        decidedAt,
        decisionNote: "Looks correct",
      }),
    ]);
    mocks.resolveIdentity.mockResolvedValue(approverIdentity);
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/approvals/approval-1/decide",
      routePath: "/api/approvals/:id/decide",
      response: decideReceipt(),
      revalidate: revalidateDecideApprovalReplay,
      context: (c) => {
        c.set("session", { id: "session-1", impersonatedBy: null });
      },
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/approvals/approval-1/decide",
        key: "approval-decide-replay-test",
        body: { action: "approve", note: "Looks correct" },
      });

    const first = await send();
    const second = await send();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect(harness.writes()).toBe(1);
  });

  it("returns denial without the replay header or cached body after approval authority narrows", async () => {
    mocks.listApprovalRows.mockResolvedValue([
      approvalRow({
        state: "approved",
        decidedAt,
        decisionNote: "Looks correct",
      }),
    ]);
    mocks.resolveIdentity.mockResolvedValue(approverIdentity);
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/approvals/approval-1/decide",
      routePath: "/api/approvals/:id/decide",
      response: decideReceipt(),
      revalidate: revalidateDecideApprovalReplay,
      context: (c) => {
        c.set("session", { id: "session-1", impersonatedBy: null });
      },
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/approvals/approval-1/decide",
        key: "approval-decide-denial-test",
        body: { action: "approve", note: "Looks correct" },
      });
    expect((await send()).status).toBe(200);
    mocks.hasWorkItemReach.mockResolvedValueOnce(false);

    const replay = await send();
    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(await replay.text()).not.toContain("approval-1");
    expect(harness.writes()).toBe(1);
  });

  it("returns 409 without the replay header for malformed or mismatched approval receipts", async () => {
    for (const stored of [
      "{not-json",
      JSON.stringify({ ...withdrawReceipt(), state: "approved" }),
    ]) {
      mocks.listApprovalRows.mockResolvedValue([
        approvalRow({ state: "withdrawn", decidedAt }),
      ]);
      const harness = createParkedReplayHarness({
        method: "post",
        path: "/api/approvals/approval-1/withdraw",
        routePath: "/api/approvals/:id/withdraw",
        response: withdrawReceipt(),
        revalidate: revalidateWithdrawApprovalReplay,
        store: corruptingIdempotencyStore(stored),
        context: (c) => {
          c.set("session", { id: "session-1", impersonatedBy: null });
        },
      });
      const send = () =>
        keyedReplayRequest({
          app: harness.app,
          method: "POST",
          path: "/api/approvals/approval-1/withdraw",
          key: `approval-withdraw-corrupt-${stored.length}`,
        });
      expect((await send()).status).toBe(200);
      const replay = await send();
      expect(replay.status).toBe(409);
      expect(await replay.text()).toBe("approval_replay_result_unavailable");
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      expect(harness.writes()).toBe(1);
    }
  });

  it("replays an authorized approval creation exact retry without a duplicate write", async () => {
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/work-items/SUP-1/approvals",
      routePath: "/api/work-items/:key/approvals",
      response: createReceipt(),
      revalidate: revalidateCreateApprovalReplay,
      context: (c) => {
        c.set("session", { id: "session-1", impersonatedBy: null });
      },
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/work-items/SUP-1/approvals",
        key: "approval-create-replay-test",
        body: {
          transitionId: "transition-1",
          kind: "customer",
          approverId: approverPersonId,
        },
      });
    expect((await send()).status).toBe(200);
    const replay = await send();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(harness.writes()).toBe(1);
  });
});
