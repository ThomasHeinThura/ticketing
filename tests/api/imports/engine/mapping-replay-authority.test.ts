import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  completeness,
  entryKey,
  type MappingEntry,
} from "../../../../apps/api/src/imports/engine/mapping";

const mocks = vi.hoisted(() => ({
  actor: {
    userId: "user-1",
    actorType: "api_key" as const,
    apiKeyId: "key-1",
    impersonatedBy: null,
  },
  transaction: vi.fn(),
  requireAdmin: vi.fn(),
  requireProjectCapability: vi.fn(),
  loadRun: vi.fn(),
  loadProfile: vi.fn(),
  staffPeople: vi.fn(),
  tx: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("../../../../apps/api/src/imports/repository", () => ({
  lockImportRunWorkspaceShare: vi.fn().mockResolvedValue("workspace-1"),
  lockImportWorkspaceShare: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../../apps/api/src/database", async (original) => {
  const actual =
    await original<typeof import("../../../../apps/api/src/database")>();
  return {
    ...actual,
    default: { transaction: mocks.transaction },
  };
});
vi.mock("../../../../apps/api/src/imports/access", () => ({
  importActor: () => mocks.actor,
  requireImportInstanceAdmin: mocks.requireAdmin,
  requireImportProjectCapability: mocks.requireProjectCapability,
}));
vi.mock(
  "../../../../apps/api/src/imports/engine/mapping-replay.repository",
  () => ({
    loadEngineMappingReplayProfile: mocks.loadProfile,
    loadEngineMappingReplayRun: mocks.loadRun,
  }),
);
vi.mock("../../../../apps/api/src/imports/engine/store", async (original) => {
  const actual =
    await original<
      typeof import("../../../../apps/api/src/imports/engine/store")
    >();
  return {
    ...actual,
    staffPeopleInWorkspaceOrganisation: mocks.staffPeople,
  };
});

import { revalidateImportMappingReplay } from "../../../../apps/api/src/imports/engine/mapping-replay";

const at = "2026-12-19T08:30:00.000Z";

function entriesFixture(): MappingEntry[] {
  return [
    {
      domain: "person",
      value: "ann@example.com",
      target: { kind: "target", id: "person-ann" },
      status: "confirmed",
      affected: 2,
    },
    {
      domain: "state",
      value: "Backlog",
      target: { kind: "group", group: "backlog" },
      status: "confirmed",
      affected: 3,
    },
    {
      domain: "type",
      value: "Bug",
      target: { kind: "target", id: "type-1" },
      status: "confirmed",
      affected: 3,
    },
  ];
}

function receiptFixture(entries = entriesFixture(), mappingVersion = 2) {
  return {
    runId: "run-1",
    mappingVersion,
    entries,
    completeness: completeness(entries),
    discovery: {
      counts: { issue: 3 },
      totalRecords: 3,
      unreadable: {},
      at,
      facets: entries.map((entry) => ({
        domain: entry.domain,
        value: entry.value,
        count: entry.affected,
      })),
    },
  };
}

function inputFixture() {
  return {
    expectedMappingVersion: 1,
    entries: [
      {
        domain: "person",
        value: "ann@example.com",
        target: { kind: "target", id: "person-ann" },
      },
    ],
  };
}

function runFixture() {
  return {
    id: "run-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    pluginId: "import.mcp",
    sourceRef: "synthetic-source",
    sourceConnectionId: "source-1",
  };
}

function profileFixture(entries = entriesFixture(), version = 2) {
  return {
    id: "profile-1",
    version,
    mappingVersion: 1,
    mappingJson: JSON.stringify({
      version: 2,
      mode: "engine",
      entries,
    }),
  };
}

function context(body: unknown, runId = "run-1"): Context {
  return {
    req: {
      json: async () => body,
      param: (name: string) => (name === "id" ? runId : undefined),
    },
  } as unknown as Context;
}

async function expectUnavailable(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    status: 409,
    message: "Import retry result is unavailable",
  });
}

function expectNoWrites() {
  expect(mocks.tx.insert).not.toHaveBeenCalled();
  expect(mocks.tx.update).not.toHaveBeenCalled();
  expect(mocks.tx.delete).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
      callback(mocks.tx),
  );
  mocks.requireAdmin.mockResolvedValue(undefined);
  mocks.requireProjectCapability.mockResolvedValue(undefined);
  mocks.loadRun.mockResolvedValue(runFixture());
  mocks.loadProfile.mockResolvedValue(profileFixture());
  mocks.staffPeople.mockResolvedValue(new Set(["person-ann"]));
});

