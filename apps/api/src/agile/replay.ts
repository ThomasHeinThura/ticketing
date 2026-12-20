import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { authoriseProject, type ProjectScope } from "./access";
import { getCycleById } from "./cycle.repository";
import {
  getEstimateAndSettings,
  getProjectAgileSettings,
  getWorkItemEstimateFor,
} from "./estimate.repository";
import { requireAgileFeature } from "./feature";
import { itemsByKeys } from "./item-facts.repository";
import { DEFAULT_SCALES } from "./logic";
import { getModuleById, leadCandidatesFor } from "./module.repository";
import {
  agileSettingsSchema,
  completeCycleResponseSchema,
  cycleItemsResultSchema,
  cycleSchema,
  moduleSchema,
  updateEstimatesResponseSchema,
  wipLimitSchema,
  workItemEstimateSchema,
} from "./response";
import {
  completeCycleBody,
  setCycleBody,
  setEstimateBody,
  setModuleBody,
  setWipLimitBody,
  updateAgileSettingsBody,
  updateCycleBody,
  updateEstimatesBody,
  updateModuleBody,
  workItemKeysBody,
} from "./schema";
import { listWipLimits } from "./wip.repository";

const replayTimestamp = z.string().datetime({ offset: true });

export const replayedCycleSchema = z.strictObject({
  ...cycleSchema.shape,
  completedAt: replayTimestamp.nullable(),
});
export type ReplayedCycle = z.infer<typeof replayedCycleSchema>;

export const replayedCompleteCycleSchema = z.strictObject({
  ...completeCycleResponseSchema.shape,
  cycle: replayedCycleSchema,
});
export type ReplayedCompleteCycle = z.infer<typeof replayedCompleteCycleSchema>;

export const replayedCycleItemsResultSchema = z.strictObject(
  cycleItemsResultSchema.shape,
);
export type ReplayedCycleItemsResult = z.infer<
  typeof replayedCycleItemsResultSchema
>;

export const replayedModuleItemsResultSchema = z.strictObject({
  added: z.array(z.string()),
  alreadyInModule: z.array(z.string()),
  movedFromOtherModule: z.array(z.string()),
  refused: z.array(z.strictObject({ key: z.string(), reason: z.string() })),
});
export type ReplayedModuleItemsResult = z.infer<
  typeof replayedModuleItemsResultSchema
>;

export const replayedModuleSchema = z.strictObject(moduleSchema.shape);
export type ReplayedModule = z.infer<typeof replayedModuleSchema>;

export const replayedUpdateEstimatesSchema = z.strictObject(
  updateEstimatesResponseSchema.shape,
);
export type ReplayedUpdateEstimates = z.infer<
  typeof replayedUpdateEstimatesSchema
>;

export const replayedAgileSettingsSchema = z.strictObject(
  agileSettingsSchema.shape,
);
export type ReplayedAgileSettings = z.infer<typeof replayedAgileSettingsSchema>;

export const replayedWipLimitSchema = z.strictObject(wipLimitSchema.shape);
export type ReplayedWipLimit = z.infer<typeof replayedWipLimitSchema>;

export const replayedWorkItemEstimateSchema = z.strictObject(
  workItemEstimateSchema.shape,
);
export type ReplayedWorkItemEstimate = z.infer<
  typeof replayedWorkItemEstimateSchema
>;

export const replayedAppliedSchema = z.strictObject({
  added: z.array(z.string()),
});
export type ReplayedApplied = z.infer<typeof replayedAppliedSchema>;

export function unavailableAgileReplay(): never {
  replayResultUnavailable("agile_replay_result_unavailable");
}

function receipt<Output>(schema: z.ZodType<Output>, value: unknown): Output {
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailableAgileReplay();
  return parsed.data;
}

function scopeOf(c: Context): ProjectScope {
  return {
    workspaceId: c.get("workspaceId") as string,
    projectId: c.get("projectId") as string,
  };
}

async function authoriseReplay(
  c: Context,
  capability: "project:manage_settings" | "work_item:update",
  feature: "feature.cycles" | "feature.modules" | "feature.estimates" | null,
) {
  const scope = scopeOf(c);
  await authoriseProject(c, scope, capability);
  if (feature)
    await requireAgileFeature(feature, scope.workspaceId, scope.projectId);
  return scope;
}

