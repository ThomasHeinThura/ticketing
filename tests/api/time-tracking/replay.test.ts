import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  identityOf: vi.fn(),
  holds: vi.fn(),
  canSeeRatesAtProject: vi.fn(),
  getEntry: vi.fn(),
  getEntriesByIds: vi.fn(),
  loadWorkItemTarget: vi.fn(),
  loadReachableProject: vi.fn(),
  callerClock: vi.fn(),
  backdateLimitDays: vi.fn(),
  assertTracking: vi.fn(),
}));

vi.mock("../../../apps/api/src/time-tracking/http", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../apps/api/src/time-tracking/http")
    >();
  return {
    ...actual,
    identityOf: mocks.identityOf,
    holds: mocks.holds,
    canSeeRatesAtProject: mocks.canSeeRatesAtProject,
  };
});

vi.mock("../../../apps/api/src/time-tracking/feature", () => ({
  TIME_TRACKING_FEATURE_KEY: "feature.time_tracking",
  assertTrackingEnabledForProject: mocks.assertTracking,
}));

vi.mock("../../../apps/api/src/time-tracking/repository", () => ({
  getEntry: mocks.getEntry,
  getEntriesByIds: mocks.getEntriesByIds,
  loadWorkItemTarget: mocks.loadWorkItemTarget,
  loadReachableProject: mocks.loadReachableProject,
  callerClock: mocks.callerClock,
  backdateLimitDays: mocks.backdateLimitDays,
}));

import {
  createMemoryIdempotencyStore,
  idempotencyKeyMiddleware,
  takeIdempotentReplay,
} from "../../../apps/api/src/middleware/idempotency";
import { revalidateIdempotent200 } from "../../../apps/api/src/middleware/replay-200";
import { revalidateParked200Replay } from "../../../apps/api/src/middleware/replay-revalidation";
import {
  revalidateCreateEntryReplay,
  revalidateTimerStartReplay,
  revalidateTimerStopReplay,
  revalidateUpdateEntryReplay,
  unavailableTimeEntryReplay,
} from "../../../apps/api/src/time-tracking/replay";

/**
 * Local status-aware copy of the shared parked-replay harness (tests/api/helpers is outside
 * this lane's owned paths): the create route parks a 201, which the fixed-200 helper cannot
 * reproduce.
 */
