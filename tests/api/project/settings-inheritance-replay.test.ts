import type { Context } from "hono";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  selectTables: [] as unknown[],
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      select: vi.fn(),
      transaction: mocks.transaction,
    },
  };
});
vi.mock("../../../apps/api/src/utils/workspace-access-middleware", () => ({
  workspaceAccess: {
    fromProject:
      (param: string) => async (c: Context, next: () => Promise<void>) => {
        c.set("workspaceId", "workspace-1");
        c.set("projectId", c.req.param(param));
        await next();
      },
  },
}));
vi.mock("../../../apps/api/src/utils/reach-filtered-list", () => ({
  requireReachContext: async (_c: Context, next: () => Promise<void>) =>
    await next(),
  listReachOf: () => ({
    reachableProjectIds: async () => null,
    reaches: async () => true,
    can: async () => true,
  }),
}));
vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: vi.fn(),
  requireLiveProjectOnReplay:
    () => async (_c: Context, next: () => Promise<void>) =>
      await next(),
}));

import { schema } from "../../../apps/api/src/database";
import { idempotencyKeyMiddleware } from "../../../apps/api/src/middleware/idempotency";
import { projectSettingsInheritanceApi } from "../../../apps/api/src/project/settings-inheritance";

const projectId = "project-1";
const workspaceId = "workspace-1";

function receipt(projectVersion = 2) {
  const setting = {
    mode: "inherit",
    overrideId: null,
    effectiveId: null,
    effectiveName: null,
    source: "none",
  };
  return {
    projectId,
    workspaceId,
    projectVersion,
    workspaceVersion: 3,
    slaPolicy: setting,
    serviceCalendar: setting,
    states: {
      mode: "inherit",
      activeTemplateIds: ["template-1"],
      workspaceTemplateIds: ["template-1"],
    },
  };
}

function thenableRows(rows: unknown[]) {
  const query = Promise.resolve(rows) as Promise<unknown[]> & {
    innerJoin: () => unknown;
    where: () => unknown;
    orderBy: () => unknown;
    limit: () => unknown;
    for: () => unknown;
  };
  query.innerJoin = () => query;
  query.where = () => query;
  query.orderBy = () => query;
  query.limit = () => query;
  query.for = () => query;
  return query;
}

function installRealProjectionTransaction(projectVersion = 2) {
  mocks.transaction.mockImplementation(
    async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => {
            mocks.selectTables.push(table);
            if (table === schema.projectTable) {
              return thenableRows([
                {
                  projectId,
                  workspaceId,
                  projectVersion,
                  workspaceVersion: 3,
                  slaPolicyId: null,
                  slaPolicyMode: "inherit",
                  serviceCalendarId: null,
                  serviceCalendarMode: "inherit",
                  stateSetMode: "inherit",
                  workspaceSlaPolicyId: null,
                  workspaceCalendarId: null,
                },
              ]);
            }
            if (table === schema.stateTable) {
              return thenableRows([{ id: "template-1" }]);
            }
            if (table === schema.stateTemplateTable) {
              return thenableRows([{ id: "template-1" }]);
            }
            return thenableRows([]);
          }),
        })),
      };
      return callback(tx);
    },
  );
}

function routedApp(store: {
  reserve: unknown;
  complete: unknown;
  release: unknown;
}) {
  const router = new Hono<{
    Variables: { userId: string };
  }>();
  router.use("*", async (c, next) => {
    c.set("userId", "user-1");
    await next();
  });
  router.use(
    "*",
    idempotencyKeyMiddleware({
      store: store as never,
      deferReplay: true,
    }),
  );
  router.route("/api/projects", projectSettingsInheritanceApi);
  return router;
}

async function requestReplay(
  router: { request: Hono["request"] },
  body: Record<string, unknown>,
) {
  return router.request(
    `http://localhost/api/projects/${projectId}/state-set`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "state-set-replay",
      },
      body: JSON.stringify(body),
    },
  );
}

describe("project settings inheritance replay projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectTables.length = 0;
  });

  it("uses the real dynamic import and live projection read on replay", async () => {
    const stored = receipt(2);
    installRealProjectionTransaction(2);
    const store = {
      reserve: vi.fn(async () => ({
        kind: "replay" as const,
        status: 200,
        body: JSON.stringify(stored),
      })),
      complete: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const response = await requestReplay(routedApp(store), {
      expectedProjectVersion: 1,
      expectedWorkspaceVersion: 3,
      mode: "inherit",
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(await response.json()).toEqual(stored);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.selectTables).toContain(schema.projectTable);
    expect(mocks.selectTables).toContain(schema.stateTable);
    expect(mocks.selectTables).toContain(schema.stateTemplateTable);
  });

  it("fails closed when the real live projection drifted", async () => {
    installRealProjectionTransaction(4);
    const store = {
      reserve: vi.fn(async () => ({
        kind: "replay" as const,
        status: 200,
        body: JSON.stringify(receipt(2)),
      })),
      complete: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const response = await requestReplay(routedApp(store), {
      expectedProjectVersion: 1,
      expectedWorkspaceVersion: 3,
      mode: "inherit",
    });

    expect(response.status).toBe(409);
    expect(await response.text()).toContain(
      "project_replay_result_unavailable",
    );
    expect(response.headers.get("idempotent-replayed")).toBeNull();
  });
});
