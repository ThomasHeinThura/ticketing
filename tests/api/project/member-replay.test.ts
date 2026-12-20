import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findLiveProject: vi.fn(),
  loadRoster: vi.fn(),
  resolveCallerIdentity: vi.fn(),
}));

vi.mock("../../../apps/api/src/project/hierarchy.repository", () => ({
  findLiveProject: mocks.findLiveProject,
}));
vi.mock("../../../apps/api/src/project/members/service", () => ({
  loadRoster: mocks.loadRoster,
}));
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  resolveCallerIdentity: mocks.resolveCallerIdentity,
}));

import {
  requireProjectMemberOnReplay,
  validateProjectMemberReplayReceipt,
} from "../../../apps/api/src/project/members/replay";

const receipt = {
  __kind: "project_member_replay",
  projectId: "project-1",
  personId: "person-1",
  action: "added",
} as const;
const roster = [{ personId: "person-1", roleKey: "project-member" }];

function app(stored: unknown) {
  const router = new Hono<{
    Variables: { workspaceId: string; userId: string };
  }>();
  router.use("*", async (c, next) => {
    c.set("workspaceId", "workspace-1");
    c.set("userId", "user-1");
    await next();
  });
  const replayed = async (c: {
    body: (
      body: string,
      status: 200,
      headers: Record<string, string>,
    ) => Response;
  }) =>
    c.body(JSON.stringify(stored), 200, {
      "content-type": "application/json",
      "idempotent-replayed": "true",
    });
  router.post(
    "/api/projects/:projectId/members",
    requireProjectMemberOnReplay("added"),
    replayed,
  );
  router.patch(
    "/api/projects/:projectId/members/:personId",
    requireProjectMemberOnReplay("updated"),
    replayed,
  );
  router.delete(
    "/api/projects/:projectId/members/:personId",
    requireProjectMemberOnReplay("removed"),
    replayed,
  );
  router.post(
    "/api/projects/:projectId/join",
    requireProjectMemberOnReplay("added", { personIdSource: "actor" }),
    replayed,
  );
  return router;
}

function addRequest(router: ReturnType<typeof app>) {
  return router.request("http://localhost/api/projects/project-1/members", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ personId: "person-1", roleKey: "project-member" }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findLiveProject.mockResolvedValue({ id: "project-1" });
  mocks.loadRoster.mockResolvedValue(roster);
  mocks.resolveCallerIdentity.mockResolvedValue({ personId: "person-1" });
});

describe("project member replay receipts", () => {
  it("is bounded and strictly tied to project, person and action", () => {
    expect(Buffer.byteLength(JSON.stringify(receipt), "utf8")).toBeLessThan(
      160,
    );
    expect(
      validateProjectMemberReplayReceipt(receipt, {
        projectId: "project-1",
        personId: "person-1",
        action: "added",
      }),
    ).toEqual(receipt);
    expect(
      validateProjectMemberReplayReceipt(receipt, {
        projectId: "project-1",
        personId: "person-1",
        action: "removed",
      }),
    ).toBeUndefined();
    expect(
      validateProjectMemberReplayReceipt([roster], {
        projectId: "project-1",
        personId: "person-1",
        action: "added",
      }),
    ).toBeUndefined();
  });

  it("hydrates the current roster without repeating an already-member write", async () => {
    const response = await addRequest(app(receipt));

    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(await response.json()).toEqual(roster);
    expect(mocks.findLiveProject).toHaveBeenCalledWith(
      expect.anything(),
      "workspace-1",
      "project-1",
    );
    expect(mocks.loadRoster).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: "workspace-1",
      projectId: "project-1",
    });
  });

  it("hydrates a keyed self-join retry for the same authenticated person", async () => {
    const response = await app(receipt).request(
      "http://localhost/api/projects/project-1/join",
      { method: "POST" },
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual(roster);
    expect(mocks.resolveCallerIdentity).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
    );
  });

  it.each([
    ["drift", { ...receipt, personId: "person-2" }],
    ["another action", { ...receipt, action: "removed" }],
    ["a legacy roster array", [roster]],
  ])(
    "fails closed and strips the replay marker on %s",
    async (_label, stored) => {
      const response = await addRequest(app(stored));

      expect(response.status).toBe(409);
      expect(await response.text()).toBe(
        "project_member_replay_result_unavailable",
      );
      expect(response.headers.get("idempotent-replayed")).toBeNull();
      expect(mocks.loadRoster).not.toHaveBeenCalled();
    },
  );

  it("fails closed on corrupt stored JSON", async () => {
    const router = app(receipt);
    router.post(
      "/api/projects/:projectId/corrupt-members",
      requireProjectMemberOnReplay("added"),
      async (c) =>
        c.body("{not-json", 200, {
          "content-type": "application/json",
          "idempotent-replayed": "true",
        }),
    );
    const response = await router.request(
      "http://localhost/api/projects/project-1/corrupt-members",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: "person-1" }),
      },
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("idempotent-replayed")).toBeNull();
  });

  it("matches update and remove retries to their path person", async () => {
    const updated = { ...receipt, action: "updated" };
    const patch = await app(updated).request(
      "http://localhost/api/projects/project-1/members/person-1",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleKey: "project-lead" }),
      },
    );
    expect(patch.status, await patch.clone().text()).toBe(200);

    const removed = { ...receipt, action: "removed" };
    const del = await app(removed).request(
      "http://localhost/api/projects/project-1/members/person-1",
      { method: "DELETE" },
    );
    expect(del.status, await del.clone().text()).toBe(200);
  });
});
