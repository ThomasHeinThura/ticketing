import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { z } from "../../openapi";
import {
  importActor,
  requireImportInstanceAdmin,
  requireImportProjectCapability,
} from "../access";
import { sha256Canonical } from "../content";
import { lockImportRunWorkspaceShare } from "../repository";
import { MAPPING_DOMAINS } from "./adapter";
import {
  completeness,
  entryKey,
  isValidTarget,
  type MappingEntry,
} from "./mapping";
import { mappingBodySchema, mappingTargetSchema } from "./mapping-input";
import {
  loadEngineMappingReplayProfile,
  loadEngineMappingReplayRun,
} from "./mapping-replay.repository";
import { staffPeopleInWorkspaceOrganisation } from "./store";

const count = z.number().int().nonnegative().safe();
const mappingReplayEntrySchema = z
  .object({
    domain: z.enum(MAPPING_DOMAINS),
    value: z.string(),
    target: mappingTargetSchema.nullable(),
    status: z.enum(["unmapped", "proposed", "confirmed"]),
    affected: count,
  })
  .strict();
const blockingEntrySchema = z
  .object({
    domain: z.enum(MAPPING_DOMAINS),
    value: z.string(),
    status: z.enum(["unmapped", "proposed", "confirmed"]),
    affected: count,
  })
  .strict();
const completenessSchema = z
  .object({
    complete: z.boolean(),
    total: count,
    unmapped: count,
    proposed: count,
    confirmed: count,
    ignored: count,
    blocking: z.array(blockingEntrySchema).max(200),
    stateGroups: z
      .object({
        backlog: count,
        unstarted: count,
        started: count,
        completed: count,
        cancelled: count,
      })
      .strict(),
  })
  .strict();
const discoverySchema = z
  .object({
    counts: z.record(z.string(), count),
    totalRecords: count,
    unreadable: z.record(z.string(), count),
    at: z.string().datetime().nullable(),
    facets: z.array(
      z
        .object({
          domain: z.enum(MAPPING_DOMAINS),
          value: z.string(),
          count,
        })
        .strict(),
    ),
  })
  .strict();
const mappingReplayReceiptSchema = z
  .object({
    runId: z.string().min(1),
    mappingVersion: z.number().int().positive().safe(),
    entries: z.array(mappingReplayEntrySchema),
    completeness: completenessSchema,
    discovery: discoverySchema.nullable(),
  })
  .strict();
const storedMappingSchema = z
  .object({
    version: z.literal(2),
    mode: z.literal("engine"),
    entries: z.array(mappingReplayEntrySchema),
  })
  .strict();

type Receipt = z.infer<typeof mappingReplayReceiptSchema>;
type Input = z.infer<typeof mappingBodySchema>;
type ReplayEntry = z.infer<typeof mappingReplayEntrySchema>;

function unavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

function sameCanonical(left: unknown, right: unknown) {
  return sha256Canonical(left) === sha256Canonical(right);
}

function entriesAreCoherent(entries: readonly ReplayEntry[]) {
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = entryKey(entry.domain, entry.value);
    if (keys.has(key)) return false;
    keys.add(key);
    if (entry.status === "unmapped") {
      if (entry.target !== null) return false;
    } else if (!entry.target || !isValidTarget(entry.domain, entry.target)) {
      return false;
    }
  }
  return true;
}

function editsMatchReceipt(input: Input, entries: readonly ReplayEntry[]) {
  for (const edit of input.entries)
    if (edit.target !== null && !isValidTarget(edit.domain, edit.target))
      return false;

  const byKey = new Map(
    entries.map((entry) => [entryKey(entry.domain, entry.value), entry]),
  );
  const effective = new Map<string, Input["entries"][number]>();
  for (const edit of input.entries)
    effective.set(entryKey(edit.domain, edit.value), edit);

  for (const [key, edit] of effective) {
    const entry = byKey.get(key);
    if (!entry) return false;
    if (edit.target === null) {
      if (entry.status !== "unmapped" || entry.target !== null) return false;
    } else if (
      entry.status !== "confirmed" ||
      !entry.target ||
      !sameCanonical(entry.target, edit.target)
    ) {
      return false;
    }
  }
  return (
    input.confirmProposals !== true ||
    entries.every((entry) => entry.status !== "proposed")
  );
}

