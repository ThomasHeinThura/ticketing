import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  isAdmin: false,
  impersonatedBy: null as string | null,
  apiKey: undefined as
    | {
        id: string;
        userId: string;
        enabled: boolean;
        permissions: Record<string, string[]> | null;
      }
    | undefined,
}));

const mocks = vi.hoisted(() => ({
  isCurrentInstanceAdmin: vi.fn(),
  resolveIdentity: vi.fn(),
  revalidatePendingActionIdempotentReplay: vi.fn(),
}));

vi.mock(
  "../../../apps/api/src/instance/observability/audit-failure-notifier",
  () => ({
    isCurrentInstanceAdmin: mocks.isCurrentInstanceAdmin,
  }),
);

vi.mock("../../../apps/api/src/pending-action/service", () => ({
  revalidatePendingActionIdempotentReplay:
    mocks.revalidatePendingActionIdempotentReplay,
}));

vi.mock("../../../apps/api/src/permissions/resolve-identity", async () => {
  const actual = await vi.importActual<
    typeof import("../../../apps/api/src/permissions/resolve-identity")
  >("../../../apps/api/src/permissions/resolve-identity");
  mocks.resolveIdentity.mockImplementation(
    async ({
      userId,
      credential,
      apiKey,
    }: {
      userId: string;
      credential: "session" | "api_key" | "mcp_key";
      apiKey?: {
        enabled: boolean;
        ownerUserId: string;
        capabilities: Set<string>;
      };
    }) =>
      actual.resolveIdentityFromFacts({
        userId,
        person: {
          personId: `person-${userId}`,
          side: "staff",
          active: true,
          organisationId: "org-internal",
          organisationActive: true,
          organisationPortalAccess: false,
          organisationDeleted: false,
        },
        banned: false,
        isInstanceAdmin: state.isAdmin,
        workspaceMemberships: [],
        teamMemberships: [],
        credential,
        apiKey: apiKey as never,
      }),
  );
  return { ...actual, resolveIdentity: mocks.resolveIdentity };
});

import {
  createMemoryIdempotencyStore,
  idempotencyKeyMiddleware,
} from "../../../apps/api/src/middleware/idempotency";
import { enforcedPolicySources } from "../../../apps/api/src/permissions/enforcement-config";
import { installStrictPolicyRegistration } from "../../../apps/api/src/permissions/strict-route-registration";

type Vars = {
  userId: string;
  session: { id: string; impersonatedBy: string | null };
  apiKey?: {
    id: string;
    userId: string;
    enabled: boolean;
    permissions: Record<string, string[]> | null;
  };
};

function buildApp(status: 200 | 201 | 202) {
  const store = createMemoryIdempotencyStore();
  const feature = installStrictPolicyRegistration(
    new Hono<{ Variables: Vars }>(),
  );
  let instanceRuns = 0;
  let nonInstanceRuns = 0;
  feature.post("/admin/approvals/:id/withdraw", (c) => {
    instanceRuns += 1;
    return c.json({ result: "instance-receipt" }, status);
  });
  feature.post("/task-relation", (c) => {
    nonInstanceRuns += 1;
    return c.json({ result: "workspace-receipt" }, status);
  });
  feature.post("/imports", (c) => {
    instanceRuns += 1;
    return c.json({ result: "instance-import-receipt" }, status);
  });
  const instanceFeature = installStrictPolicyRegistration(
    new Hono<{ Variables: Vars }>(),
  );
  instanceFeature.post("/legal-holds", (c) => {
    instanceRuns += 1;
    return c.json({ result: "instance-legal-hold-receipt" }, status);
  });
  feature.route("/instance", instanceFeature);

  const api = new Hono<{ Variables: Vars }>();
  api.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("session", {
      id: "session-1",
      impersonatedBy: state.impersonatedBy,
    });
    if (state.apiKey) c.set("apiKey", state.apiKey);
    await next();
  });
  api.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
  api.route("/", feature);

  const app = new Hono();
  app.route("/api", api);
  return {
    app,
    instanceRuns: () => instanceRuns,
    nonInstanceRuns: () => nonInstanceRuns,
  };
}

function buildUnregisteredRouteApp() {
  const store = createMemoryIdempotencyStore();
  const feature = installStrictPolicyRegistration(
    new Hono<{ Variables: Vars }>(),
    async (_c, next) => next(),
  );
  let unregisteredRuns = 0;
  feature.post("/unregistered-replay-test", (c) => {
    unregisteredRuns += 1;
    return c.json({ result: "unregistered-receipt" });
  });

  const api = new Hono<{ Variables: Vars }>();
  api.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("session", {
      id: "session-1",
      impersonatedBy: state.impersonatedBy,
    });
    await next();
  });
  api.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
  api.route("/", feature);

  const app = new Hono();
  app.route("/api", api);
  return { app, unregisteredRuns: () => unregisteredRuns };
}

function send(
  app:
    | ReturnType<typeof buildApp>["app"]
    | ReturnType<typeof buildUnregisteredRouteApp>["app"],
  path: string,
  key: string,
) {
  return app.request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isCurrentInstanceAdmin.mockImplementation(async () => state.isAdmin);
  mocks.revalidatePendingActionIdempotentReplay.mockImplementation(
    async (_c: unknown, replay: Response) => replay,
  );
  state.isAdmin = false;
  state.impersonatedBy = null;
  state.apiKey = undefined;
});

function useApiKey(permissions: Record<string, string[]>) {
  state.apiKey = {
    id: "key-1",
    userId: "user-1",
    enabled: true,
    permissions,
  };
}