describe("import mapping replay authority", () => {
  it("rechecks live authority, persisted mapping facts and person targets before preserving a changed receipt", async () => {
    await expect(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    ).resolves.toBeUndefined();

    expect(mocks.requireAdmin).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "POST /api/imports/{id}/mapping",
    );
    expect(mocks.loadRun).toHaveBeenCalledExactlyOnceWith(mocks.tx, "run-1");
    expect(mocks.requireProjectCapability).toHaveBeenCalledExactlyOnceWith(
      mocks.tx,
      mocks.actor,
      "workspace-1",
      "project-1",
      "work_item:create",
    );
    expect(mocks.loadProfile).toHaveBeenCalledExactlyOnceWith(mocks.tx, {
      workspaceId: "workspace-1",
      pluginId: "import.mcp",
      sourceRef: "synthetic-source",
    });
    expect(mocks.staffPeople).toHaveBeenCalledOnce();
    const personCall = mocks.staffPeople.mock.calls[0];
    expect(personCall?.[0]).toBe(mocks.tx);
    expect(personCall?.[1]).toBe("workspace-1");
    expect([...((personCall?.[2] as string[] | undefined) ?? [])]).toEqual([
      "person-ann",
    ]);
    expectNoWrites();
  });

  it("preserves a no-op receipt whose version equals the expected version", async () => {
    await expect(
      revalidateImportMappingReplay(
        context({ ...inputFixture(), expectedMappingVersion: 2 }),
        receiptFixture(),
      ),
    ).resolves.toBeUndefined();
  });

  it("preserves a historical receipt after the persisted mapping version has legitimately advanced", async () => {
    mocks.loadProfile.mockResolvedValue(profileFixture(entriesFixture(), 3));
    await expect(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    ).resolves.toBeUndefined();
  });

  it("preserves an equal-version receipt when rediscovery changed only affected counts", async () => {
    const rediscovered = entriesFixture().map((entry) =>
      entry.domain === "state"
        ? { ...entry, affected: entry.affected + 2 }
        : entry,
    );
    mocks.loadProfile.mockResolvedValue(profileFixture(rediscovered, 2));

    await expect(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    ).resolves.toBeUndefined();
    expectNoWrites();
  });

  it("preserves distinct exact mapping keys when the host collator equates their Unicode spellings", async () => {
    const precomposed = "label-é";
    const decomposed = "label-e\u0301";
    expect(precomposed).not.toBe(decomposed);
    expect(
      entryKey("label", precomposed).localeCompare(
        entryKey("label", decomposed),
      ),
    ).toBe(0);
    const entries: MappingEntry[] = [
      {
        domain: "label",
        value: precomposed,
        target: { kind: "ignore" },
        status: "confirmed",
        affected: 1,
      },
      {
        domain: "label",
        value: decomposed,
        target: { kind: "ignore" },
        status: "confirmed",
        affected: 1,
      },
    ];
    mocks.loadProfile.mockResolvedValue(profileFixture(entries, 2));

    await expect(
      revalidateImportMappingReplay(
        context({ expectedMappingVersion: 2, entries: [] }),
        receiptFixture(entries),
      ),
    ).resolves.toBeUndefined();
  });

  it("refuses exact duplicate mapping keys", async () => {
    const entries = entriesFixture();
    const first = entries[0];
    if (!first) throw new Error("fixture entries missing");
    entries.push({ ...first });

    await expectUnavailable(
      revalidateImportMappingReplay(
        context({ expectedMappingVersion: 2, entries: [] }),
        receiptFixture(entries),
      ),
    );
    expect(mocks.loadProfile).not.toHaveBeenCalled();
  });

  it("fails closed when the current version still matches but its entries differ", async () => {
    const changed = entriesFixture().map((entry) =>
      entry.domain === "state"
        ? { ...entry, target: { kind: "group", group: "started" } as const }
        : entry,
    );
    mocks.loadProfile.mockResolvedValue(profileFixture(changed, 2));
    await expectUnavailable(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    );
    expectNoWrites();
  });

  it("fails closed for malformed, rewritten or internally inconsistent receipts", async () => {
    const receipt = receiptFixture();
    const rewritten = [
      undefined,
      "not json",
      { ...receipt, extra: true },
      { ...receipt, runId: "run-2" },
      { ...receipt, mappingVersion: 3 },
      {
        ...receipt,
        entries: receipt.entries.map((entry) =>
          entry.domain === "person"
            ? { ...entry, target: { kind: "placeholder" } }
            : entry,
        ),
      },
      {
        ...receipt,
        completeness: { ...receipt.completeness, total: 99 },
      },
      {
        ...receipt,
        discovery: {
          ...receipt.discovery,
          facets: receipt.discovery.facets.map((facet, index) =>
            index === 0 ? { ...facet, count: 99 } : facet,
          ),
        },
      },
      { ...receipt, entries: [...receipt.entries].reverse() },
    ];

    for (const body of rewritten) {
      await expectUnavailable(
        revalidateImportMappingReplay(context(inputFixture()), body),
      );
    }
    expect(mocks.loadProfile).not.toHaveBeenCalled();
  });

  it("uses the final duplicate edit when checking the receipt's post-state", async () => {
    const input = {
      ...inputFixture(),
      entries: [
        {
          domain: "person",
          value: "ann@example.com",
          target: { kind: "placeholder" },
        },
        inputFixture().entries[0],
      ],
    };
    await expect(
      revalidateImportMappingReplay(context(input), receiptFixture()),
    ).resolves.toBeUndefined();
  });

  it("refuses a receipt that leaves a proposal unconfirmed despite confirmProposals", async () => {
    const proposed: MappingEntry = {
      domain: "label",
      value: "legacy",
      target: { kind: "ignore" },
      status: "proposed",
      affected: 1,
    };
    const entries: MappingEntry[] = [...entriesFixture(), proposed].sort(
      (left, right) =>
        JSON.stringify([left.domain, left.value]).localeCompare(
          JSON.stringify([right.domain, right.value]),
        ),
    );
    await expectUnavailable(
      revalidateImportMappingReplay(
        context({ ...inputFixture(), confirmProposals: true }),
        receiptFixture(entries),
      ),
    );
  });

  it("fails closed when the run or profile is missing, stale, malformed or not an engine mapping document", async () => {
    const input = inputFixture();
    const receipt = receiptFixture();
    mocks.loadRun.mockResolvedValue(null);
    await expect(
      revalidateImportMappingReplay(context(input), receipt),
    ).rejects.toMatchObject({ status: 404, message: "Import run not found" });

    for (const profile of [
      null,
      { ...profileFixture(), version: 1 },
      { ...profileFixture(), mappingVersion: 2 },
      { ...profileFixture(), mappingJson: "{not-json" },
      {
        ...profileFixture(),
        mappingJson: JSON.stringify({
          version: 1,
          mode: "canonical",
          entries: [],
        }),
      },
    ]) {
      mocks.loadRun.mockResolvedValue(runFixture());
      mocks.loadProfile.mockResolvedValue(profile);
      await expectUnavailable(
        revalidateImportMappingReplay(context(input), receipt),
      );
    }
  });

  it("propagates current authority denials instead of converting them into a receipt", async () => {
    mocks.requireProjectCapability.mockRejectedValue(
      new HTTPException(404, { message: "Import run not found" }),
    );
    await expect(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    ).rejects.toMatchObject({ status: 404 });
    expectNoWrites();
  });

  it("refuses live person targets that are no longer in the workspace organisation", async () => {
    mocks.staffPeople.mockResolvedValue(new Set());
    await expect(
      revalidateImportMappingReplay(context(inputFixture()), receiptFixture()),
    ).rejects.toMatchObject({
      status: 422,
      message: "mapping_person_not_in_organisation",
    });
    expectNoWrites();
  });

  it("loads the run and profile through shared locks with bounded projections", async () => {
    const repository = await vi.importActual<
      typeof import("../../../../apps/api/src/imports/engine/mapping-replay.repository")
    >("../../../../apps/api/src/imports/engine/mapping-replay.repository");

    const harness = (rows: unknown[]) => {
      const limit = vi.fn(async () => rows);
      const forShare = vi.fn(() => ({ limit }));
      const where = vi.fn(() => ({ for: forShare }));
      const from = vi.fn(() => ({ where }));
      const select = vi.fn((_selection: Record<string, unknown>) => ({ from }));
      return { select, forShare, limit };
    };

    const runQuery = harness([runFixture()]);
    await expect(
      repository.loadEngineMappingReplayRun(
        { select: runQuery.select } as never,
        "run-1",
      ),
    ).resolves.toEqual(runFixture());
    expect(Object.keys(runQuery.select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "workspaceId",
      "projectId",
      "pluginId",
      "sourceRef",
      "sourceConnectionId",
    ]);
    expect(runQuery.forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(runQuery.limit).toHaveBeenCalledExactlyOnceWith(1);

    const profile = profileFixture();
    const profileQuery = harness([profile]);
    await expect(
      repository.loadEngineMappingReplayProfile(
        { select: profileQuery.select } as never,
        {
          workspaceId: "workspace-1",
          pluginId: "import.mcp",
          sourceRef: "synthetic-source",
        },
      ),
    ).resolves.toEqual(profile);
    expect(Object.keys(profileQuery.select.mock.calls[0]?.[0] ?? {})).toEqual([
      "id",
      "version",
      "mappingVersion",
      "mappingJson",
    ]);
    expect(profileQuery.forShare).toHaveBeenCalledExactlyOnceWith("share");
    expect(profileQuery.limit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
