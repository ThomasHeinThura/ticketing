import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  projectRows: [] as Array<{
    id: string;
    workspaceId: string;
    organisationId: string | null;
    name: string;
    archivedAt: Date | null;
  }>,
  anchorRows: [] as Array<{ projectId: string }>,
  requireActiveProject: vi.fn(),
  projectsWithFeature: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      transaction: async <T>(
        fn: (tx: { execute: () => Promise<void> }) => Promise<T>,
      ) =>
        fn({
          execute: async () => {},
        }),
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => mocks.projectRows,
          }),
        }),
      }),
    },
  };
});

vi.mock("../../../apps/api/src/automation/access", () => ({
  projectFacts: async () => ({
    workspaceId: "ws1",
    projectId: "p1",
    organisationId: null,
    isPublic: false,
    creatorId: "u1",
  }),
  projectFromKeyParam: () => async () => {},
}));

vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  resolveCallerIdentity: async () => ({
    side: "staff",
    userId: "u1",
    personId: "person1",
  }),
  hasProjectReadCapability: () => true,
}));

vi.mock("@taskdesk/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@taskdesk/permissions")>()),
  reaches: () => true,
}));

vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: (...args: unknown[]) =>
    mocks.requireActiveProject(...args),
}));

vi.mock(
  "../../../apps/api/src/feature-flag/repository",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/feature-flag/repository")
      >();
    return {
      ...actual,
      projectsWithFeature: (...args: unknown[]) =>
        mocks.projectsWithFeature(...args),
    };
  },
);

import { HTTPException } from "hono/http-exception";
import { authoriseProject } from "../../../apps/api/src/agile/access";
import { cycleDeletionTarget } from "../../../apps/api/src/agile/deletion-target";
import { schema } from "../../../apps/api/src/database";
import { patchProjectFeatures } from "../../../apps/api/src/feature-flag/repository";
import { authorisePages } from "../../../apps/api/src/pages/access";
import { milestoneDeletionTarget } from "../../../apps/api/src/project/project-deletion-target";

function fakeContext() {
  const store: Record<string, unknown> = {
    userId: "u1",
    workspaceId: "ws1",
    projectId: "p1",
  };
  return {
    get: (key: string) => store[key],
  } as unknown as Context;
}

describe("archived project freeze", () => {
  beforeEach(() => {
    mocks.projectRows = [];
    mocks.anchorRows = [];
    mocks.requireActiveProject.mockReset();
    mocks.projectsWithFeature.mockReset().mockResolvedValue(["p1"]);
  });

  it("rejects agile write capabilities on archived projects with 409 while allowing reads", async () => {
    mocks.requireActiveProject.mockRejectedValue(
      new HTTPException(409, { message: "Project is archived" }),
    );

    await expect(
      authoriseProject(
        fakeContext(),
        { workspaceId: "ws1", projectId: "p1" },
        "project:read",
      ),
    ).resolves.toMatchObject({ actor: { userId: "u1" } });

    await expect(
      authoriseProject(
        fakeContext(),
        { workspaceId: "ws1", projectId: "p1" },
        "work_item:read",
      ),
    ).resolves.toMatchObject({ actor: { userId: "u1" } });

    await expect(
      authoriseProject(
        fakeContext(),
        { workspaceId: "ws1", projectId: "p1" },
        "project:manage_settings",
      ),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      authoriseProject(
        fakeContext(),
        { workspaceId: "ws1", projectId: "p1" },
        "work_item:update",
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("rejects pages project:update on archived projects with 409 and sets canEdit=false on reads", async () => {
    mocks.projectRows = [
      {
        id: "p1",
        workspaceId: "ws1",
        organisationId: null,
        name: "Archived",
        archivedAt: new Date("2026-10-01T00:00:00Z"),
      },
    ];

    const readResult = await authorisePages(fakeContext(), "project:read");
    expect(readResult.canEdit).toBe(false);

    await expect(
      authorisePages(fakeContext(), "project:update"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("rejects sub-resource pending deletion load on archived projects with 409", async () => {
    const tx = {
      execute: async () => {},
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.milestoneTable) {
            return {
              where: () => ({
                limit: async () => [{ projectId: "p1" }],
              }),
            };
          }
          return {
            where: () => ({
              for: () => ({
                limit: async () => [
                  {
                    id: "p1",
                    workspaceId: "ws1",
                    organisationId: null,
                    name: "Archived",
                    archivedAt: new Date("2026-10-01T00:00:00Z"),
                  },
                ],
              }),
            }),
          };
        },
      }),
    };

    await expect(
      milestoneDeletionTarget.load(tx as never, "m1"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("locks project before cycle in cycleDeletionTarget.load and rejects archived projects", async () => {
    const order: string[] = [];
    mocks.requireActiveProject.mockImplementation(async () => {
      order.push("requireActiveProject");
      throw new HTTPException(409, { message: "Project is archived" });
    });
    const tx = {
      execute: async () => {},
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => {
              order.push("lockCycle");
              return { limit: async () => [] };
            },
            limit: async () => [{ projectId: "p1", workspaceId: "ws1" }],
          }),
        }),
      }),
    };

    await expect(
      cycleDeletionTarget.load(tx as never, "c1"),
    ).rejects.toMatchObject({ status: 409 });
    expect(order).toEqual(["requireActiveProject"]);
  });

  it("rejects project feature-flag writes on archived projects with 409", async () => {
    mocks.requireActiveProject.mockRejectedValue(
      new HTTPException(409, { message: "Project is archived" }),
    );
    await expect(
      patchProjectFeatures(
        "p1",
        "ws1",
        [{ key: "feature.cycles", enabled: true }],
        { userId: "u1", personId: "person1" },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.requireActiveProject).toHaveBeenCalledWith(
      "p1",
      "ws1",
      expect.objectContaining({ lock: "share" }),
    );
  });
});