function stored(value: string): string {
  return utf8StoredForm(value);
}

function sameTimestamp(serialized: string, value: Date): boolean {
  const at = new Date(serialized).getTime();
  return Number.isFinite(at) && at === value.getTime();
}

function keySet(keys: readonly string[]): Set<string> {
  return new Set(keys.map(stored));
}

export function bulkResultReceiptMatches(
  inputKeys: readonly string[],
  result: {
    added: string[];
    alreadyInCycle?: string[];
    movedFromOtherCycle?: string[];
    alreadyInModule?: string[];
    movedFromOtherModule?: string[];
    refused: Array<{ key: string }>;
  },
): boolean {
  const expected = keySet(inputKeys);
  // Every input key lands in exactly one of added / alreadyIn* / refused; a moved item
  // is in added AND movedFromOther* at once, so the moved lists are validated separately.
  const partitioned = [
    ...result.added,
    ...(result.alreadyInCycle ?? []),
    ...(result.alreadyInModule ?? []),
    ...result.refused.map((entry) => entry.key),
  ];
  if (partitioned.length !== expected.size) return false;
  const seen = new Set<string>();
  for (const key of partitioned) {
    if (!expected.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  if (seen.size !== expected.size) return false;
  const added = new Set(result.added);
  const movedSeen = new Set<string>();
  for (const key of [
    ...(result.movedFromOtherCycle ?? []),
    ...(result.movedFromOtherModule ?? []),
  ]) {
    if (!added.has(key) || movedSeen.has(key)) return false;
    movedSeen.add(key);
  }
  return true;
}

async function liveItemsInTarget(
  projectId: string,
  keys: readonly string[],
  field: "cycleId" | "moduleId",
  targetId: string,
): Promise<boolean> {
  if (keys.length === 0) return true;
  const facts = await itemsByKeys(db, projectId, [...keys]);
  const byKey = new Map(facts.map((fact) => [fact.key, fact]));
  return keys.every((key) => byKey.get(key)?.[field] === targetId);
}

async function liveItemTarget(
  projectId: string,
  key: string,
  field: "cycleId" | "moduleId",
): Promise<string | null | undefined> {
  const [fact] = await itemsByKeys(db, projectId, [key]);
  return fact ? fact[field] : undefined;
}

export function updatedCycleReceiptMatches(
  input: z.infer<typeof updateCycleBody>,
  receipt: ReplayedCycle,
  id: string,
  scope: ProjectScope,
): boolean {
  if (
    receipt.id !== id ||
    receipt.workspaceId !== scope.workspaceId ||
    receipt.projectId !== scope.projectId ||
    receipt.version !== input.version + 1
  )
    return false;
  if (input.name !== undefined && receipt.name !== stored(input.name))
    return false;
  if (input.startDate !== undefined && receipt.startDate !== input.startDate)
    return false;
  if (input.endDate !== undefined && receipt.endDate !== input.endDate)
    return false;
  return true;
}

async function validateUpdateCycle(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "project:manage_settings",
    "feature.cycles",
  );
  const input = await parseReplayBody(
    c,
    updateCycleBody,
    unavailableAgileReplay,
  );
  const id = c.req.param("id") ?? "";
  const body = receipt(replayedCycleSchema, value);
  const row = await getCycleById(id);
  if (!row) throw new HTTPException(404, { message: "Cycle not found" });
  if (!updatedCycleReceiptMatches(input, body, id, scope))
    unavailableAgileReplay();
  if (
    row.version !== body.version ||
    row.name !== body.name ||
    row.startDate !== body.startDate ||
    row.endDate !== body.endDate
  )
    unavailableAgileReplay();
}

export function completedCycleReceiptMatches(
  input: z.infer<typeof completeCycleBody>,
  body: ReplayedCompleteCycle,
  id: string,
  scope: ProjectScope,
): boolean {
  if (
    body.cycle.id !== id ||
    body.cycle.workspaceId !== scope.workspaceId ||
    body.cycle.projectId !== scope.projectId ||
    body.dryRun !== (input.dryRun === true)
  )
    return false;
  if (
    input.incompletePolicy !== undefined &&
    body.policy !== input.incompletePolicy
  )
    return false;
  if (!body.dryRun && body.cycle.completedAt === null) return false;
  return true;
}

async function validateCompleteCycle(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "project:manage_settings",
    "feature.cycles",
  );
  const input = await parseReplayBody(
    c,
    completeCycleBody,
    unavailableAgileReplay,
  );
  const id = c.req.param("id") ?? "";
  const body = receipt(replayedCompleteCycleSchema, value);
  const row = await getCycleById(id);
  if (!row) throw new HTTPException(404, { message: "Cycle not found" });
  if (!completedCycleReceiptMatches(input, body, id, scope))
    unavailableAgileReplay();
  if (
    row.version !== body.cycle.version ||
    row.name !== body.cycle.name ||
    row.startDate !== body.cycle.startDate ||
    row.endDate !== body.cycle.endDate
  )
    unavailableAgileReplay();
  if (row.completedAt === null || body.cycle.completedAt === null) {
    if (row.completedAt !== null || body.cycle.completedAt !== null)
      unavailableAgileReplay();
  } else if (!sameTimestamp(body.cycle.completedAt, row.completedAt))
    unavailableAgileReplay();
  if (!input.dryRun && row.completedAt === null) unavailableAgileReplay();
}