describe("instance-scoped parked idempotent replay guard", () => {
  it("uses the registry without strict source enforcement enabled", () => {
    expect(process.env.TASKDESK_POLICY_ENFORCE ?? "").toBe("");
    expect(enforcedPolicySources.size).toBe(0);
  });

  it.each([200, 201] as const)(
    "denies a demoted ex-admin the parked %i replay on a mounted instance route",
    async (status) => {
      const { app, instanceRuns } = buildApp(status);
      state.isAdmin = true;
      const first = await send(
        app,
        "/api/admin/approvals/approval-1/withdraw",
        `demoted-${status}`,
      );
      expect(first.status).toBe(status);

      state.isAdmin = false;
      const replay = await send(
        app,
        "/api/admin/approvals/approval-1/withdraw",
        `demoted-${status}`,
      );

      expect(replay.status).toBe(403);
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      expect(instanceRuns()).toBe(1);
    },
  );

  it("denies a demoted ex-admin the parked replay on a nested /api/instance route", async () => {
    const { app, instanceRuns } = buildApp(200);
    state.isAdmin = true;
    const first = await send(
      app,
      "/api/instance/legal-holds",
      "nested-instance",
    );
    expect(first.status).toBe(200);

    state.isAdmin = false;
    const replay = await send(
      app,
      "/api/instance/legal-holds",
      "nested-instance",
    );

    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(instanceRuns()).toBe(1);
  });

  it("denies an impersonated session the parked replay on a mounted instance route", async () => {
    const { app, instanceRuns } = buildApp(200);
    state.isAdmin = true;
    const first = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "impersonated",
    );
    expect(first.status).toBe(200);

    state.impersonatedBy = "admin-impersonator";
    const replay = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "impersonated",
    );

    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(instanceRuns()).toBe(1);
  });

  it("serves the parked replay to a current instance admin with the replay header", async () => {
    const { app, instanceRuns } = buildApp(200);
    state.isAdmin = true;
    const first = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "current-admin",
    );
    expect(first.status).toBe(200);
    expect(mocks.isCurrentInstanceAdmin).not.toHaveBeenCalled();
    expect(mocks.resolveIdentity).not.toHaveBeenCalled();

    const replay = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "current-admin",
    );

    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ result: "instance-receipt" });
    expect(instanceRuns()).toBe(1);
  });

  it("denies a demoted ex-admin the parked 202 replay before pending-action revalidation", async () => {
    const { app, instanceRuns } = buildApp(202);
    state.isAdmin = true;
    const first = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "demoted-202",
    );
    expect(first.status).toBe(202);

    state.isAdmin = false;
    const replay = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "demoted-202",
    );

    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(instanceRuns()).toBe(1);
    expect(
      mocks.revalidatePendingActionIdempotentReplay,
    ).not.toHaveBeenCalled();
  });

  it("serves the parked 202 replay to a current instance admin", async () => {
    const { app, instanceRuns } = buildApp(202);
    state.isAdmin = true;
    const first = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "current-admin-202",
    );
    expect(first.status).toBe(202);

    const replay = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "current-admin-202",
    );

    expect(replay.status).toBe(202);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ result: "instance-receipt" });
    expect(instanceRuns()).toBe(1);
    expect(mocks.revalidatePendingActionIdempotentReplay).toHaveBeenCalledTimes(
      1,
    );
  });

  it("fails closed with 500 when a parked replay route has no registry entry", async () => {
    const { app, unregisteredRuns } = buildUnregisteredRouteApp();
    const first = await send(
      app,
      "/api/unregistered-replay-test",
      "unregistered-route",
    );
    expect(first.status).toBe(200);

    const replay = await send(
      app,
      "/api/unregistered-replay-test",
      "unregistered-route",
    );

    expect(replay.status).toBe(500);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(unregisteredRuns()).toBe(1);
  });

  it("denies an admin API key the parked replay on a session-only instance route", async () => {
    const { app, instanceRuns } = buildApp(200);
    state.isAdmin = true;
    useApiKey({ instance: ["admin"] });
    const first = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "session-only-api-key",
    );
    expect(first.status).toBe(200);

    const replay = await send(
      app,
      "/api/admin/approvals/approval-1/withdraw",
      "session-only-api-key",
    );

    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(instanceRuns()).toBe(1);
  });

  it("serves the parked replay to a current admin API key inside its capability subset", async () => {
    const { app, instanceRuns } = buildApp(201);
    state.isAdmin = true;
    useApiKey({ instance: ["admin"] });
    const first = await send(app, "/api/imports", "api-key-admin");
    expect(first.status).toBe(201);

    const replay = await send(app, "/api/imports", "api-key-admin");

    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(instanceRuns()).toBe(1);
  });

  it("denies the parked replay when the same API key loses its instance capability subset", async () => {
    const { app, instanceRuns } = buildApp(201);
    state.isAdmin = true;
    useApiKey({ instance: ["admin"] });
    const first = await send(app, "/api/imports", "api-key-clamped");
    expect(first.status).toBe(201);

    useApiKey({ instance: ["manage_jobs"] });
    const replay = await send(app, "/api/imports", "api-key-clamped");

    expect(replay.status).toBe(403);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(instanceRuns()).toBe(1);
  });

  it("does not run the instance-admin guard for a non-instance parked replay", async () => {
    const { app, nonInstanceRuns } = buildApp(200);
    state.isAdmin = false;
    const first = await send(app, "/api/task-relation", "workspace-route");
    expect(first.status).toBe(200);

    const replay = await send(app, "/api/task-relation", "workspace-route");

    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(nonInstanceRuns()).toBe(1);
    expect(mocks.isCurrentInstanceAdmin).not.toHaveBeenCalled();
    expect(mocks.resolveIdentity).not.toHaveBeenCalled();
  });
});
