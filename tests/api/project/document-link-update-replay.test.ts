import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findDocumentLinkReplayRow: vi.fn(),
  requireActiveProject: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: { select: vi.fn(), transaction: vi.fn() },
}));
vi.mock("../../../apps/api/src/project/replay.repository", () => ({
  findActiveDirectGrantForReplay: vi.fn(),
  findCustomerAccessTargetReplayRow: vi.fn(),
  findCustomerProjectAccessReplayRow: vi.fn(),
  findDocumentLinkReplayRow: mocks.findDocumentLinkReplayRow,
  findProjectMemberAuditReplayEvidenceById: vi.fn(),
  findProjectMemberReplayPerson: vi.fn(),
  findProjectReplayRow: vi.fn(),
  findStakeholderReplayRow: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: mocks.requireActiveProject,
}));
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  resolveCallerIdentity: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/members/actor", () => ({
  assertCanManageProspectiveParent: vi.fn(),
  resolveRosterActor: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/members/service", () => ({
  listProjectRoster: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/members/roster.repository", () => ({
  isWorkspaceMemberPerson: vi.fn(),
  listProjectScopeRoles: vi.fn(),
  loadProjectRoleCapabilities: vi.fn(),
  ROSTER_ROLE_DEFINITIONS: {},
  userIsActiveUnsuspended: vi.fn(),
}));

import { revalidateUpdateDocumentLinkReplay } from "../../../apps/api/src/project/replay";

const liveRow = {
  id: "dl-1",
  projectId: "project-1",
  url: "https://docs.example.test/contract.pdf",
  title: "Updated contract",
  kind: "contract",
  description: null,
  customerVisible: false,
  createdAt: new Date("2026-12-19T00:00:00.000Z"),
  updatedAt: new Date("2026-12-20T00:00:00.000Z"),
};
const validReceipt = {
  ...liveRow,
  createdAt: liveRow.createdAt.toISOString(),
  updatedAt: liveRow.updatedAt.toISOString(),
};

function app(stored: unknown) {
  const router = new Hono<{ Variables: { workspaceId: string } }>();
  router.onError((error, c) => {
    if (error instanceof HTTPException)
      return c.text(error.message, error.status);
    return c.text("internal_error", 500);
  });
  router.use("*", async (c, next) => {
    c.set("workspaceId", "workspace-1");
    await next();
  });
  router.patch(
    "/api/projects/:id/document-links/:documentLinkId",
    revalidateUpdateDocumentLinkReplay,
    (c) =>
      c.json(stored, 200, {
        "idempotent-replayed": "true",
      }),
  );
  return router;
}

function appWithRawBody(body: string) {
  const router = new Hono<{ Variables: { workspaceId: string } }>();
  router.onError((error, c) => {
    if (error instanceof HTTPException)
      return c.text(error.message, error.status);
    return c.text("internal_error", 500);
  });
  router.use("*", async (c, next) => {
    c.set("workspaceId", "workspace-1");
    await next();
  });
  router.patch(
    "/api/projects/:id/document-links/:documentLinkId",
    revalidateUpdateDocumentLinkReplay,
    () =>
      new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "idempotent-replayed": "true",
        },
      }),
  );
  return router;
}

function request(router: ReturnType<typeof app>) {
  return router.request(
    "http://localhost/api/projects/project-1/document-links/dl-1",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Updated contract" }),
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireActiveProject.mockResolvedValue(undefined);
  mocks.findDocumentLinkReplayRow.mockResolvedValue(liveRow);
});

describe("update document link replay target precedence", () => {
  it("returns 404 for a missing path-addressed document link before malformed receipt checks", async () => {
    mocks.findDocumentLinkReplayRow.mockResolvedValue(undefined);
    const response = await request(app({ malformed: true }));

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Document link not found");
    expect(response.headers.has("idempotent-replayed")).toBe(false);
  });

  it("still fails closed with 409 when an existing link's receipt is inconsistent", async () => {
    const response = await request(
      app({ ...validReceipt, title: "Rewritten title" }),
    );

    expect(response.status).toBe(409);
    await expect(response.text()).resolves.toBe(
      "project_replay_result_unavailable",
    );
    expect(response.headers.has("idempotent-replayed")).toBe(false);
  });

  it("preserves the replay marker for a receipt tied to the live updated row", async () => {
    const response = await request(app(validReceipt));

    expect(response.status).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    await expect(response.json()).resolves.toEqual(validReceipt);
  });

  it("returns 404 for a missing document link even when the parked body is malformed JSON", async () => {
    // Target-first precedence end to end: an unparseable parked body reaches the
    // validator as `undefined`, and the live-row lookup decides first.
    mocks.findDocumentLinkReplayRow.mockResolvedValue(undefined);
    const response = await request(appWithRawBody("not valid json {"));

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Document link not found");
    expect(response.headers.has("idempotent-replayed")).toBe(false);
  });

  it("returns 409 for a present document link when the parked body is malformed JSON", async () => {
    const response = await request(appWithRawBody("not valid json {"));

    expect(response.status).toBe(409);
    await expect(response.text()).resolves.toBe(
      "project_replay_result_unavailable",
    );
    expect(response.headers.has("idempotent-replayed")).toBe(false);
  });
});