async function validateBulkCycleItems(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.cycles");
  const input = await parseReplayBody(
    c,
    workItemKeysBody,
    unavailableAgileReplay,
  );
  const id = c.req.param("id") ?? "";
  const body = receipt(replayedCycleItemsResultSchema, value);
  if (!(await getCycleById(id)))
    throw new HTTPException(404, { message: "Cycle not found" });
  if (!bulkResultReceiptMatches(input.workItemKeys, body))
    unavailableAgileReplay();
  const targetKeys = [
    ...body.added,
    ...body.alreadyInCycle,
    ...body.movedFromOtherCycle,
  ];
  if (!(await liveItemsInTarget(scope.projectId, targetKeys, "cycleId", id)))
    unavailableAgileReplay();
}

function emptyCycleItemsResult(body: ReplayedCycleItemsResult): boolean {
  return (
    body.added.length === 0 &&
    body.alreadyInCycle.length === 0 &&
    body.movedFromOtherCycle.length === 0 &&
    body.refused.length === 0
  );
}

function emptyModuleItemsResult(body: ReplayedModuleItemsResult): boolean {
  return (
    body.added.length === 0 &&
    body.alreadyInModule.length === 0 &&
    body.movedFromOtherModule.length === 0 &&
    body.refused.length === 0
  );
}

async function validateRemoveCycleItem(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.cycles");
  const id = c.req.param("id") ?? "";
  const key = stored(c.req.param("workItemKey") ?? "");
  const body = receipt(replayedCycleItemsResultSchema, value);
  if (!(await getCycleById(id)))
    throw new HTTPException(404, { message: "Cycle not found" });
  if (!emptyCycleItemsResult(body)) unavailableAgileReplay();
  const target = await liveItemTarget(scope.projectId, key, "cycleId");
  if (target === undefined || target === id) unavailableAgileReplay();
}

export function updatedModuleReceiptMatches(
  input: z.infer<typeof updateModuleBody>,
  body: ReplayedModule,
  id: string,
  scope: ProjectScope,
): boolean {
  if (
    body.id !== id ||
    body.workspaceId !== scope.workspaceId ||
    body.projectId !== scope.projectId ||
    body.version !== input.version + 1
  )
    return false;
  if (input.name !== undefined && body.name !== stored(input.name))
    return false;
  if (
    input.description !== undefined &&
    body.description !==
      (input.description === null ? null : stored(input.description))
  )
    return false;
  if (input.state !== undefined && body.state !== input.state) return false;
  if (input.targetDate !== undefined && body.targetDate !== input.targetDate)
    return false;
  if (input.leadId !== undefined) {
    if (input.leadId === null) {
      if (body.lead !== null) return false;
    } else if (body.lead?.id !== input.leadId) return false;
  }
  return true;
}

