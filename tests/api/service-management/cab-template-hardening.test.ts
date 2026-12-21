import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  select: vi.fn(),
  selectDistinct: vi.fn(),
  dbResults: [] as unknown[][],
  reachableIds: vi.fn(),
  replayState: vi.fn(),
  resolveIdentity: vi.fn(),
  completeReach: vi.fn(),
  audit: vi.fn(),
  syncFlexible: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: {
    transaction: mocks.transaction,
    select: mocks.select,
    selectDistinct: mocks.selectDistinct,
  },
}));
vi.mock(
  "../../../apps/api/src/service-management/cab-template.repository",
  () => ({
    listReachableLiveProjectIds: mocks.reachableIds,
    loadCabWorkflowReplayState: mocks.replayState,
  }),
);
vi.mock("../../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: mocks.resolveIdentity,
}));
vi.mock("../../../apps/api/src/workflow/repository", () => ({
  hasCompleteWorkflowProjectReach: mocks.completeReach,
}));
vi.mock("../../../apps/api/src/team/audit", () => ({
  auditIfRegistered: mocks.audit,
}));
vi.mock("../../../apps/api/src/utils/seed-default-workflow", () => ({
  syncFlexibleDefaultWorkflowInTransaction: mocks.syncFlexible,
}));
vi.mock("@taskdesk/domain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/domain")>();
  return {
    ...actual,
    validateWorkflowVersion: () => ({ valid: true, errors: [] }),
  };
});

import {
  createMemoryIdempotencyStore,
  idempotencyKeyMiddleware,
  takeIdempotentReplay,
} from "../../../apps/api/src/middleware/idempotency";
import { revalidateParked200Replay } from "../../../apps/api/src/middleware/replay-revalidation";
import {
  applyCabTemplate,
  CabTemplateError,
  cabTemplateStatus,
} from "../../../apps/api/src/service-management/cab-template";
import { revalidateApplyCabTemplateReplay } from "../../../apps/api/src/service-management/cab-template-replay";

const identity = { personId: "person-1", userId: "user-1", side: "staff" };

/**
 * Ordered-select transaction double: every `select`/`selectDistinct` chain resolves the next
 * queued row set, writes resolve empty. `applyCabTemplate` awaits its reads strictly in order,
 * so a FIFO queue reproduces the persisted facts each branch depends on.
 */
function makeTx(selectResults: unknown[][]) {
  const queue = [...selectResults];
  function chain(kind: "read" | "write") {
    const node: Record<string, unknown> = {};
    for (const method of [
      "from",
      "where",
      "orderBy",
      "for",
      "limit",
      "innerJoin",
      "values",
      "set",
      "returning",
      "groupBy",
    ])
      node[method] = () => node;
    // biome-ignore lint/suspicious/noThenProperty: the transaction double is an intentional thenable
    node.then = (
      resolve: (value: unknown) => unknown,
      reject: (error: unknown) => unknown,
    ) => {
      const value = kind === "read" ? (queue.shift() ?? []) : [];
      return Promise.resolve(value).then(resolve, reject);
    };
    return node;
  }
  return {
    tx: {
      select: () => chain("read"),
      selectDistinct: () => chain("read"),
      insert: () => chain("write"),
      update: () => chain("write"),
      delete: () => chain("write"),
    },
    queue,
  };
}

function project(id: string) {
  return { id, name: `Project ${id}` };
}

const approvedTemplate = {
  id: "tpl-approved",
  key: "approved",
  group: "unstarted",
  archivedAt: null,
  deletedAt: null,
};

function directReadChain() {
  const node: Record<string, unknown> = {};
  node.from = () => node;
  node.innerJoin = () => node;
  node.where = () => Promise.resolve(mocks.dbResults.shift() ?? []);
  return node;
}

function applyInput(projectIds: string[]) {
  return {
    workspaceId: "workspace-1",
    projectIds,
    // biome-ignore lint/suspicious/noExplicitAny: the transaction double satisfies the queries under test
    identity: identity as any,
    // biome-ignore lint/suspicious/noExplicitAny: audit actor shape is irrelevant to reach logic
    actor: { kind: "user", id: "user-1" } as any,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.dbResults.length = 0;
  mocks.select.mockImplementation(() => directReadChain());
  mocks.selectDistinct.mockImplementation(() => directReadChain());
  mocks.transaction.mockImplementation(
    async (run: (tx: unknown) => Promise<unknown>) => run(currentTx),
  );
  mocks.completeReach.mockResolvedValue(true);
  mocks.resolveIdentity.mockResolvedValue(identity);
  mocks.replayState.mockResolvedValue({
    workflowId: "wf-cab",
    published: true,
    approvedTemplateId: "tpl-approved",
    approvedTemplateArchived: false,
  });
});

// biome-ignore lint/suspicious/noExplicitAny: transaction double is not a real drizzle transaction
let currentTx: any;

