import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export type StuckRunFacts = {
  id: string;
  expectedChunks: number;
  committedChunks: number;
  pendingApprovals: number;
  unresolvedDeferredWrites: number;
  unresolvedAttachments: number;
  previewOnly: boolean;
  version: number;
};

export type RepairEntry = Record<string, unknown>;

export function classifyStuckRun(run: StuckRunFacts) {
  if (run.committedChunks === 0 && run.previewOnly)
    return "preview_only_abandoned" as const;
  if (
    run.committedChunks !== run.expectedChunks ||
    run.pendingApprovals > 0 ||
    run.unresolvedDeferredWrites > 0 ||
    run.unresolvedAttachments > 0
  )
    return "blocked_incomplete" as const;
  return "ready_to_finish" as const;
}

function isIsoCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function buildManifest(input: {
  runs: StuckRunFacts[];
  workItems: Array<{
    id: string;
    version: number;
    startDate: string | null;
    dueDate: string | null;
  }>;
  corrections?: Array<{
    id: string;
    expectedVersion: number;
    startDate: string;
    dueDate: string;
    verifiedSource: string;
  }>;
}) {
  const corrections = new Map(
    (input.corrections ?? []).map((entry) => [entry.id, entry]),
  );
  const runs = input.runs
    .map((run) => ({
      id: run.id,
      expectedVersion: run.version,
      beforeState: "running",
      classification: classifyStuckRun(run),
      actionNote:
        classifyStuckRun(run) === "ready_to_finish"
          ? "Requires the import finish lifecycle; this tool will not change the run."
          : "No mutation.",
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const workItems = input.workItems
    .filter(
      (item) => item.startDate && item.dueDate && item.startDate > item.dueDate,
    )
    .map((item) => {
      const correction = corrections.get(item.id);
      const verified =
        correction?.expectedVersion === item.version &&
        Boolean(correction.verifiedSource.trim()) &&
        isIsoCalendarDate(correction.startDate) &&
        isIsoCalendarDate(correction.dueDate) &&
        correction.startDate <= correction.dueDate;
      return {
        id: item.id,
        expectedVersion: item.version,
        startDate: item.startDate,
        dueDate: item.dueDate,
        correction: verified
          ? { startDate: correction.startDate, dueDate: correction.dueDate }
          : null,
        actionNote: verified
          ? "Restore the before-image dates if no later version exists."
          : null,
        skipReason: verified ? null : "requires_verified_source_correction",
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, runs, workItems };
}

export function manifestSha256(manifest: unknown) {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

export function parseRepairArgs(args: string[]) {
  const dryRun = args.includes("--dry-run") || !args.includes("--apply");
  const apply = args.includes("--apply") && !dryRun;
  const confirmAt = args.indexOf("--confirm-manifest-sha256");
  const confirm = confirmAt >= 0 ? args[confirmAt + 1] : undefined;
  const correctionAt = args.indexOf("--corrections");
  const correctionsPath =
    correctionAt >= 0 ? args[correctionAt + 1] : undefined;
  if (apply && (!confirm || !/^[a-f0-9]{64}$/u.test(confirm)))
    throw new Error("--apply requires --confirm-manifest-sha256 <sha256>");
  return { apply, dryRun, confirm, correctionsPath };
}

export function verifyManifestConfirmation(expected: string, supplied: string) {
  if (expected !== supplied)
    throw new Error("Manifest SHA-256 mismatch; no writes were made");
}

export function assertImportRunRepairSupported(
  manifest: ReturnType<typeof buildManifest>,
) {
  if (manifest.runs.some((run) => run.classification === "ready_to_finish"))
    throw new Error(
      "Ready import runs require the supported finish lifecycle; no writes were made",
    );
}

export function assertNoStateDrift(
  expected: Array<{ id: string; version: number; state?: string }>,
  live: Array<{ id: string; version: number; state?: string }>,
) {
  if (
    expected.length !== live.length ||
    expected.some(
      (row) =>
        !live.some(
          (current) =>
            current.id === row.id &&
            current.version === row.version &&
            (row.state === undefined || current.state === row.state),
        ),
    )
  )
    throw new Error("Live state drifted; transaction aborted before writes");
}

async function main() {
  const args = parseRepairArgs(process.argv.slice(2));
  const [
    { and, asc, eq, inArray, isNull, sql },
    { default: db, schema },
    { importChunkTable },
  ] = await Promise.all([
    import("drizzle-orm"),
    import("../src/database"),
    import("../src/database/schema-imports"),
  ]);
  const [runs, items] = await Promise.all([
    db
      .select({
        id: schema.importRunTable.id,
        version: schema.importRunTable.version,
        state: schema.importRunTable.state,
        lastCommittedChunk: schema.importRunTable.lastCommittedChunk,
        stats: schema.importRunTable.stats,
        dryRunDigest: schema.importRunTable.dryRunDigest,
      })
      .from(schema.importRunTable)
      .where(eq(schema.importRunTable.state, "running"))
      .orderBy(asc(schema.importRunTable.id)),
    db
      .select({
        id: schema.workItemTable.id,
        version: schema.workItemTable.version,
        startDate: schema.workItemTable.startDate,
        dueDate: schema.workItemTable.dueDate,
      })
      .from(schema.workItemTable)
      .where(
        and(
          isNull(schema.workItemTable.deletedAt),
          sql`${schema.workItemTable.startDate} > ${schema.workItemTable.dueDate}`,
        ),
      )
      .orderBy(asc(schema.workItemTable.id)),
  ]);
  const chunks =
    runs.length === 0
      ? []
      : await db
          .select({
            runId: importChunkTable.importRunId,
            sequence: importChunkTable.sequence,
            state: importChunkTable.state,
            pendingActionId: importChunkTable.pendingActionId,
          })
          .from(importChunkTable)
          .where(
            and(
              inArray(
                importChunkTable.importRunId,
                runs.map((run) => run.id),
              ),
              eq(importChunkTable.state, "committed"),
            ),
          );
  const corrections = args.correctionsPath
    ? JSON.parse(await readFile(args.correctionsPath, "utf8"))
    : [];
  const runFacts: StuckRunFacts[] = runs.map((run) => {
    const committed = chunks.filter((chunk) => chunk.runId === run.id);
    const stats = run.stats as Record<string, number>;
    return {
      id: run.id,
      version: run.version,
      expectedChunks: run.lastCommittedChunk + 1,
      committedChunks: committed.filter(
        (chunk) => chunk.sequence <= run.lastCommittedChunk,
      ).length,
      pendingApprovals: Number(stats.pendingApprovals ?? 0),
      unresolvedDeferredWrites: Number(stats.unresolvedDeferredWrites ?? 0),
      unresolvedAttachments: Number(stats.unresolvedAttachments ?? 0),
      previewOnly: committed.length === 0 && Boolean(run.dryRunDigest),
    };
  });
  const manifest = buildManifest({
    runs: runFacts,
    workItems: items.map((item) => ({
      ...item,
      startDate: item.startDate?.toISOString().slice(0, 10) ?? null,
      dueDate: item.dueDate?.toISOString().slice(0, 10) ?? null,
    })),
    corrections,
  });
  const digest = manifestSha256(manifest);
  const markdown = [
    "# TaskDesk v2.1 data repair manifest",
    "",
    `SHA-256: \`${digest}\``,
    "",
    "| Type | ID | Action | Skip reason |",
    "| --- | --- | --- | --- |",
    ...manifest.runs.map(
      (run) =>
        `| Import run | ${run.id} | ${run.classification} | ${run.classification === "blocked_incomplete" ? "incomplete stream" : ""} |`,
    ),
    ...manifest.workItems.map(
      (item) =>
        `| Work item | ${item.id} | ${item.correction ? "apply verified correction" : "skip"} | ${item.skipReason ?? ""} |`,
    ),
  ].join("\n");
  process.stdout.write(
    `${JSON.stringify({ manifest, sha256: digest }, null, 2)}\n\n${markdown}\n`,
  );
  if (!args.apply) return;
  verifyManifestConfirmation(digest, args.confirm ?? "");
  assertImportRunRepairSupported(manifest);
  const verifiedWorkItems = manifest.workItems.filter(
    (item) => item.correction,
  );
  if (verifiedWorkItems.length === 0) return;
  await db.transaction(async (tx) => {
    const lockedItems = await tx
      .select()
      .from(schema.workItemTable)
      .where(
        inArray(
          schema.workItemTable.id,
          verifiedWorkItems.map((item) => item.id),
        ),
      )
      .for("update");
    assertNoStateDrift(
      verifiedWorkItems.map((item) => ({
        id: item.id,
        version: item.expectedVersion,
      })),
      lockedItems.map((row) => ({ id: row.id, version: row.version })),
    );
    for (const item of verifiedWorkItems) {
      const row = lockedItems.find((entry) => entry.id === item.id);
      if (!row)
        throw new Error("Locked work item disappeared; transaction aborted");
      const correction = item.correction as {
        startDate: string;
        dueDate: string;
      };
      const updated = await tx
        .update(schema.workItemTable)
        .set({
          startDate: new Date(`${correction.startDate}T00:00:00.000Z`),
          dueDate: new Date(`${correction.dueDate}T00:00:00.000Z`),
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.workItemTable.id, row.id),
            eq(schema.workItemTable.version, row.version),
          ),
        )
        .returning({ id: schema.workItemTable.id });
      if (updated.length !== 1)
        throw new Error(
          "Work item version drifted during update; transaction aborted",
        );
    }
  });
}

if (process.argv[1]?.endsWith("repair-v2-1-data.ts"))
  main()
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : "Repair failed"}\n`,
      );
      process.exitCode = 1;
    })
    .finally(async () =>
      (await import("../src/database")).getDatabasePool().end(),
    );
