import { type ResolvedIdentity, reaches } from "@taskdesk/permissions";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  requireProjectReorderOnReplay,
  revalidateProjectReorderReplay,
  validateProjectReorderReplayReceipt,
} from "../../../apps/api/src/project/reorder-replay";
import type { ListReach } from "../../../apps/api/src/utils/reach-filtered-list";

const mocks = vi.hoisted(() => ({
  listLiveWorkspaceProjectsInOrder: vi.fn(),
}));

vi.mock("../../../apps/api/src/project/reorder.repository", () => ({
  listLiveWorkspaceProjectsInOrder: mocks.listLiveWorkspaceProjectsInOrder,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

const workspaceId = "workspace-1";

function replayRow(
  id: string,
  position: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    workspaceId,
    slug: id.toUpperCase(),
    icon: null,
    name: `Project ${id}`,
    description: null,
    defaultCommentVisibility: "internal",
    kind: "project",
    health: null,
    supportLevel: null,
    serviceCalendarId: null,
    slaPolicyId: null,
    slaPolicyMode: "inherit",
    serviceCalendarMode: "inherit",
    stateSetMode: "inherit",
    projectSettingsVersion: 1,
    parentId: null,
    ownerTeamId: null,
    managerId: null,
    startDate: null,
    endDate: null,
    defaultAssigneeId: null,
    organisationId: null,
    createdBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    organisationDeletionOperationId: null,
    deletedAt: null,
    purgeAfter: null,
    position,
    lastTaskNumber: 0,
    status: "active",
    objective: null,
    inScope: null,
    outOfScope: null,
    successCriteria: null,
    statusNote: null,
    statusNoteAt: null,
    archiveVersion: 0,
    defaultBillable: true,
    ...overrides,
  };
}

function validReceipt() {
  return [
    replayRow("second", 0),
    replayRow("omitted", 1, {
      archivedAt: "2026-01-02T00:00:00.000Z",
    }),
    replayRow("first", 2),
  ];
}

const submitted = [
  { id: "first", position: 1 },
  { id: "second", position: 0 },
];

describe("validateProjectReorderReplayReceipt", () => {
  it("accepts a bound receipt, including an archived row omitted from the payload", () => {
    const receipt = validReceipt();
    const validated = validateProjectReorderReplayReceipt(
      receipt,
      workspaceId,
      submitted,
    );

    expect(validated?.map((row) => row.id)).toEqual([
      "second",
      "omitted",
      "first",
    ]);
    expect(validated).toEqual(receipt);
    expect(validated?.[0]).toHaveProperty("archiveVersion", 0);
  });

  it.each([
    ["a non-array", {}],
    ["a non-object row", [null]],
    [
      "a row missing a public field",
      [replayRow("second", 0, { name: undefined })],
    ],
    [
      "a malformed timestamp",
      [replayRow("second", 0, { createdAt: "not a date" })],
    ],
  ])("rejects %s", (_label, receipt) => {
    expect(
      validateProjectReorderReplayReceipt(receipt, workspaceId, submitted),
    ).toBeUndefined();
  });

  it("rejects a missing or unexpected stored wire field", () => {
    const missingInternal = validReceipt();
    delete (missingInternal[0] as Record<string, unknown>).archiveVersion;
    expect(
      validateProjectReorderReplayReceipt(
        missingInternal,
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();

    const extra = validReceipt();
    extra[0] = {
      ...extra[0],
      unexpectedWireField: true,
    } as (typeof extra)[number];
    expect(
      validateProjectReorderReplayReceipt(extra, workspaceId, submitted),
    ).toBeUndefined();
  });

  it("rejects a row bound to another workspace", () => {
    const receipt = validReceipt();
    receipt[1] = replayRow("omitted", 1, { workspaceId: "workspace-2" });
    expect(
      validateProjectReorderReplayReceipt(receipt, workspaceId, submitted),
    ).toBeUndefined();
  });

  it("rejects duplicate saved rows and a missing submitted row", () => {
    expect(
      validateProjectReorderReplayReceipt(
        [replayRow("second", 0), replayRow("second", 1), replayRow("first", 2)],
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();
    expect(
      validateProjectReorderReplayReceipt(
        [replayRow("second", 0), replayRow("omitted", 1)],
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();
  });

  it("rejects a saved order that does not preserve the payload's relative order", () => {
    expect(
      validateProjectReorderReplayReceipt(
        [
          replayRow("first", 0),
          replayRow("omitted", 1),
          replayRow("second", 2),
        ],
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();
  });

  it("allows gaps from rows omitted by the final read", () => {
    expect(
      validateProjectReorderReplayReceipt(
        [
          replayRow("second", 0),
          replayRow("omitted", 2),
          replayRow("first", 3),
        ],
        workspaceId,
        submitted,
      ),
    ).toHaveLength(3);
  });

  it("rejects duplicate saved positions", () => {
    expect(
      validateProjectReorderReplayReceipt(
        [
          replayRow("second", 0),
          replayRow("omitted", 0),
          replayRow("first", 1),
        ],
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();
  });

  it("rejects a row that was soft-deleted in the stored response", () => {
    expect(
      validateProjectReorderReplayReceipt(
        [
          replayRow("second", 0),
          replayRow("omitted", 1, {
            deletedAt: "2026-01-03T00:00:00.000Z",
          }),
          replayRow("first", 2),
        ],
        workspaceId,
        submitted,
      ),
    ).toBeUndefined();
  });

  it("rejects duplicate submitted ids because that request could not have produced a receipt", () => {
    expect(
      validateProjectReorderReplayReceipt(validReceipt(), workspaceId, [
        { id: "second", position: 0 },
        { id: "second", position: 1 },
      ]),
    ).toBeUndefined();
  });
});

type Fact = {
  id: string;
  workspaceId: string;
  organisationId: string | null;
  deleted: boolean;
  archived: boolean;
  ancestorProjectIds: readonly string[];
  ownerTeamId: string | null;
};

function projectFact(id: string, overrides: Partial<Fact> = {}): Fact {
  return {
    id,
    workspaceId,
    organisationId: null,
    deleted: false,
    archived: false,
    ancestorProjectIds: [],
    ownerTeamId: null,
    ...overrides,
  };
}

function identity(
  grants: Readonly<Record<string, readonly string[]>>,
): ResolvedIdentity {
  const projectIds = Object.keys(grants);
  return {
    userId: "user-1",
    personId: "person-1",
    side: "staff",
    organisationId: "organisation-1",
    portal: "agent",
    credential: "session",
    memberships: projectIds.map((projectId) => ({
      scope: "project",
      scopeId: projectId,
      seesAll: false,
    })),
    teamIds: [],
    reach: { kind: "membership" },
    authority: projectIds.map((projectId) => ({
      roleKey: "test-project-role",
      scope: "project",
      scopeId: projectId,
      rank: 1,
      capabilities: grants[projectId] ?? [],
    })),
  };
}

function reachFor(
  resolvedIdentity: ResolvedIdentity,
  facts: readonly Fact[],
): ListReach {
  return {
    identity: resolvedIdentity,
    projectFactsFor: async () => facts,
    reachableProjectIds: async () =>
      facts
        .filter(
          (fact) =>
            !fact.deleted &&
            reaches(resolvedIdentity, {
              projectId: fact.id,
              workspaceId: fact.workspaceId,
              organisationId: fact.organisationId,
              ancestorProjectIds: fact.ancestorProjectIds,
              ownerTeamId: fact.ownerTeamId,
            }),
        )
        .map((fact) => fact.id),
    reaches: async () => false,
    can: async () => false,
  } as unknown as ListReach;
}

describe("revalidateProjectReorderReplay", () => {
  const rows = validateProjectReorderReplayReceipt(
    validReceipt(),
    workspaceId,
    submitted,
  );
  if (!rows) throw new Error("validReceipt fixture did not validate");
  const facts = [
    projectFact("second"),
    projectFact("omitted", { archived: true }),
    projectFact("first"),
  ];

  it("filters an omitted row that is no longer reachable without renumbering history", async () => {
    const limited = identity({
      second: ["project:read"],
      first: ["project:read"],
    });
    const filtered = await revalidateProjectReorderReplay(
      reachFor(limited, facts),
      workspaceId,
      submitted,
      rows,
    );

    expect(filtered.map((row) => row.id)).toEqual(["second", "first"]);
    expect(filtered.map((row) => row.position)).toEqual([0, 2]);
  });

  it("keeps an archived but live row the caller still reaches and can read", async () => {
    const full = identity({
      second: ["project:read"],
      omitted: ["project:read"],
      first: ["project:read"],
    });
    const filtered = await revalidateProjectReorderReplay(
      reachFor(full, facts),
      workspaceId,
      submitted,
      rows,
    );

    expect(filtered.map((row) => row.id)).toEqual([
      "second",
      "omitted",
      "first",
    ]);
  });

  it("accepts a submitted archived row that is still live and reachable", async () => {
    const full = identity({
      second: ["project:read"],
      omitted: ["project:read"],
      first: ["project:read"],
    });

    await expect(
      revalidateProjectReorderReplay(
        reachFor(full, facts),
        workspaceId,
        [
          { id: "second", position: 0 },
          { id: "omitted", position: 1 },
          { id: "first", position: 2 },
        ],
        rows,
      ),
    ).resolves.toHaveLength(3);
  });

  it("keeps a reachable row under the same rule as a fresh reorder", async () => {
    const cannotReadOmitted = identity({
      second: ["project:read"],
      omitted: [],
      first: ["project:read"],
    });
    const filtered = await revalidateProjectReorderReplay(
      reachFor(cannotReadOmitted, facts),
      workspaceId,
      submitted,
      rows,
    );

    expect(filtered.map((row) => row.id)).toEqual([
      "second",
      "omitted",
      "first",
    ]);
  });

  it("uses the original 404 when a submitted project is no longer reachable", async () => {
    const withoutSecond = identity({
      omitted: ["project:read"],
      first: ["project:read"],
    });

    await expect(
      revalidateProjectReorderReplay(
        reachFor(withoutSecond, facts),
        workspaceId,
        submitted,
        rows,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("uses the original 404 even when the final read omitted the deleted submitted project", async () => {
    const full = identity({
      second: ["project:read"],
      omitted: ["project:read"],
      first: ["project:read"],
    });

    await expect(
      revalidateProjectReorderReplay(
        reachFor(full, [
          projectFact("second", { deleted: true }),
          projectFact("omitted", { archived: true }),
          projectFact("first"),
        ]),
        workspaceId,
        submitted,
        rows.slice(1),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("hydrates a bounded receipt with current live rows without reapplying the old order", async () => {
    const full = identity({
      second: ["project:read"],
      first: ["project:read"],
    });
    const liveRows = [replayRow("second", 7), replayRow("first", 8)];
    mocks.listLiveWorkspaceProjectsInOrder.mockResolvedValue(liveRows);

    const hydrated = await revalidateProjectReorderReplay(
      reachFor(full, [projectFact("second"), projectFact("first")]),
      workspaceId,
      submitted,
      {
        __kind: "project_reorder_replay",
        workspaceId,
        requestedOrder: ["second", "first"],
      },
    );

    expect(hydrated.map((row) => row.id)).toEqual(["second", "first"]);
    expect(hydrated.map((row) => row.position)).toEqual([7, 8]);
    expect(mocks.listLiveWorkspaceProjectsInOrder).toHaveBeenCalledWith(
      expect.anything(),
      workspaceId,
      expect.arrayContaining(["second", "first"]),
    );
  });

  it("returns 404 when a submitted project is soft-deleted between reach and bounded hydration", async () => {
    const full = identity({
      second: ["project:read"],
      first: ["project:read"],
    });
    mocks.listLiveWorkspaceProjectsInOrder.mockResolvedValue([
      replayRow("first", 0),
    ]);

    await expect(
      revalidateProjectReorderReplay(
        reachFor(full, [projectFact("second"), projectFact("first")]),
        workspaceId,
        submitted,
        {
          __kind: "project_reorder_replay",
          workspaceId,
          requestedOrder: ["second", "first"],
        },
      ),
    ).rejects.toMatchObject({ status: 404, message: "Project not found" });
  });

  it.each([
    ["corrupt JSON", undefined],
    [
      "a bounded receipt for another workspace",
      {
        __kind: "project_reorder_replay",
        workspaceId: "workspace-2",
        requestedOrder: ["second", "first"],
      },
    ],
    [
      "a bounded receipt whose requested order drifted",
      {
        __kind: "project_reorder_replay",
        workspaceId,
        requestedOrder: ["first", "second"],
      },
    ],
  ])("fails closed for %s", async (_label, stored) => {
    const full = identity({
      second: ["project:read"],
      first: ["project:read"],
    });

    await expect(
      revalidateProjectReorderReplay(
        reachFor(full, [projectFact("second"), projectFact("first")]),
        workspaceId,
        submitted,
        stored,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.listLiveWorkspaceProjectsInOrder).not.toHaveBeenCalled();
  });
});

describe("requireProjectReorderOnReplay response replacement", () => {
  it("clears a stale short Content-Length when hydrating a bounded reorder replay", async () => {
    const liveRows = [replayRow("second", 7), replayRow("first", 8)];
    mocks.listLiveWorkspaceProjectsInOrder.mockResolvedValue(liveRows);
    const stored = {
      __kind: "project_reorder_replay",
      workspaceId,
      requestedOrder: ["second", "first"],
    };
    const router = new Hono<{
      Variables: { workspaceId: string; listReach: ListReach };
    }>();
    router.use("*", async (c, next) => {
      c.set("workspaceId", workspaceId);
      c.set("listReach", {
        reachableProjectIds: async () => ["second", "first"],
        reaches: async () => true,
        can: async () => true,
      } as unknown as ListReach);
      await next();
    });
    router.post(
      "/api/projects/reorder",
      requireProjectReorderOnReplay,
      async () =>
        new Response(JSON.stringify(stored), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "idempotent-replayed": "true",
            "content-length": "1",
          },
        }),
    );

    const response = await router.request(
      "http://localhost/api/projects/reorder",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projects: submitted }),
      },
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).not.toBe("1");
    expect(text).toBe(JSON.stringify(liveRows));
  });
});
