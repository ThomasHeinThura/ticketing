import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSubmission: vi.fn(),
  loadCreationPayload: vi.fn(),
  loadDestinationProject: vi.fn(),
  loadDuplicateTarget: vi.fn(),
  reaches: vi.fn(),
}));

vi.mock("../../../apps/api/src/intake/replay.repository", () => ({
  loadAcceptDestinationProject: mocks.loadDestinationProject,
  loadAcceptedCreationPayload: mocks.loadCreationPayload,
  loadDuplicateTargetProject: mocks.loadDuplicateTarget,
  loadSubmissionReplayRow: mocks.loadSubmission,
}));

import {
  acceptedSubmissionReceiptMatches,
  duplicateSubmissionReceiptMatches,
  revalidateAcceptSubmissionReplay,
  revalidateDuplicateSubmissionReplay,
} from "../../../apps/api/src/intake/replay";
import {
  corruptingIdempotencyStore,
  createParkedReplayHarness,
  keyedReplayRequest,
} from "../helpers/parked-replay";

const workspaceId = "workspace-1";
const organisationId = "org-1";
const projectId = "project-1";
const typeId = "type-1";
const ref = "SUB-42";
const acceptBodyValue = { projectId, workItemTypeId: typeId };
const duplicateBodyValue = { workItemId: "wi-target" };

function workItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "wi-target",
    key: "SUP-7",
    title: "Converted item",
    projectId,
    typeId,
    workspaceId,
    requesterId: "person-requester",
    ...overrides,
  };
}

function acceptReceipt(overrides: Record<string, unknown> = {}) {
  return { ref, state: "accepted", workItem: workItem(), ...overrides };
}

function duplicateReceipt(overrides: Record<string, unknown> = {}) {
  return { ref, state: "duplicate", workItem: workItem(), ...overrides };
}

function submission(overrides: Record<string, unknown> = {}) {
  return {
    id: "submission-1",
    state: "accepted",
    workItemId: "wi-target",
    requesterId: "person-requester",
    organisationId,
    ...overrides,
  };
}

function project(overrides: Record<string, unknown> = {}) {
  return { id: projectId, workspaceId, organisationId, ...overrides };
}

function duplicateTarget(overrides: Record<string, unknown> = {}) {
  return {
    itemTypeId: typeId,
    itemWorkspaceId: workspaceId,
    projectId,
    projectWorkspaceId: workspaceId,
    projectOrganisationId: organisationId,
    ...overrides,
  };
}

function context(input: { body: unknown; ref?: string }): Context {
  return {
    req: {
      json: async () => input.body,
      param: (name: string) =>
        name === "ref" ? (input.ref ?? ref) : undefined,
    },
    get: (name: string) => {
      if (name === "workspaceId") return workspaceId;
      if (name === "listReach") return { reaches: mocks.reaches };
      return undefined;
    },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "intake_replay_result_unavailable",
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.loadSubmission.mockResolvedValue(submission());
  mocks.loadCreationPayload.mockResolvedValue({
    key: "SUP-7",
    title: "Converted item",
  });
  mocks.loadDestinationProject.mockResolvedValue(project());
  mocks.loadDuplicateTarget.mockResolvedValue(duplicateTarget());
  mocks.reaches.mockResolvedValue(true);
});