async function validateUpdateModule(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "project:manage_settings",
    "feature.modules",
  );
  const input = await parseReplayBody(
    c,
    updateModuleBody,
    unavailableAgileReplay,
  );
  const id = c.req.param("id") ?? "";
  const body = receipt(replayedModuleSchema, value);
  const row = await getModuleById(id);
  if (!row) throw new HTTPException(404, { message: "Module not found" });
  if (input.leadId) {
    const candidates = await leadCandidatesFor(scope.workspaceId);
    if (!candidates.some((candidate) => candidate.id === input.leadId))
      throw new HTTPException(422, { message: "module_lead_invalid" });
  }
  if (!updatedModuleReceiptMatches(input, body, id, scope))
    unavailableAgileReplay();
  if (
    row.version !== body.version ||
    row.name !== body.name ||
    row.description !== body.description ||
    row.state !== body.state ||
    row.targetDate !== body.targetDate ||
    (row.leadId ?? null) !== (body.lead?.id ?? null)
  )
    unavailableAgileReplay();
}

async function validateBulkModuleItems(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.modules");
  const input = await parseReplayBody(
    c,
    workItemKeysBody,
    unavailableAgileReplay,
  );
  const id = c.req.param("id") ?? "";
  const body = receipt(replayedModuleItemsResultSchema, value);
  if (!(await getModuleById(id)))
    throw new HTTPException(404, { message: "Module not found" });
  if (!bulkResultReceiptMatches(input.workItemKeys, body))
    unavailableAgileReplay();
  const targetKeys = [
    ...body.added,
    ...body.alreadyInModule,
    ...body.movedFromOtherModule,
  ];
  if (!(await liveItemsInTarget(scope.projectId, targetKeys, "moduleId", id)))
    unavailableAgileReplay();
}

async function validateRemoveModuleItem(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.modules");
  const id = c.req.param("id") ?? "";
  const key = stored(c.req.param("workItemKey") ?? "");
  const body = receipt(replayedModuleItemsResultSchema, value);
  if (!(await getModuleById(id)))
    throw new HTTPException(404, { message: "Module not found" });
  if (!emptyModuleItemsResult(body)) unavailableAgileReplay();
  const target = await liveItemTarget(scope.projectId, key, "moduleId");
  if (target === undefined || target === id) unavailableAgileReplay();
}

function estimatePointsMatch(
  live: Awaited<ReturnType<typeof getEstimateAndSettings>>["estimate"],
  body: ReplayedUpdateEstimates["estimate"],
): boolean {
  if ((live?.id ?? null) !== body.estimateId) return false;
  if ((live?.system ?? null) !== body.system) return false;
  const livePoints = live?.points ?? [];
  if (livePoints.length !== body.points.length) return false;
  return livePoints.every((point, index) => {
    const other = body.points[index];
    return (
      other !== undefined &&
      point.id === other.id &&
      point.key === other.key &&
      point.value === other.value &&
      point.weight === other.weight &&
      point.position === other.position
    );
  });
}

export function updatedEstimatesReceiptMatches(
  input: z.infer<typeof updateEstimatesBody>,
  body: ReplayedUpdateEstimates,
): boolean {
  if (input.dryRun === true && body.applied !== false) return false;
  if (body.estimate.canManage !== true) return false;
  if (input.system !== undefined && body.preview.toSystem !== input.system)
    return false;
  if (input.dryRun !== true && body.estimate.system !== body.preview.toSystem)
    return false;
  if (input.dryRun !== true && input.points !== undefined) {
    const values = input.points.map((point) => stored(point.value));
    if (
      !sameJson(
        body.estimate.points.map((point) => point.value),
        values,
      )
    )
      return false;
  }
  if (
    input.dryRun !== true &&
    input.points === undefined &&
    input.system !== undefined &&
    body.applied &&
    body.preview.fromSystem !== input.system
  ) {
    const defaults = DEFAULT_SCALES[input.system].map((point) => point.value);
    if (
      !sameJson(
        body.estimate.points.map((point) => point.value),
        defaults,
      )
    )
      return false;
  }
  return true;
}

async function validateUpdateEstimates(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "project:manage_settings",
    "feature.estimates",
  );
  const input = await parseReplayBody(
    c,
    updateEstimatesBody,
    unavailableAgileReplay,
  );
  const body = receipt(replayedUpdateEstimatesSchema, value);
  if (!updatedEstimatesReceiptMatches(input, body)) unavailableAgileReplay();
  const live = await getEstimateAndSettings(scope.projectId);
  if (!estimatePointsMatch(live.estimate, body.estimate))
    unavailableAgileReplay();
  if (live.settings.incompletePolicy !== body.estimate.incompletePolicy)
    unavailableAgileReplay();
}