function receiptIsInternallyConsistent(input: Input, receipt: Receipt) {
  if (
    receipt.mappingVersion !== input.expectedMappingVersion &&
    receipt.mappingVersion !== input.expectedMappingVersion + 1
  )
    return false;
  const entries = receipt.entries as MappingEntry[];
  if (!entriesAreCoherent(entries) || !editsMatchReceipt(input, entries))
    return false;
  if (!sameCanonical(completeness(entries), receipt.completeness)) return false;
  if (!receipt.discovery) return true;
  return sameCanonical(
    receipt.discovery.facets,
    entries.map((entry) => ({
      domain: entry.domain,
      value: entry.value,
      count: entry.affected,
    })),
  );
}

function parseStoredEntries(mappingJson: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(mappingJson);
  } catch {
    unavailable();
  }
  const document = storedMappingSchema.safeParse(parsed);
  if (!document.success) unavailable();
  const entries = document.data.entries as MappingEntry[];
  if (!entriesAreCoherent(entries)) unavailable();
  return entries;
}

function versionedMappingFields(entries: readonly ReplayEntry[]) {
  return entries.map(({ domain, value, target, status }) => ({
    domain,
    value,
    target,
    status,
  }));
}

function personTargetIds(input: Input, receipt: Receipt) {
  const ids = new Set<string>();
  for (const edit of input.entries)
    if (edit.domain === "person" && edit.target?.kind === "target")
      ids.add(edit.target.id);
  for (const entry of receipt.entries)
    if (
      entry.domain === "person" &&
      entry.status === "confirmed" &&
      entry.target?.kind === "target"
    )
      ids.add(entry.target.id);
  return [...ids];
}

/** Recheck a parked mapping receipt against current run/project authority and live person targets. */
export async function revalidateImportMappingReplay(
  c: Context,
  receipt: unknown,
) {
  const input = mappingBodySchema.safeParse(await c.req.json());
  const runId = z.string().min(1).safeParse(c.req.param("id"));
  if (!input.success || !runId.success) unavailable();

  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await lockImportRunWorkspaceShare(tx, runId.data);
    await requireImportInstanceAdmin(
      tx,
      actor,
      "POST /api/imports/{id}/mapping",
    );
    const run = await loadEngineMappingReplayRun(tx, runId.data);
    if (!run?.projectId || !run.sourceConnectionId)
      throw new HTTPException(404, { message: "Import run not found" });

    const body = mappingReplayReceiptSchema.safeParse(receipt);
    if (!body.success) unavailable();
    if (body.data.runId !== runId.data) unavailable();
    if (!receiptIsInternallyConsistent(input.data, body.data)) unavailable();

    await requireImportProjectCapability(
      tx,
      actor,
      run.workspaceId,
      run.projectId,
      "work_item:create",
    );
    const profile = await loadEngineMappingReplayProfile(tx, {
      workspaceId: run.workspaceId,
      pluginId: run.pluginId,
      sourceRef: run.sourceRef,
    });
    if (!profile) unavailable();
    if (
      profile.mappingVersion !== 1 ||
      profile.version < body.data.mappingVersion
    )
      unavailable();
    const persistedEntries = parseStoredEntries(profile.mappingJson);
    if (
      profile.version === body.data.mappingVersion &&
      !sameCanonical(
        versionedMappingFields(persistedEntries),
        versionedMappingFields(body.data.entries),
      )
    )
      unavailable();

    const personIds = personTargetIds(input.data, body.data);
    if (personIds.length) {
      const valid = await staffPeopleInWorkspaceOrganisation(
        tx,
        run.workspaceId,
        personIds,
      );
      if (personIds.some((id) => !valid.has(id)))
        throw new HTTPException(422, {
          message: "mapping_person_not_in_organisation",
        });
    }
  });
}