function harness(input: {
  status: number;
  response: unknown;
  revalidate: (c: Context, receipt: unknown) => Promise<void>;
  routePath?: string;
  path: string;
  middleware?: readonly MiddlewareHandler[];
}) {
  // biome-ignore lint/suspicious/noExplicitAny: test harness accepts arbitrary variables
  const app = new Hono<any>();
  const store = createMemoryIdempotencyStore();
  let writes = 0;
  app.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("workspaceId", "workspace-1");
    await next();
  });
  app.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
  const terminal = async (c: Context) => {
    const replay = takeIdempotentReplay(c);
    if (replay) return replay;
    writes += 1;
    return c.json(input.response, input.status as 200);
  };
  const handlers: MiddlewareHandler[] =
    input.status === 201
      ? [
          revalidateIdempotent200(
            unavailableTimeEntryReplay,
            input.revalidate,
            201,
          ),
          ...(input.middleware ?? []),
          terminal,
        ]
      : [
          revalidateParked200Replay(input.revalidate),
          ...(input.middleware ?? []),
          terminal,
        ];
  const register = app.post.bind(app) as unknown as (
    path: string,
    ...routeHandlers: MiddlewareHandler[]
  ) => unknown;
  register(input.routePath ?? input.path, ...handlers);
  return {
    app,
    writes: () => writes,
    request(body: unknown, path?: string) {
      return app.request(`http://localhost${path ?? input.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "idem-1",
        },
        body: JSON.stringify(body),
      });
    },
  };
}

const identity = { personId: "person-1", userId: "user-1", side: "staff" };

function entryRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    workItemId: "item-1",
    workItemKey: "SUP-7",
    workItemTitle: "Item",
    personId: "person-1",
    personName: "Ada",
    date: "2026-10-24",
    minutes: 60,
    activityId: "activity-1",
    activityName: "Development",
    description: null,
    billable: true,
    source: "manual",
    needsReview: false,
    rateMinor: 9000,
    currency: "USD",
    createdAt: new Date("2026-10-24T10:00:00.000Z"),
    updatedAt: new Date("2026-10-24T10:00:00.000Z"),
    ...overrides,
  };
}

function entryReceipt(overrides: Record<string, unknown> = {}) {
  const row = entryRow();
  const { rateMinor, currency, ...rest } = row;
  return {
    ...rest,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    rate: { rateMinor, currency, costMinor: 9000 },
    ...overrides,
  };
}

const createBodyValue = {
  workspaceId: "workspace-1",
  workItemId: "item-1",
  date: "2026-10-24",
  minutes: 60,
  activityId: "activity-1",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.identityOf.mockResolvedValue(identity);
  mocks.holds.mockResolvedValue(true);
  mocks.canSeeRatesAtProject.mockResolvedValue(true);
  mocks.loadReachableProject.mockImplementation(
    async (_db: unknown, _identity: unknown, projectId: string) => ({
      id: projectId,
      workspaceId: "workspace-1",
      archivedAt: null,
    }),
  );
  mocks.getEntry.mockImplementation(async (_id: unknown, id: string) =>
    id === "entry-1" ? entryRow() : undefined,
  );
  mocks.getEntriesByIds.mockImplementation(async (_i: unknown, ids: string[]) =>
    ids.filter((id) => id === "entry-1").map((id) => entryRow({ id })),
  );
  mocks.loadWorkItemTarget.mockResolvedValue({
    id: "item-1",
    key: "SUP-7",
    projectId: "project-1",
    workspaceId: "workspace-1",
  });
  mocks.callerClock.mockResolvedValue({
    timeZone: "UTC",
    today: "2026-10-25",
  });
  mocks.backdateLimitDays.mockResolvedValue(30);
  mocks.assertTracking.mockResolvedValue(undefined);
});

describe("time entry create replay hardening (M3)", () => {
  function createHarness(response: unknown) {
    return harness({
      status: 201,
      path: "/time-entries",
      response,
      revalidate: revalidateCreateEntryReplay,
    });
  }

  it("serves the replay while the entry stays reachable", async () => {
    const { writes, request } = createHarness(entryReceipt());
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
    expect(writes()).toBe(1);
  });

  it("404s when the entry no longer resolves through the caller's reach", async () => {
    mocks.getEntry.mockResolvedValue(undefined);
    const { request } = createHarness(entryReceipt());
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("strips rate and cost fields when rate visibility was revoked", async () => {
    mocks.canSeeRatesAtProject.mockResolvedValue(false);
    const { request } = createHarness(entryReceipt());
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(201);
    const body = await replayed.json();
    expect(body.rate).toBeUndefined();
    expect(body.id).toBe("entry-1");
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("strips a historical rate when the receipt project's grant is revoked after reprojecting", async () => {
    mocks.getEntry.mockResolvedValue(entryRow({ projectId: "project-b" }));
    mocks.canSeeRatesAtProject.mockImplementation(
      async (_identity: unknown, _workspaceId: string, projectId: string) =>
        projectId === "project-b",
    );
    const { request } = createHarness(
      entryReceipt({ projectId: "project-a", minutes: 60 }),
    );
    await request(createBodyValue);
    const replayed = await request(createBodyValue);

    expect(replayed.status).toBe(201);
    const body = await replayed.json();
    expect(body.projectId).toBe("project-a");
    expect(body.minutes).toBe(60);
    expect(body.rate).toBeUndefined();
    expect(mocks.loadReachableProject).toHaveBeenCalledWith(
      expect.anything(),
      identity,
      "project-a",
    );
    expect(mocks.canSeeRatesAtProject).toHaveBeenCalledWith(
      identity,
      "workspace-1",
      "project-a",
    );
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("strips rate fields without rejecting the replay when the receipt project is missing", async () => {
    const receipt = entryReceipt() as Partial<ReturnType<typeof entryReceipt>>;
    delete receipt.projectId;
    const { request } = createHarness(receipt);
    await request(createBodyValue);
    const replayed = await request(createBodyValue);

    expect(replayed.status).toBe(201);
    const body = await replayed.json();
    expect(body.rate).toBeUndefined();
    expect(body.id).toBe("entry-1");
    expect(mocks.loadReachableProject).not.toHaveBeenCalled();
    expect(mocks.canSeeRatesAtProject).not.toHaveBeenCalled();
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { request } = createHarness({ nope: true });
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("re-checks backdating authority for the receipt's own body date", async () => {
    mocks.callerClock.mockResolvedValue({
      timeZone: "UTC",
      today: "2026-12-20",
    });
    mocks.holds.mockImplementation(
      async (_c: unknown, capability: string) =>
        capability !== "time_entry:log_backdated",
    );
    const { request } = createHarness(entryReceipt());
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(422);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("403s a delegated create replay when time_entry:update_any was revoked", async () => {
    mocks.holds.mockImplementation(
      async (_c: unknown, capability: string) =>
        capability !== "time_entry:update_any",
    );
    const delegatedBody = { ...createBodyValue, personId: "person-2" };
    const delegatedReceipt = entryReceipt({ personId: "person-2" });
    mocks.getEntry.mockResolvedValue(entryRow({ personId: "person-2" }));
    const { request } = createHarness(delegatedReceipt);
    await request(delegatedBody);
    const replayed = await request(delegatedBody);
    expect(replayed.status).toBe(403);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("serves a delegated create replay while time_entry:update_any survives", async () => {
    const delegatedBody = { ...createBodyValue, personId: "person-2" };
    const delegatedReceipt = entryReceipt({ personId: "person-2" });
    mocks.getEntry.mockResolvedValue(entryRow({ personId: "person-2" }));
    const { request } = createHarness(delegatedReceipt);
    await request(delegatedBody);
    const replayed = await request(delegatedBody);
    expect(replayed.status).toBe(201);
  });

  it("does not leak post-write edits to minutes or description", async () => {
    mocks.getEntry.mockResolvedValue(
      entryRow({ minutes: 240, description: "edited later" }),
    );
    const { request } = createHarness(
      entryReceipt({ minutes: 60, description: "original" }),
    );
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(201);
    const body = await replayed.json();
    expect(body.minutes).toBe(60);
    expect(body.description).toBe("original");
  });

  it("409s when the target project's time tracking is now off", async () => {
    mocks.assertTracking.mockRejectedValue(
      new HTTPException(409, { message: "feature_disabled" }),
    );
    const { request } = createHarness(entryReceipt());
    await request(createBodyValue);
    const replayed = await request(createBodyValue);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });
});

describe("time entry update replay hardening (M3)", () => {
  function updateHarness(response: unknown) {
    return harness({
      status: 200,
      path: "/time-entries/entry-1",
      routePath: "/time-entries/:id",
      response: response,
      revalidate: revalidateUpdateEntryReplay,
    });
  }
  const updateBody = { minutes: 90 };

  it("serves the replay while the entry stays reachable and re-projects rates", async () => {
    mocks.canSeeRatesAtProject.mockResolvedValue(false);
    const { request } = updateHarness(entryReceipt());
    await request(updateBody);
    const replayed = await request(updateBody);
    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.rate).toBeUndefined();
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("strips an update receipt's rate against its historical project after reprojecting", async () => {
    mocks.getEntry.mockResolvedValue(entryRow({ projectId: "project-b" }));
    mocks.canSeeRatesAtProject.mockImplementation(
      async (_identity: unknown, _workspaceId: string, projectId: string) =>
        projectId === "project-b",
    );
    const { request } = updateHarness(
      entryReceipt({ projectId: "project-a", minutes: 90 }),
    );
    await request(updateBody);
    const replayed = await request(updateBody);

    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.projectId).toBe("project-a");
    expect(body.minutes).toBe(90);
    expect(body.rate).toBeUndefined();
    expect(mocks.canSeeRatesAtProject).toHaveBeenCalledWith(
      identity,
      "workspace-1",
      "project-a",
    );
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("fails closed 409 when the receipt belongs to another entry", async () => {
    const { request } = updateHarness(entryReceipt({ id: "entry-other" }));
    await request(updateBody);
    const replayed = await request(updateBody);
    expect(replayed.status).toBe(409);
  });

  it("rejects a date-less PATCH replay against an entry now outside the backdating window", async () => {
    mocks.getEntry.mockResolvedValue(entryRow({ date: "2026-10-24" }));
    mocks.callerClock.mockResolvedValue({
      timeZone: "UTC",
      today: "2026-12-20",
    });
    mocks.holds.mockImplementation(
      async (_c: unknown, capability: string) =>
        capability !== "time_entry:log_backdated",
    );
    const { request } = updateHarness(entryReceipt());
    await request(updateBody);
    const replayed = await request(updateBody);
    expect(replayed.status).toBe(422);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("does not leak a post-write edit on an update replay", async () => {
    mocks.getEntry.mockResolvedValue(
      entryRow({ minutes: 240, description: "edited later" }),
    );
    const { request } = updateHarness(
      entryReceipt({ minutes: 90, description: "as first written" }),
    );
    await request(updateBody);
    const replayed = await request(updateBody);
    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.minutes).toBe(90);
    expect(body.description).toBe("as first written");
  });
});

describe("timer start replay hardening (M3)", () => {
  const startBody = { workspaceId: "workspace-1", workItemId: "item-1" };
  function timerReceipt(overrides: Record<string, unknown> = {}) {
    return {
      timer: {
        workspaceId: "workspace-1",
        projectId: "project-1",
        workItemId: "item-1",
        workItemKey: "SUP-7",
        workItemTitle: "Item",
        activityId: "activity-1",
        activityName: "Development",
        description: null,
        billable: true,
        startedAt: "2026-10-24T10:00:00.000Z",
      },
      serverNow: "2026-10-24T10:00:01.000Z",
      capMinutes: 720,
      ...overrides,
    };
  }
  function startHarness(response: unknown) {
    return harness({
      status: 200,
      path: "/time-entries/timer/start",
      response,
      revalidate: revalidateTimerStartReplay,
    });
  }

  it("serves the replay while the timer target stays reachable", async () => {
    const { request } = startHarness(timerReceipt());
    await request(startBody);
    const replayed = await request(startBody);
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
  });

  it("404s when the work item left the caller's reach", async () => {
    mocks.loadWorkItemTarget.mockResolvedValue(undefined);
    const { request } = startHarness(timerReceipt());
    await request(startBody);
    const replayed = await request(startBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("409s when the target project's time tracking is now off", async () => {
    mocks.assertTracking.mockRejectedValue(
      new HTTPException(409, { message: "feature_disabled" }),
    );
    const { request } = startHarness(timerReceipt());
    await request(startBody);
    const replayed = await request(startBody);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("fails closed 409 when the receipt timer target is unprovable", async () => {
    const { request } = startHarness(
      timerReceipt({
        timer: { ...timerReceipt().timer, workItemId: "item-x" },
      }),
    );
    await request(startBody);
    const replayed = await request(startBody);
    expect(replayed.status).toBe(409);
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { request } = startHarness({ timer: null });
    await request(startBody);
    const replayed = await request(startBody);
    expect(replayed.status).toBe(409);
  });
});

describe("timer stop replay hardening (M3)", () => {
  const stopBody = { workspaceId: "workspace-1" };
  function stopReceipt(overrides: Record<string, unknown> = {}) {
    return { entries: [entryReceipt()], capped: true, ...overrides };
  }
  function stopHarness(response: unknown) {
    return harness({
      status: 200,
      path: "/time-entries/timer/stop",
      response,
      revalidate: revalidateTimerStopReplay,
    });
  }

  it("preserves capped and strips revoked rates on the re-projected entries", async () => {
    mocks.canSeeRatesAtProject.mockResolvedValue(false);
    const { request } = stopHarness(stopReceipt());
    await request(stopBody);
    const replayed = await request(stopBody);
    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.capped).toBe(true);
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0].rate).toBeUndefined();
    expect(body.entries[0].id).toBe("entry-1");
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("strips a timer-stop receipt's rate against its historical project after reprojecting", async () => {
    mocks.getEntriesByIds.mockResolvedValue([
      entryRow({ projectId: "project-b" }),
    ]);
    mocks.canSeeRatesAtProject.mockImplementation(
      async (_identity: unknown, _workspaceId: string, projectId: string) =>
        projectId === "project-b",
    );
    const { request } = stopHarness(
      stopReceipt({
        entries: [entryReceipt({ projectId: "project-a", minutes: 60 })],
      }),
    );
    await request(stopBody);
    const replayed = await request(stopBody);

    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.entries[0].projectId).toBe("project-a");
    expect(body.entries[0].minutes).toBe(60);
    expect(body.entries[0].rate).toBeUndefined();
    expect(mocks.canSeeRatesAtProject).toHaveBeenCalledWith(
      identity,
      "workspace-1",
      "project-a",
    );
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("keeps rate fields while visibility survives", async () => {
    const { request } = stopHarness(stopReceipt());
    await request(stopBody);
    const replayed = await request(stopBody);
    const body = await replayed.json();
    expect(body.entries[0].rate).toMatchObject({
      rateMinor: 9000,
      currency: "USD",
    });
  });

  it("404s when any receipt entry no longer resolves", async () => {
    mocks.getEntriesByIds.mockResolvedValue([]);
    const { request } = stopHarness(stopReceipt());
    await request(stopBody);
    const replayed = await request(stopBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("does not leak post-write edits into replayed stop entries", async () => {
    mocks.getEntriesByIds.mockResolvedValue([
      entryRow({ minutes: 240, description: "edited later" }),
    ]);
    const { request } = stopHarness(
      stopReceipt({
        entries: [entryReceipt({ minutes: 60, description: "original" })],
      }),
    );
    await request(stopBody);
    const replayed = await request(stopBody);
    expect(replayed.status).toBe(200);
    const body = await replayed.json();
    expect(body.entries[0].minutes).toBe(60);
    expect(body.entries[0].description).toBe("original");
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { request } = stopHarness({ entries: [{}], capped: false });
    await request(stopBody);
    const replayed = await request(stopBody);
    expect(replayed.status).toBe(409);
  });
});