async function validateUpdateSettings(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "project:manage_settings",
    "feature.cycles",
  );
  const input = await parseReplayBody(
    c,
    updateAgileSettingsBody,
    unavailableAgileReplay,
  );
  const body = receipt(replayedAgileSettingsSchema, value);
  if (body.incompletePolicy !== input.incompletePolicy)
    unavailableAgileReplay();
  const live = await getProjectAgileSettings(scope.projectId);
  if (
    live.incompletePolicy !== body.incompletePolicy ||
    live.version !== body.version
  )
    unavailableAgileReplay();
}

async function validateSetWipLimit(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "project:manage_settings", null);
  const input = await parseReplayBody(
    c,
    setWipLimitBody,
    unavailableAgileReplay,
  );
  const stateId = c.req.param("stateId") ?? "";
  const body = receipt(replayedWipLimitSchema, value);
  if (body.stateId !== stateId || body.limit !== input.limit)
    unavailableAgileReplay();
  const rows = await listWipLimits(scope.projectId);
  const live = rows.find((row) => row.stateId === stateId)?.limit ?? null;
  if (live !== body.limit) unavailableAgileReplay();
}

async function validateSetItemEstimate(c: Context, value: unknown) {
  const scope = await authoriseReplay(
    c,
    "work_item:update",
    "feature.estimates",
  );
  const input = await parseReplayBody(
    c,
    setEstimateBody,
    unavailableAgileReplay,
  );
  const body = receipt(replayedWorkItemEstimateSchema, value);
  if (body.estimatePointId !== input.estimatePointId) unavailableAgileReplay();
  const workItemId = c.get("workItemId" as never) as string;
  const live = await getWorkItemEstimateFor({
    workItemId,
    projectId: scope.projectId,
  });
  if (
    live.estimatePointId !== body.estimatePointId ||
    !sameJson(live.point, body.point) ||
    !sameJson(live.rollup, body.rollup)
  )
    unavailableAgileReplay();
}

function exactAppliedReceipt(body: ReplayedApplied): boolean {
  return body.added.length === 0;
}

async function validateSetItemCycle(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.cycles");
  const input = await parseReplayBody(c, setCycleBody, unavailableAgileReplay);
  const body = receipt(replayedAppliedSchema, value);
  if (!exactAppliedReceipt(body)) unavailableAgileReplay();
  const key = stored(c.req.param("key") ?? "");
  const target = await liveItemTarget(scope.projectId, key, "cycleId");
  if (target === undefined || target !== input.cycleId)
    unavailableAgileReplay();
}

async function validateSetItemModule(c: Context, value: unknown) {
  const scope = await authoriseReplay(c, "work_item:update", "feature.modules");
  const input = await parseReplayBody(c, setModuleBody, unavailableAgileReplay);
  const body = receipt(replayedAppliedSchema, value);
  if (!exactAppliedReceipt(body)) unavailableAgileReplay();
  const key = stored(c.req.param("key") ?? "");
  const target = await liveItemTarget(scope.projectId, key, "moduleId");
  if (target === undefined || target !== input.moduleId)
    unavailableAgileReplay();
}

export const revalidateUpdateCycleReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateUpdateCycle,
);
export const revalidateCompleteCycleReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateCompleteCycle,
);
export const revalidateAddCycleItemsReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateBulkCycleItems,
);
export const revalidateRemoveCycleItemReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateRemoveCycleItem,
);
export const revalidateUpdateModuleReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateUpdateModule,
);
export const revalidateAddModuleItemsReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateBulkModuleItems,
);
export const revalidateRemoveModuleItemReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateRemoveModuleItem,
);
export const revalidateUpdateEstimatesReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateUpdateEstimates,
);
export const revalidateUpdateAgileSettingsReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateUpdateSettings,
);
export const revalidateSetWipLimitReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateSetWipLimit,
);
export const revalidateSetItemEstimateReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateSetItemEstimate,
);
export const revalidateSetItemCycleReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateSetItemCycle,
);
export const revalidateSetItemModuleReplay = revalidateIdempotent200(
  unavailableAgileReplay,
  validateSetItemModule,
);
