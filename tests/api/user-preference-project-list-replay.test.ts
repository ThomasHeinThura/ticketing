import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  membership: vi.fn(),
  storedRow: vi.fn(),
  reachFacts: vi.fn(),
  identity: vi.fn(),
}));

vi.mock("../../apps/api/src/user-preference/repository", () => ({
  workspaceStaffMembershipExists: mocks.membership,
  getWorkspaceProjectListRow: mocks.storedRow,
  listLiveWorkspaceProjectReachFacts: mocks.reachFacts,
}));

vi.mock("../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: mocks.identity,
}));

import { revalidatePatchWorkspaceProjectListReplay } from "../../apps/api/src/user-preference/replay";
import {
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_NULL_REVISION,
} from "../../apps/api/src/user-preference/whitelist";
import {
  createParkedReplayHarness,
  keyedReplayRequest,
} from "./helpers/parked-replay";

const workspaceId = "workspace-1";
const personId = "person-1";

const preferenceValue = {
  sort: "custom" as const,
  kind: "all" as const,
  pinnedIds: ["project-a"],
  order: ["project-b"],
};

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    value: { ...preferenceValue },
    revision: canonicalProjectListPreferenceRevision({ ...preferenceValue }),
    ...overrides,
  };
}

function harness(response: unknown) {
  return createParkedReplayHarness({
    method: "post",
    path: `/settings/workspaces/${workspaceId}/project-list`,
    routePath: "/settings/workspaces/:workspaceId/project-list",
    response,
    revalidate: revalidatePatchWorkspaceProjectListReplay,
  });
}

function replayRequest(app: ReturnType<typeof harness>["app"], body: unknown) {
  return keyedReplayRequest({
    app,
    method: "POST",
    path: `/settings/workspaces/${workspaceId}/project-list`,
    key: "idem-1",
    body,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.identity.mockResolvedValue({
    personId,
    userId: "user-1",
    side: "staff",
  });
  mocks.membership.mockResolvedValue(true);
  mocks.storedRow.mockResolvedValue({ value: { ...preferenceValue } });
  mocks.reachFacts.mockResolvedValue([
    { id: "project-a" },
    { id: "project-b" },
  ]);
});

describe("project-list PATCH replay hardening (M1)", () => {
  it("serves the replay when membership, reach and projection all still hold", async () => {
    const { app, writes } = harness(receipt());
    const first = await replayRequest(app, { value: { ...preferenceValue } });
    expect(first.status).toBe(200);
    const second = await replayRequest(app, { value: { ...preferenceValue } });
    expect(second.status).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBeTruthy();
    expect(writes()).toBe(1);
  });

  it("refuses 404 when workspace staff membership was revoked", async () => {
    mocks.membership.mockResolvedValue(false);
    const { app } = harness(receipt());
    await replayRequest(app, { value: { ...preferenceValue } });
    const replayed = await replayRequest(app, {
      value: { ...preferenceValue },
    });
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("refuses 404 when a submitted project leaves the caller's reach", async () => {
    mocks.reachFacts.mockResolvedValue([{ id: "project-a" }]);
    const { app } = harness(receipt());
    await replayRequest(app, { value: { ...preferenceValue } });
    const replayed = await replayRequest(app, {
      value: { ...preferenceValue },
    });
    expect(replayed.status).toBe(404);
  });

  it("fails closed 409 when the stored row no longer projects to the receipt", async () => {
    mocks.storedRow.mockResolvedValue({
      value: { ...preferenceValue, order: ["project-a"] },
    });
    mocks.reachFacts.mockResolvedValue([
      { id: "project-a" },
      { id: "project-b" },
    ]);
    const { app } = harness(receipt());
    await replayRequest(app, { value: { ...preferenceValue } });
    const replayed = await replayRequest(app, {
      value: { ...preferenceValue },
    });
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("never reaches revalidation with a different body: key reuse is a 422", async () => {
    const { app } = harness(receipt());
    await replayRequest(app, { value: { ...preferenceValue } });
    const replayed = await replayRequest(app, {
      value: { ...preferenceValue, pinnedIds: [] },
    });
    expect(replayed.status).toBe(422);
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { app } = harness({ unexpected: true });
    await replayRequest(app, { value: { ...preferenceValue } });
    const replayed = await replayRequest(app, {
      value: { ...preferenceValue },
    });
    expect(replayed.status).toBe(409);
  });

  it("preserves clear-after-revocation while the row stays absent", async () => {
    mocks.membership.mockResolvedValue(false);
    mocks.storedRow.mockResolvedValue(undefined);
    mocks.reachFacts.mockResolvedValue([]);
    const clearReceipt = { value: null, revision: PROJECT_LIST_NULL_REVISION };
    const { app } = harness(clearReceipt);
    await replayRequest(app, { value: null });
    const replayed = await replayRequest(app, { value: null });
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
  });

  it("fails closed 409 on a clear replay when a non-null row now exists", async () => {
    const clearReceipt = { value: null, revision: PROJECT_LIST_NULL_REVISION };
    const { app } = harness(clearReceipt);
    await replayRequest(app, { value: null });
    const replayed = await replayRequest(app, { value: null });
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("fails closed 409 when a clear receipt carries the wrong revision", async () => {
    mocks.storedRow.mockResolvedValue(undefined);
    const { app } = harness({ value: null, revision: "x".repeat(43) });
    await replayRequest(app, { value: null });
    const replayed = await replayRequest(app, { value: null });
    expect(replayed.status).toBe(409);
  });
});
