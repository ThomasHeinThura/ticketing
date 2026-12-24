/**
 * Read-only report of the two v2.1 data anomalies: import runs left `running`, and live work
 * items whose start is after their due date. It never writes. Finish a run through
 * `POST /api/imports/{id}/finish` and correct dates through the work-item API, so permission
 * checks, audit history and reminders apply.
 */
export type RunFacts = {
  pluginId: string;
  lastCommittedChunk: number;
  committedChunks: number;
  hasLiveChunk: boolean;
  pendingAttachments: number;
};

export function classifyRun(run: RunFacts) {
  if (run.hasLiveChunk || run.pendingAttachments > 0)
    return "blocked_active_work" as const;
  if (run.committedChunks === 0) return "running_without_commits" as const;
  if (
    run.pluginId !== "import.mcp" ||
    run.committedChunks !== run.lastCommittedChunk + 1
  )
    return "needs_investigation" as const;
  return "finish_candidate" as const;
}

export const RUN_NOTES: Record<ReturnType<typeof classifyRun>, string> = {
  blocked_active_work:
    "A preview, approval or attachment recovery is still active.",
  running_without_commits:
    "Nothing is committed yet; confirm with the operator whether the run was abandoned.",
  needs_investigation:
    "Not a records import, or its committed chunks are not contiguous.",
  finish_candidate:
    "Confirm with the operator that the source stream is complete, then call the finish endpoint.",
};

export function describeInvertedItem(item: {
  id: string;
  version: number;
  startDate: Date | null;
  dueDate: Date | null;
}) {
  return {
    id: item.id,
    version: item.version,
    startDate: item.startDate?.toISOString() ?? null,
    dueDate: item.dueDate?.toISOString() ?? null,
  };
}

async function main() {
  const [
    { and, asc, eq, isNull, sql },
    { default: db, schema },
    { importChunkTable },
    { countPendingAttachmentLedgers, findUnresolvedFinishChunk },
  ] = await Promise.all([
    import("drizzle-orm"),
    import("../src/database"),
    import("../src/database/schema-imports"),
    import("../src/imports/finish.repository"),
  ]);
  const report = await db.transaction(
    async (tx) => {
      const runs = await tx
        .select({
          id: schema.importRunTable.id,
          version: schema.importRunTable.version,
          pluginId: schema.importRunTable.pluginId,
          lastCommittedChunk: schema.importRunTable.lastCommittedChunk,
          updatedAt: schema.importRunTable.updatedAt,
        })
        .from(schema.importRunTable)
        .where(eq(schema.importRunTable.state, "running"))
        .orderBy(asc(schema.importRunTable.id));
      const importRuns = [];
      for (const run of runs) {
        const [chunks] = await tx
          .select({ committed: sql<number>`count(*)::int` })
          .from(importChunkTable)
          .where(
            and(
              eq(importChunkTable.importRunId, run.id),
              eq(importChunkTable.state, "committed"),
            ),
          );
        const facts = {
          ...run,
          committedChunks: chunks?.committed ?? 0,
          hasLiveChunk: Boolean(await findUnresolvedFinishChunk(tx, run.id)),
          pendingAttachments: await countPendingAttachmentLedgers(tx, run.id),
        };
        const classification = classifyRun(facts);
        importRuns.push({
          ...facts,
          classification,
          note: RUN_NOTES[classification],
        });
      }
      const items = await tx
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
        .orderBy(asc(schema.workItemTable.id));
      return { importRuns, invertedWorkItems: items.map(describeInvertedItem) };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1]?.endsWith("report-v2-1-data.ts"))
  main()
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : "Report failed"}\n`,
      );
      process.exitCode = 1;
    })
    .finally(async () =>
      (await import("../src/database")).getDatabasePool().end(),
    );
