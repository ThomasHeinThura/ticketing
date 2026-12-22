/**
 * Records-import lifecycle unit tests (PR 1 lane B). These cover only pure, side-effect-free
 * schema and normalization logic, so they must never import the database layer. The DB-backed
 * lifecycle (finish semantics, replay, commit rejection after finish, date-pair enforcement under
 * row lock) lives in `apps/api/src/work-item/lifecycle-invariants.integration.test.ts`, which is
 * marked for the coordinator to run against a fresh scratch PostgreSQL database — DO NOT run it
 * against the live native PostgreSQL on port 62870.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  Executor,
  Transaction,
} from "../../../apps/api/src/database/executor";
import { toRecord } from "../../../apps/api/src/imports/adapters/plane/normalize";
import {
  finishImportRunBody,
  importItemDatePairIsInvalid,
  normalizeImportTitleForCollision,
} from "../../../apps/api/src/imports/schema";
import { insertImportLossRows } from "../../../apps/api/src/imports/service";
import { resolveDeferredImportLinks } from "../../../apps/api/src/imports/writer/relations";
import {
  IMPORT_LOSS_INSERT_BATCH_SIZE,
  type ImportLoss,
  importLossInsertBatches,
} from "../../../apps/api/src/imports/writer/types";
import {
  workItemDatePairIsInvalid,
  workItemDatePairValidationMessage,
} from "../../../apps/api/src/work-item/schema";

const relationRepositoryMocks = vi.hoisted(() => ({
  listDeferredImportProvenanceRows: vi.fn(),
  lockLiveWorkItemInProject: vi.fn(),
  lockProjectHierarchy: vi.fn(),
  updateDeferredImportProvenanceLinks: vi.fn(),
}));

vi.mock("../../../apps/api/src/imports/writer/relations.repository", () => ({
  listDeferredImportProvenanceRows:
    relationRepositoryMocks.listDeferredImportProvenanceRows,
  lockLiveWorkItemInProject: relationRepositoryMocks.lockLiveWorkItemInProject,
  lockProjectHierarchy: relationRepositoryMocks.lockProjectHierarchy,
  updateDeferredImportProvenanceLinks:
    relationRepositoryMocks.updateDeferredImportProvenanceLinks,
}));

const date = (value: string) => new Date(value);

describe("workItemDatePairIsInvalid", () => {
  it("rejects startDate strictly after dueDate", () => {
    expect(
      workItemDatePairIsInvalid(
        date("2025-03-02T00:00:00.000Z"),
        date("2025-03-01T00:00:00.000Z"),
      ),
    ).toBe(true);
  });
  it("allows equality", () => {
    const same = date("2025-03-01T00:00:00.000Z");
    expect(workItemDatePairIsInvalid(same, new Date(same.getTime()))).toBe(
      false,
    );
  });
  it("allows either endpoint null, undefined or omitted", () => {
    expect(
      workItemDatePairIsInvalid(null, date("2025-03-01T00:00:00.000Z")),
    ).toBe(false);
    expect(
      workItemDatePairIsInvalid(date("2025-03-01T00:00:00.000Z"), null),
    ).toBe(false);
    expect(workItemDatePairIsInvalid(null, null)).toBe(false);
    expect(workItemDatePairIsInvalid(undefined, undefined)).toBe(false);
  });
  it("allows startDate before dueDate", () => {
    expect(
      workItemDatePairIsInvalid(
        date("2025-03-01T00:00:00.000Z"),
        date("2025-03-02T00:00:00.000Z"),
      ),
    ).toBe(false);
  });
});

describe("workItemDatePairValidationMessage", () => {
  it("is field-specific", () => {
    expect(workItemDatePairValidationMessage("startDate")).toContain(
      "startDate",
    );
    expect(workItemDatePairValidationMessage("dueDate")).toContain("dueDate");
    expect(workItemDatePairValidationMessage("startDate")).not.toBe(
      workItemDatePairValidationMessage("dueDate"),
    );
  });
});

describe("importItemDatePairIsInvalid", () => {
  it("matches the work-item predicate for merged pairs", () => {
    expect(
      importItemDatePairIsInvalid({
        startDate: date("2025-03-02T00:00:00.000Z"),
        dueDate: date("2025-03-01T00:00:00.000Z"),
      }),
    ).toBe(true);
    expect(
      importItemDatePairIsInvalid({
        startDate: date("2025-03-01T00:00:00.000Z"),
        dueDate: date("2025-03-01T00:00:00.000Z"),
      }),
    ).toBe(false);
    expect(importItemDatePairIsInvalid({})).toBe(false);
  });
});

describe("normalizeImportTitleForCollision", () => {
  it("folds case, trims, collapses whitespace and applies NFKC", () => {
    expect(normalizeImportTitleForCollision("  Hello   World ")).toBe(
      "hello world",
    );
    expect(normalizeImportTitleForCollision("Hello World")).toBe(
      normalizeImportTitleForCollision("HELLO   WORLD"),
    );
    expect(normalizeImportTitleForCollision("\tA\n\nB\t")).toBe("a b");
    // NFKC: full-width latin letters and ideographic spaces fold onto ASCII.
    expect(normalizeImportTitleForCollision("Ｈｅｌｌｏ")).toBe("hello");
    expect(normalizeImportTitleForCollision("Ｈｅｌｌｏ　 　Ｗｏｒｌｄ")).toBe(
      "hello world",
    );
  });
});

describe("finishImportRunBody", () => {
  it("accepts a positive safe integer expectedVersion and nothing else", () => {
    expect(finishImportRunBody.safeParse({ expectedVersion: 1 }).success).toBe(
      true,
    );
    expect(finishImportRunBody.safeParse({ expectedVersion: 0 }).success).toBe(
      false,
    );
    expect(finishImportRunBody.safeParse({ expectedVersion: -1 }).success).toBe(
      false,
    );
    expect(
      finishImportRunBody.safeParse({ expectedVersion: 1.5 }).success,
    ).toBe(false);
    expect(
      finishImportRunBody.safeParse({
        expectedVersion: Number.MAX_SAFE_INTEGER + 1,
      }).success,
    ).toBe(false);
    expect(
      finishImportRunBody.safeParse({ expectedVersion: 1, confirm: true })
        .success,
    ).toBe(false);
    expect(finishImportRunBody.safeParse({}).success).toBe(false);
  });
});

describe("plane normalize: invalid date pair is a fixed-code loss, never a crash", () => {
  const baseIssue = {
    id: "issue-1",
    name: "Pair test",
    sequence_id: 7,
    project_id: "proj-1",
    created_at: "2025-01-01T00:00:00Z",
    updated_at: "2025-01-02T00:00:00Z",
  };
  const context = {
    slug: "acme",
    webUrl: "https://plane.example",
    project: { id: "proj-1", identifier: "ENG", name: "Engineering" },
    lookups: {
      members: new Map(),
      states: new Map(),
      labels: new Map(),
      types: new Map(),
      cycleOf: new Map(),
      modulesOf: new Map(),
    },
  };

  it("attaches date_pair_invalid when start_date is after target_date", () => {
    const record = toRecord(
      {
        ...baseIssue,
        start_date: "2025-03-02T00:00:00Z",
        target_date: "2025-03-01T00:00:00Z",
      },
      context,
    );
    expect(record).toBeTruthy();
    expect(
      record?.losses?.some((loss) => loss.code === "date_pair_invalid"),
    ).toBe(true);
  });

  it("attaches no loss for equality or valid order", () => {
    for (const [start, due] of [
      ["2025-03-01T00:00:00Z", "2025-03-01T00:00:00Z"],
      ["2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z"],
    ]) {
      const record = toRecord(
        { ...baseIssue, start_date: start, target_date: due },
        context,
      );
      expect(
        record?.losses?.some((loss) => loss.code === "date_pair_invalid") ??
          false,
      ).toBe(false);
    }
  });
});

describe("importLossInsertBatches", () => {
  it("persists more than 20,000 distinct losses across bounded batches without truncation", async () => {
    const losses: ImportLoss[] = Array.from({ length: 20_501 }, (_, index) => ({
      code: "relation_target_unavailable",
      sourceType: "issue",
      sourceId: `loss-${index}`,
      entity: "relation",
      entitySourceId: `target-${index}`,
    }));
    const inserted: Array<Array<{ sourceId: string }>> = [];
    const executor = {
      insert: () => ({
        values: (values: Array<{ sourceId: string }>) => ({
          onConflictDoNothing: async () => {
            inserted.push(values);
          },
        }),
      }),
    } as unknown as Executor;

    const batches = importLossInsertBatches(losses);
    for (const batch of batches)
      await insertImportLossRows(
        executor,
        {
          workspaceId: "workspace-1",
          importRunId: "run-1",
          importChunkId: null,
        },
        batch,
      );

    expect(batches).toHaveLength(21);
    expect(batches.every((batch) => batch.length <= 1000)).toBe(true);
    expect(batches.flat()).toEqual(losses);
    expect(inserted.every((batch) => batch.length <= 500)).toBe(true);
    expect(inserted.flat()).toHaveLength(20_501);
    expect(new Set(inserted.flat().map((loss) => loss.sourceId)).size).toBe(
      20_501,
    );
  });
});

describe("resolveDeferredImportLinks loss flushing", () => {
  it("flushes finalization losses incrementally at the bounded batch size", async () => {
    const rowCount = IMPORT_LOSS_INSERT_BATCH_SIZE * 2 + 5;
    const rows = Array.from({ length: rowCount }, (_, index) => ({
      id: `provenance-${index}`,
      workItemId: `work-item-${index}`,
      externalId: `issue:source-${index}`,
      deferred: {
        self: { sourceType: "issue", sourceId: `source-${index}` },
        parent: { sourceType: "issue", sourceId: `missing-parent-${index}` },
      },
    }));
    relationRepositoryMocks.listDeferredImportProvenanceRows.mockResolvedValue(
      rows,
    );
    relationRepositoryMocks.updateDeferredImportProvenanceLinks.mockResolvedValue(
      undefined,
    );
    const emptyLookup = {
      innerJoin: vi.fn(),
      where: vi.fn(),
      limit: vi.fn(async () => []),
    };
    emptyLookup.innerJoin.mockReturnValue(emptyLookup);
    emptyLookup.where.mockReturnValue(emptyLookup);
    const from = vi.fn(() => emptyLookup);
    const tx = {
      select: vi.fn(() => ({ from })),
    } as unknown as Transaction;
    const writer = {
      tx,
      workspaceId: "workspace-1",
      organisationId: "organisation-1",
      projectId: "project-1",
      runId: "run-1",
      pluginId: "import.mcp",
      system: "unit-source",
      now: new Date(),
      people: new Map(),
      losses: [] as ImportLoss[],
      stats: { placeholdersCreated: 0 },
    };
    const flushes: ImportLoss[][] = [];

    const result = await resolveDeferredImportLinks(writer, {
      finalize: true,
      onLosses: async (losses) => {
        flushes.push([...losses]);
      },
    });

    expect(result).toEqual({ resolved: 0, remaining: 0, processed: rowCount });
    expect(flushes.map((batch) => batch.length)).toEqual([
      IMPORT_LOSS_INSERT_BATCH_SIZE,
      IMPORT_LOSS_INSERT_BATCH_SIZE,
      5,
    ]);
    expect(
      flushes.every((batch) => batch.length <= IMPORT_LOSS_INSERT_BATCH_SIZE),
    ).toBe(true);
    expect(flushes.flat()).toHaveLength(rowCount);
    expect(writer.losses).toHaveLength(0);
    expect(
      relationRepositoryMocks.updateDeferredImportProvenanceLinks,
    ).toHaveBeenCalledTimes(rowCount);
  });

  it("keeps missing-target relations pending on non-finalizing passes and acquires hierarchy lock before row locks", async () => {
    relationRepositoryMocks.listDeferredImportProvenanceRows.mockReset();
    relationRepositoryMocks.lockLiveWorkItemInProject.mockReset();
    relationRepositoryMocks.lockProjectHierarchy.mockReset();
    relationRepositoryMocks.updateDeferredImportProvenanceLinks.mockReset();
    const callOrder: string[] = [];
    relationRepositoryMocks.lockProjectHierarchy.mockImplementation(
      async () => {
        callOrder.push("hierarchy");
      },
    );
    relationRepositoryMocks.lockLiveWorkItemInProject.mockImplementation(
      async () => {
        callOrder.push("item");
        return false;
      },
    );
    relationRepositoryMocks.listDeferredImportProvenanceRows.mockResolvedValue([
      {
        id: "prov-1",
        workItemId: "item-moved",
        externalId: "ext-1",
        deferred: {
          self: { sourceType: "issue", sourceId: "ext-1" },
          relations: [
            {
              type: "blocks",
              target: { sourceType: "issue", sourceId: "target-missing" },
            },
          ],
        },
      },
    ]);
    const tx = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => [],
            }),
          }),
        }),
      }),
    } as unknown as Transaction;
    const writer = {
      tx,
      workspaceId: "ws-1",
      organisationId: "org-1",
      projectId: "project-1",
      runId: "run-1",
      pluginId: "import.mcp",
      system: "unit-source",
      now: new Date(),
      people: new Map(),
      losses: [] as ImportLoss[],
      stats: { placeholdersCreated: 0 },
    };

    const chunkResult = await resolveDeferredImportLinks(writer, {
      finalize: false,
    });
    expect(chunkResult).toEqual({ resolved: 0, remaining: 1, processed: 1 });
    expect(writer.losses).toHaveLength(0);
    expect(
      relationRepositoryMocks.lockLiveWorkItemInProject,
    ).not.toHaveBeenCalled();

    callOrder.length = 0;
    const finishFlushed: ImportLoss[] = [];
    const finishResult = await resolveDeferredImportLinks(writer, {
      finalize: true,
      onLosses: async (losses) => {
        finishFlushed.push(...losses);
      },
    });
    expect(finishResult).toEqual({ resolved: 0, remaining: 0, processed: 1 });
    expect(callOrder[0]).toBe("hierarchy");
    expect(callOrder.indexOf("item")).toBeGreaterThan(
      callOrder.indexOf("hierarchy"),
    );
    expect(finishFlushed).toHaveLength(1);
    expect(finishFlushed[0]?.code).toBe("relation_invalid");
  });

  it("flushes all moved-source deferred relation losses via onLosses when targets arrive on a non-finalizing chunk", async () => {
    relationRepositoryMocks.listDeferredImportProvenanceRows.mockReset();
    relationRepositoryMocks.lockLiveWorkItemInProject.mockReset();
    relationRepositoryMocks.lockProjectHierarchy.mockReset();
    relationRepositoryMocks.updateDeferredImportProvenanceLinks.mockReset();
    relationRepositoryMocks.lockProjectHierarchy.mockResolvedValue(undefined);
    relationRepositoryMocks.lockLiveWorkItemInProject.mockResolvedValue(false);
    relationRepositoryMocks.updateDeferredImportProvenanceLinks.mockResolvedValue(
      undefined,
    );
    const sourceCount = 26;
    const relationsPerSource = 40;
    relationRepositoryMocks.listDeferredImportProvenanceRows.mockResolvedValue(
      Array.from({ length: sourceCount }, (_, sourceIndex) => ({
        id: `prov-moved-${sourceIndex}`,
        workItemId: `item-moved-${sourceIndex}`,
        externalId: `moved-${sourceIndex}`,
        deferred: {
          self: { sourceType: "issue", sourceId: `moved-${sourceIndex}` },
          relations: Array.from(
            { length: relationsPerSource },
            (_, relationIndex) => ({
              type: "relates",
              target: {
                sourceType: "issue",
                sourceId: `target-${relationIndex}`,
              },
            }),
          ),
        },
      })),
    );
    const tx = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                { id: "target-item", projectId: "project-1" },
              ],
            }),
          }),
        }),
      }),
    } as unknown as Transaction;
    const writer = {
      tx,
      workspaceId: "ws-1",
      organisationId: "org-1",
      projectId: "project-1",
      runId: "run-1",
      pluginId: "import.mcp",
      system: "unit-source",
      now: new Date(),
      people: new Map(),
      losses: [] as ImportLoss[],
      stats: { placeholdersCreated: 0 },
    };
    const flushes: ImportLoss[][] = [];

    const result = await resolveDeferredImportLinks(writer, {
      finalize: false,
      onLosses: async (losses) => {
        flushes.push([...losses]);
      },
    });

    expect(result).toEqual({
      resolved: 0,
      remaining: 0,
      processed: sourceCount,
    });
    const flushed = flushes.flat();
    expect(flushed).toHaveLength(sourceCount * relationsPerSource);
    expect(new Set(flushed.map((loss) => loss.sourceId)).size).toBe(
      sourceCount,
    );
    expect(flushed.every((loss) => loss.code === "relation_invalid")).toBe(
      true,
    );
    expect(writer.losses).toHaveLength(0);
    expect(
      relationRepositoryMocks.updateDeferredImportProvenanceLinks,
    ).toHaveBeenCalledTimes(sourceCount);
  });
});