describe("intake accept replay evidence and live authority", () => {
  it("validates immutable conversion evidence and rechecks live destination reach", async () => {
    await expect(
      revalidateAcceptSubmissionReplay(
        context({ body: acceptBodyValue }),
        acceptReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.loadSubmission).toHaveBeenCalledExactlyOnceWith(
      ref,
      workspaceId,
    );
    expect(mocks.loadCreationPayload).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      "wi-target",
    );
    expect(mocks.loadDestinationProject).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      projectId,
    );
    expect(mocks.reaches).toHaveBeenCalledExactlyOnceWith({
      projectId,
      workspaceId,
      organisationId,
    });
  });

  it("keeps destination reach removal as a hidden-target denial", async () => {
    mocks.reaches.mockResolvedValue(false);
    await expect(
      revalidateAcceptSubmissionReplay(
        context({ body: acceptBodyValue }),
        acceptReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
  });

  it("keeps a deleted or archived destination project as a hidden-target denial", async () => {
    mocks.loadDestinationProject.mockResolvedValue(undefined);
    await expect(
      revalidateAcceptSubmissionReplay(
        context({ body: acceptBodyValue }),
        acceptReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("fails closed for malformed or request-mismatched accept receipts", async () => {
    for (const candidate of [
      undefined,
      "not json",
      { ...acceptReceipt(), extra: true },
      { ...acceptReceipt(), state: "duplicate" },
      { ...acceptReceipt(), ref: "SUB-43" },
      {
        ...acceptReceipt(),
        workItem: { ...workItem(), projectId: "project-other" },
      },
      {
        ...acceptReceipt(),
        workItem: { ...workItem(), typeId: "type-other" },
      },
    ]) {
      await expectUnavailable(
        revalidateAcceptSubmissionReplay(
          context({ body: acceptBodyValue }),
          candidate,
        ),
      );
    }
    expect(mocks.loadSubmission).not.toHaveBeenCalled();
  });

  it("fails closed when terminal submission or immutable creation evidence does not match", async () => {
    for (const row of [
      submission({ state: "duplicate" }),
      submission({ workItemId: "wi-other" }),
      submission({ requesterId: "person-other" }),
    ]) {
      mocks.loadSubmission.mockResolvedValueOnce(row);
      await expectUnavailable(
        revalidateAcceptSubmissionReplay(
          context({ body: acceptBodyValue }),
          acceptReceipt(),
        ),
      );
    }
    for (const payload of [
      undefined,
      { key: "SUP-8", title: "Converted item" },
    ]) {
      mocks.loadCreationPayload.mockResolvedValueOnce(payload);
      await expectUnavailable(
        revalidateAcceptSubmissionReplay(
          context({ body: acceptBodyValue }),
          acceptReceipt(),
        ),
      );
    }
    mocks.loadDestinationProject.mockResolvedValueOnce(
      project({ organisationId: "org-other" }),
    );
    await expectUnavailable(
      revalidateAcceptSubmissionReplay(
        context({ body: acceptBodyValue }),
        acceptReceipt(),
      ),
    );
  });
});

describe("intake duplicate replay evidence and live authority", () => {
  beforeEach(() => {
    mocks.loadSubmission.mockResolvedValue(submission({ state: "duplicate" }));
  });

  it("validates terminal duplicate linkage and rechecks live target reach", async () => {
    await expect(
      revalidateDuplicateSubmissionReplay(
        context({ body: duplicateBodyValue }),
        duplicateReceipt(),
      ),
    ).resolves.toBeUndefined();
    expect(mocks.loadDuplicateTarget).toHaveBeenCalledExactlyOnceWith(
      workspaceId,
      "wi-target",
    );
    expect(mocks.reaches).toHaveBeenCalledExactlyOnceWith({
      projectId,
      workspaceId,
      organisationId,
    });
  });

  it("keeps target reach removal as a hidden-target denial", async () => {
    mocks.reaches.mockResolvedValue(false);
    await expect(
      revalidateDuplicateSubmissionReplay(
        context({ body: duplicateBodyValue }),
        duplicateReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a deleted or archived target as a hidden-target denial", async () => {
    mocks.loadDuplicateTarget.mockResolvedValue(undefined);
    await expect(
      revalidateDuplicateSubmissionReplay(
        context({ body: duplicateBodyValue }),
        duplicateReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("fails closed for malformed, request-mismatched, or evidence-mismatched duplicate receipts", async () => {
    for (const candidate of [
      undefined,
      { ...duplicateReceipt(), extra: true },
      { ...duplicateReceipt(), state: "accepted" },
      {
        ...duplicateReceipt(),
        workItem: { ...workItem(), id: "wi-other" },
      },
      {
        ...duplicateReceipt(),
        workItem: { ...workItem(), workspaceId: "workspace-other" },
      },
    ]) {
      await expectUnavailable(
        revalidateDuplicateSubmissionReplay(
          context({ body: duplicateBodyValue }),
          candidate,
        ),
      );
    }
    mocks.loadSubmission.mockResolvedValueOnce(
      submission({ state: "accepted" }),
    );
    await expectUnavailable(
      revalidateDuplicateSubmissionReplay(
        context({ body: duplicateBodyValue }),
        duplicateReceipt(),
      ),
    );
    for (const target of [
      duplicateTarget({ itemTypeId: "type-other" }),
      duplicateTarget({ itemWorkspaceId: "workspace-other" }),
      duplicateTarget({ projectOrganisationId: "org-other" }),
    ]) {
      mocks.loadDuplicateTarget.mockResolvedValueOnce(target);
      await expectUnavailable(
        revalidateDuplicateSubmissionReplay(
          context({ body: duplicateBodyValue }),
          duplicateReceipt(),
        ),
      );
    }
  });

  it("strictly attributes both pure receipt validators", () => {
    expect(
      acceptedSubmissionReceiptMatches({
        receipt: acceptReceipt(),
        ref,
        body: acceptBodyValue,
        workspaceId,
      }),
    ).toBeDefined();
    expect(
      acceptedSubmissionReceiptMatches({
        receipt: { ...acceptReceipt(), workItem: { ...workItem(), title: 1 } },
        ref,
        body: acceptBodyValue,
        workspaceId,
      }),
    ).toBeUndefined();
    expect(
      duplicateSubmissionReceiptMatches({
        receipt: duplicateReceipt(),
        ref,
        body: duplicateBodyValue,
        workspaceId,
      }),
    ).toBeDefined();
  });
});

describe("parked intake replay middleware contract", () => {
  function intakeContext(c: Context) {
    c.set("workspaceId", workspaceId);
    c.set("listReach", { reaches: mocks.reaches });
  }

  it("returns an authorized accept retry byte-for-byte with the replay header and no duplicate conversion", async () => {
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/workspaces/workspace-1/submissions/SUB-42/accept",
      routePath: "/api/workspaces/:workspaceId/submissions/:ref/accept",
      response: acceptReceipt(),
      revalidate: revalidateAcceptSubmissionReplay,
      context: intakeContext,
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/workspaces/workspace-1/submissions/SUB-42/accept",
        key: "intake-accept-replay-test",
        body: acceptBodyValue,
      });
    const first = await send();
    const second = await send();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.text()).toBe(await first.text());
    expect(harness.writes()).toBe(1);
  });

  it("returns denial without the replay header or cached body when destination reach narrows", async () => {
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/workspaces/workspace-1/submissions/SUB-42/accept",
      routePath: "/api/workspaces/:workspaceId/submissions/:ref/accept",
      response: acceptReceipt(),
      revalidate: revalidateAcceptSubmissionReplay,
      context: intakeContext,
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/workspaces/workspace-1/submissions/SUB-42/accept",
        key: "intake-accept-denial-test",
        body: acceptBodyValue,
      });
    expect((await send()).status).toBe(200);
    mocks.reaches.mockResolvedValueOnce(false);

    const replay = await send();
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(await replay.text()).not.toContain("SUP-7");
    expect(harness.writes()).toBe(1);
  });

  it("returns 409 without the replay header for malformed or mismatched intake receipts", async () => {
    for (const stored of [
      "{not-json",
      JSON.stringify({
        ...duplicateReceipt(),
        workItem: { ...workItem(), id: "wi-other" },
      }),
    ]) {
      mocks.loadSubmission.mockResolvedValue(
        submission({ state: "duplicate" }),
      );
      const harness = createParkedReplayHarness({
        method: "post",
        path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
        routePath: "/api/workspaces/:workspaceId/submissions/:ref/duplicate",
        response: duplicateReceipt(),
        revalidate: revalidateDuplicateSubmissionReplay,
        store: corruptingIdempotencyStore(stored),
        context: intakeContext,
      });
      const send = () =>
        keyedReplayRequest({
          app: harness.app,
          method: "POST",
          path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
          key: `intake-duplicate-corrupt-${stored.length}`,
          body: duplicateBodyValue,
        });
      expect((await send()).status).toBe(200);
      const replay = await send();
      expect(replay.status).toBe(409);
      expect(await replay.text()).toBe("intake_replay_result_unavailable");
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      expect(harness.writes()).toBe(1);
    }
  });

  it("returns 409 without the replay header when duplicate receipt project evidence is mutated", async () => {
    mocks.loadSubmission.mockResolvedValue(submission({ state: "duplicate" }));
    const mutated = JSON.stringify({
      ...duplicateReceipt(),
      workItem: { ...workItem(), projectId: "project-other" },
    });
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
      routePath: "/api/workspaces/:workspaceId/submissions/:ref/duplicate",
      response: duplicateReceipt(),
      revalidate: revalidateDuplicateSubmissionReplay,
      store: corruptingIdempotencyStore(mutated),
      context: intakeContext,
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
        key: "intake-duplicate-project-mismatch-test",
        body: duplicateBodyValue,
      });
    expect((await send()).status).toBe(200);

    const replay = await send();
    expect(replay.status).toBe(409);
    expect(await replay.text()).toBe("intake_replay_result_unavailable");
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(harness.writes()).toBe(1);
  });

  it("replays an authorized duplicate exact retry without a duplicate write", async () => {
    mocks.loadSubmission.mockResolvedValue(submission({ state: "duplicate" }));
    const harness = createParkedReplayHarness({
      method: "post",
      path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
      routePath: "/api/workspaces/:workspaceId/submissions/:ref/duplicate",
      response: duplicateReceipt(),
      revalidate: revalidateDuplicateSubmissionReplay,
      context: intakeContext,
    });
    const send = () =>
      keyedReplayRequest({
        app: harness.app,
        method: "POST",
        path: "/api/workspaces/workspace-1/submissions/SUB-42/duplicate",
        key: "intake-duplicate-replay-test",
        body: duplicateBodyValue,
      });
    expect((await send()).status).toBe(200);
    const replay = await send();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(harness.writes()).toBe(1);
  });
});