describe("applyCabTemplate reach hardening (M5)", () => {
  function installTx(selectResults: unknown[][]) {
    const made = makeTx(selectResults);
    currentTx = made.tx;
    return made;
  }

  it("returns the same 404 for a requested project outside the caller's reach (already applied)", async () => {
    installTx([[{ id: "workspace-1" }], [project("p1"), project("p2")]]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));
    await expect(
      applyCabTemplate(applyInput(["p1", "p2"])),
    ).rejects.toMatchObject({
      status: 404,
      code: "project_not_found",
    });
  });

  it("returns the same 404 before creating the workflow when reach is missing (first apply)", async () => {
    const made = installTx([
      [{ id: "workspace-1" }],
      [project("p1"), project("p2")],
    ]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));
    await expect(
      applyCabTemplate(applyInput(["p1", "p2"])),
    ).rejects.toMatchObject({
      status: 404,
      code: "project_not_found",
    });
    // Only the workspace lock and live-project reads ran: no workflow writes were reached.
    expect(made.queue.length).toBe(0);
  });

  it("keeps 404 for requested projects that do not exist at all", async () => {
    installTx([[{ id: "workspace-1" }], [project("p1")]]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));
    await expect(
      applyCabTemplate(applyInput(["p1", "ghost"])),
    ).rejects.toMatchObject({
      status: 404,
      code: "project_not_found",
    });
  });

  it("gives absent and unreachable requested projects the identical fresh 404", async () => {
    installTx([[{ id: "workspace-1" }], [project("p1"), project("p2")]]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));
    const absent = await applyCabTemplate(applyInput(["p1", "ghost"])).catch(
      (failure) => failure,
    );
    installTx([[{ id: "workspace-1" }], [project("p1"), project("p2")]]);
    const unreachable = await applyCabTemplate(applyInput(["p1", "p2"])).catch(
      (failure) => failure,
    );
    expect(absent).toBeInstanceOf(CabTemplateError);
    expect(unreachable).toBeInstanceOf(CabTemplateError);
    expect({
      status: absent.status,
      code: absent.code,
      message: absent.message,
    }).toEqual({
      status: unreachable.status,
      code: unreachable.code,
      message: unreachable.message,
    });
    expect(absent.status).toBe(404);
    expect(absent.code).toBe("project_not_found");
  });

  it("keeps workflow_project_access_required for the source-workflow authority check", async () => {
    installTx([
      [{ id: "workspace-1" }],
      [project("p1"), project("p2")],
      [{ id: "ct1", workflowId: "src-wf" }],
      [approvedTemplate],
      [],
    ]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1", "p2"]));
    mocks.completeReach.mockResolvedValue(false);
    await expect(applyCabTemplate(applyInput(["p1"]))).rejects.toMatchObject({
      status: 403,
      code: "workflow_project_access_required",
    });
  });

  it("filters unadoptedProjects in the result to the caller's reach", async () => {
    installTx([
      [{ id: "workspace-1" }],
      [project("p1"), project("p2"), project("p3")],
      [{ id: "ct1", workflowId: "wf-cab" }],
      [approvedTemplate],
      [{ id: "wf-cab", activeVersionId: "v1" }],
      [{ number: 2 }],
      [],
    ]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1", "p2"]));
    const result = await applyCabTemplate(applyInput(["p1"]));
    expect(result.alreadyApplied).toBe(true);
    expect(result.adoptedProjectIds).toEqual(["p1"]);
    expect(result.unadoptedProjects).toEqual([
      { id: "p2", name: "Project p2" },
    ]);
  });

  it("strands detection covers out-of-reach projects but never discloses them", async () => {
    installTx([
      [{ id: "workspace-1" }],
      [project("p1"), project("p2"), project("p3")],
      [{ id: "ct1", workflowId: "src-wf" }],
      [approvedTemplate],
      [],
      [{ activeVersionId: "sv1" }],
      [],
      [],
      [{ projectId: "p3" }],
    ]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1", "p2"]));
    const error = await applyCabTemplate(applyInput(["p1"])).catch(
      (failure) => failure,
    );
    expect(error).toBeInstanceOf(CabTemplateError);
    expect(error.status).toBe(409);
    expect(error.code).toBe("projects_would_strand_changes");
    expect(error.projects).toEqual([]);
  });

  it("names reachable stranded projects in the conflict payload", async () => {
    installTx([
      [{ id: "workspace-1" }],
      [project("p1"), project("p2")],
      [{ id: "ct1", workflowId: "src-wf" }],
      [approvedTemplate],
      [],
      [{ activeVersionId: "sv1" }],
      [],
      [],
      [{ projectId: "p2" }],
    ]);
    mocks.reachableIds.mockResolvedValue(new Set(["p1", "p2"]));
    const error = await applyCabTemplate(applyInput(["p1"])).catch(
      (failure) => failure,
    );
    expect(error.code).toBe("projects_would_strand_changes");
    expect(error.projects).toEqual([{ id: "p2", name: "Project p2" }]);
  });
});

function harness(input: { response: unknown }) {
  // biome-ignore lint/suspicious/noExplicitAny: test harness accepts arbitrary variables
  const app = new Hono<any>();
  const store = createMemoryIdempotencyStore();
  app.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("workspaceId", "workspace-1");
    await next();
  });
  app.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
  const terminal = async (c: Context) => {
    const replay = takeIdempotentReplay(c);
    if (replay) return replay;
    return c.json(input.response, 200);
  };
  const handlers: MiddlewareHandler[] = [
    revalidateParked200Replay(revalidateApplyCabTemplateReplay),
    terminal,
  ];
  const register = app.post.bind(app) as unknown as (
    path: string,
    ...routeHandlers: MiddlewareHandler[]
  ) => unknown;
  register("/change-cab-template", ...handlers);
  return {
    request(body: unknown) {
      return app.request("http://localhost/change-cab-template", {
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

function cabReceipt(overrides: Record<string, unknown> = {}) {
  return {
    workflowId: "wf-cab",
    versionNumber: 2,
    alreadyApplied: true,
    approvedStateTemplateId: "tpl-approved",
    changeTypeIds: ["ct1"],
    adoptedProjectIds: ["p1"],
    unadoptedProjects: [
      { id: "p2", name: "Project p2" },
      { id: "p3", name: "Project p3" },
    ],
    ...overrides,
  };
}

const applyBody = { workspaceId: "workspace-1", projectIds: ["p1"] };

describe("applyCabTemplate replay hardening (M5)", () => {
  beforeEach(() => {
    mocks.reachableIds.mockResolvedValue(new Set(["p1", "p2"]));
  });

  it("re-filters unadoptedProjects through the caller's current reach", async () => {
    const { request } = harness({ response: cabReceipt() });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("idempotent-replayed")).toBeTruthy();
    const body = await replayed.json();
    expect(body.unadoptedProjects).toEqual([{ id: "p2", name: "Project p2" }]);
    expect(replayed.headers.get("content-length")).toBeNull();
  });

  it("404s when a requested project left the caller's reach", async () => {
    mocks.reachableIds.mockResolvedValue(new Set(["p2"]));
    const { request } = harness({ response: cabReceipt() });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(404);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("gives absent and unreachable requested projects the identical replay 404", async () => {
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));
    const absentRun = harness({ response: cabReceipt() });
    await absentRun.request({
      workspaceId: "workspace-1",
      projectIds: ["p1", "ghost"],
    });
    const absent = await absentRun.request({
      workspaceId: "workspace-1",
      projectIds: ["p1", "ghost"],
    });

    const unreachableRun = harness({ response: cabReceipt() });
    await unreachableRun.request({
      workspaceId: "workspace-1",
      projectIds: ["p1", "p2"],
    });
    const unreachable = await unreachableRun.request({
      workspaceId: "workspace-1",
      projectIds: ["p1", "p2"],
    });

    expect(absent.status).toBe(404);
    expect(unreachable.status).toBe(404);
    expect(await absent.text()).toBe(await unreachable.text());
  });

  it("fails closed 409 on a malformed receipt", async () => {
    const { request } = harness({ response: { nope: true } });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBeNull();
  });

  it("fails closed 409 when the receipt adopts projects the body never named", async () => {
    const { request } = harness({
      response: cabReceipt({ adoptedProjectIds: ["p9"] }),
    });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(409);
  });

  it("fails closed 409 when the CAB workflow is gone or unpublished", async () => {
    mocks.replayState.mockResolvedValue(undefined);
    const { request } = harness({ response: cabReceipt() });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(409);
  });

  it("fails closed 409 when the Approved template drifted from the receipt", async () => {
    mocks.replayState.mockResolvedValue({
      workflowId: "wf-cab",
      published: true,
      approvedTemplateId: "tpl-other",
      approvedTemplateArchived: false,
    });
    const { request } = harness({ response: cabReceipt() });
    await request(applyBody);
    const replayed = await request(applyBody);
    expect(replayed.status).toBe(409);
  });
});

describe("cabTemplateStatus project disclosure hardening (M5)", () => {
  it("filters adoptedProjectIds to the caller's live project reach", async () => {
    mocks.dbResults.push(
      [{ id: "wf-cab" }],
      [{ workflowId: "wf-cab" }],
      [{ id: "tpl-approved", deletedAt: null }],
      [{ projectId: "p1" }, { projectId: "p2" }],
    );
    mocks.reachableIds.mockResolvedValue(new Set(["p1"]));

    const status = await cabTemplateStatus(
      "workspace-1",
      // biome-ignore lint/suspicious/noExplicitAny: the resolved identity test double only needs the reach predicate input shape
      identity as any,
    );

    expect(status.adoptedProjectIds).toEqual(["p1"]);
    expect(mocks.reachableIds).toHaveBeenCalledWith(identity, "workspace-1");
  });
});
