import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rankTarget: vi.fn(),
  visibleItem: vi.fn(),
  portalIdentity: vi.fn(),
  loadPortalViewer: vi.fn(),
  workspaceEnabled: vi.fn(),
}));

vi.mock("../../../apps/api/src/intake/replay.repository", () => ({
  loadPortalBacklogRankTarget: mocks.rankTarget,
  loadVisiblePortalBacklogItem: mocks.visibleItem,
}));

vi.mock("../../../apps/api/src/intake/repository", () => ({
  portalIdentity: mocks.portalIdentity,
  loadPortalViewer: mocks.loadPortalViewer,
}));

vi.mock(
  "../../../apps/api/src/feature-flag/enforce",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/feature-flag/enforce")
      >();
    return {
      ...actual,
      customerPortalCondition: vi.fn(async () => {
        const { sql } = await import("drizzle-orm");
        return sql`true`;
      }),
    };
  },
);

vi.mock(
  "../../../apps/api/src/intake/portal-backlog",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/intake/portal-backlog")
      >();
    return {
      ...actual,
      requireBacklogWorkspaceEnabled: mocks.workspaceEnabled,
    };
  },
);

import { revalidatePortalBacklogRankReplay } from "../../../apps/api/src/intake/replay";
import {
  createParkedReplayHarness,
  keyedReplayRequest,
} from "../helpers/parked-replay";

const viewer = { personId: "person-1", organisationId: "org-1" };
const partition = {
  workspaceId: "workspace-1",
  projectId: "project-1",
  stateId: "state-1",
};

const rankBody = {
  key: "SUP-7",
  beforeId: "item-before",
  afterId: "item-after",
};

function anchor() {
  return { id: "item-target", ...partition };
}

function item(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    key: id === "item-target" ? "SUP-7" : `KEY-${id}`,
    position: id === "item-target" ? "3.5000000000" : "1.0000000000",
    version: id === "item-target" ? 9 : 2,
    ...partition,
    ...overrides,
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return { key: "SUP-7", position: "3.5000000000", version: 9, ...overrides };
}

function harness(response: unknown) {
  return createParkedReplayHarness({
    method: "post",
    path: "/portal/requests/rank",
    response,
    revalidate: revalidatePortalBacklogRankReplay,
  });
}

function replayRequest(app: ReturnType<typeof harness>["app"], body: unknown) {
  return keyedReplayRequest({
    app,
    method: "POST",
    path: "/portal/requests/rank",
    key: "idem-rank",
    body,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.portalIdentity.mockResolvedValue({
    personId: viewer.personId,
    organisationId: viewer.organisationId,
    side: "customer",
  });
  mocks.loadPortalViewer.mockResolvedValue(viewer);
  mocks.rankTarget.mockResolvedValue(anchor());
  mocks.workspaceEnabled.mockResolvedValue(undefined);
  mocks.visibleItem.mockImplementation(async (_reach: unknown, id: string) =>
    ["item-target", "item-before", "item-after"].includes(id)
      ? item(id)
      : undefined,
  );
});

describe("portal backlog rank replay hardening (M2)", () => {
  it("serves the replay while target and neighbours stay visible in the partition", async () => {
    const { app, writes } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
    expect(writes()).toBe(1);
  });

  it("answers the ordinary 404 when the target leaves the visible backlog", async () => {
    mocks.rankTarget.mockResolvedValue(undefined);
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("answers 404 when the target is anchored but no longer visible as a backlog item", async () => {
    mocks.visibleItem.mockImplementation(async (_reach: unknown, id: string) =>
      id === "item-target" ? undefined : item(id),
    );
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(404);
  });

  it("answers 404 when a requested neighbour leaves the visible backlog", async () => {
    mocks.visibleItem.mockImplementation(async (_reach: unknown, id: string) =>
      id === "item-before" ? undefined : item(id),
    );
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("answers 404 when a neighbour moved to another partition", async () => {
    mocks.visibleItem.mockImplementation(async (_reach: unknown, id: string) =>
      id === "item-after" ? item(id, { stateId: "state-other" }) : item(id),
    );
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(404);
  });

  it("answers 404 when the workspace portal backlog is disabled", async () => {
    mocks.workspaceEnabled.mockRejectedValue(
      new HTTPException(404, { message: "Backlog item not found" }),
    );
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("fails closed 409 when a later re-rank changed position or version", async () => {
    mocks.visibleItem.mockImplementation(async (_reach: unknown, id: string) =>
      id === "item-target"
        ? item(id, { position: "4.0000000000", version: 10 })
        : item(id),
    );
    const { app } = harness(receipt());
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { app } = harness({ key: "SUP-7" });
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(409);
  });

  it("fails closed 409 when the receipt is bound to another key", async () => {
    const { app } = harness(receipt({ key: "SUP-99" }));
    await replayRequest(app, rankBody);
    const replayed = await replayRequest(app, rankBody);
    expect(replayed.status).toBe(409);
  });
});
