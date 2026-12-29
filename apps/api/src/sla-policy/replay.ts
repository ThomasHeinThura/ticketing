import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { resolveCatalogueKey } from "../label/catalogue-key";
import {
  parseReplayBody,
  parseReplayReceipt,
  replaceReplayedResponse,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  timestampEqual,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { identityOf } from "../time-tracking/http";
import { replayScopeMatches } from "./apply-open.repository";
import { getPolicy } from "./repository";
import { applyOpenResponseSchema, slaPolicySchema } from "./response";
import {
  applyOpenBody,
  createPolicyBody,
  updatePolicyBody,
  validatePolicyGoals,
} from "./schema";

const goalSchema = z.strictObject({
  metric: z.enum(["first_response", "resolution"]),
  workItemTypeId: z.string(),
  priority: z.enum(["low", "medium", "high", "urgent"]),
  targetMinutes: z.number().int().min(1).max(2_147_483_647),
});
const versionSchema = z.strictObject({
  id: z.string(),
  number: z.number().int().positive(),
  calendarId: z.string(),
  atRiskThresholdPct: z.number().int().min(1).max(99),
  effectiveFrom: replayTimestamp.nullable(),
  goals: z.array(goalSchema),
});

export const replayedSlaPolicySchema = z.strictObject({
  ...slaPolicySchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
  activeVersion: versionSchema.nullable(),
  draftVersion: versionSchema.nullable(),
});
export type ReplayedSlaPolicy = z.infer<typeof replayedSlaPolicySchema>;

export function unavailableSlaPolicyReplay(): never {
  replayResultUnavailable("sla_policy_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedSlaPolicy {
  return parseReplayReceipt(
    replayedSlaPolicySchema,
    value,
    unavailableSlaPolicyReplay,
  );
}

type Goals = readonly z.infer<typeof goalSchema>[];

function goalKey(goal: z.infer<typeof goalSchema>): string {
  return [
    goal.metric,
    goal.workItemTypeId,
    goal.priority,
    String(goal.targetMinutes),
  ].join("\u0000");
}

function sameGoals(left: Goals, right: Goals): boolean {
  if (left.length !== right.length) return false;
  const keys = new Set(right.map(goalKey));
  return left.every((goal) => keys.delete(goalKey(goal))) && keys.size === 0;
}

/** Goals the original write accepted re-validate cleanly; a 422 here means the receipt drifted. */
function replayValidatedGoals(
  goals: Parameters<typeof validatePolicyGoals>[0],
): ReturnType<typeof validatePolicyGoals> {
  try {
    return validatePolicyGoals(goals);
  } catch (error) {
    if (error instanceof HTTPException) unavailableSlaPolicyReplay();
    throw error;
  }
}

function versionMatchesRow(
  row: NonNullable<
    NonNullable<Awaited<ReturnType<typeof getPolicy>>>["draftVersion"]
  >,
  body: NonNullable<ReplayedSlaPolicy["draftVersion"]>,
): boolean {
  return (
    row.id === body.id &&
    row.number === body.number &&
    row.calendarId === body.calendarId &&
    row.atRiskThresholdPct === body.atRiskThresholdPct &&
    ((row.effectiveFrom === null && body.effectiveFrom === null) ||
      (row.effectiveFrom !== null &&
        body.effectiveFrom !== null &&
        timestampEqual(body.effectiveFrom, row.effectiveFrom))) &&
    sameGoals(row.goals, body.goals)
  );
}

function policyRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof getPolicy>>>,
  body: ReplayedSlaPolicy,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.key === body.key &&
    row.name === body.name &&
    row.description === body.description &&
    row.version === body.version &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt) &&
    (row.activeVersion === null) === (body.activeVersion === null) &&
    (row.activeVersion === null ||
      body.activeVersion === null ||
      versionMatchesRow(row.activeVersion, body.activeVersion)) &&
    (row.draftVersion === null) === (body.draftVersion === null) &&
    (row.draftVersion === null ||
      body.draftVersion === null ||
      versionMatchesRow(row.draftVersion, body.draftVersion))
  );
}

async function requireLivePolicy(body: ReplayedSlaPolicy, workspaceId: string) {
  if (body.workspaceId !== workspaceId) unavailableSlaPolicyReplay();
  const live = await getPolicy(body.id, workspaceId);
  if (!live) throw new HTTPException(404, { message: "SLA policy not found" });
  if (!policyRowMatches(live, body)) unavailableSlaPolicyReplay();
}

function assertedVersion(c: Context): number | undefined {
  const header = c.req.header("if-match");
  return header === undefined ? undefined : Number(header.slice(1, -1));
}

function versionIncrementMatches(c: Context, body: ReplayedSlaPolicy): boolean {
  const asserted = assertedVersion(c);
  return asserted === undefined || body.version === asserted + 1;
}

export function createdPolicyReceiptMatches(
  input: z.infer<typeof createPolicyBody>,
  body: ReplayedSlaPolicy,
  workspaceId: string,
): boolean {
  return (
    body.workspaceId === workspaceId &&
    body.name === utf8StoredForm(input.name) &&
    body.key === resolveCatalogueKey(input.name, input.key) &&
    body.description ===
      (input.description == null ? null : utf8StoredForm(input.description)) &&
    body.version === 1 &&
    body.activeVersion === null &&
    body.draftVersion !== null &&
    body.draftVersion.number === 1 &&
    body.draftVersion.calendarId === input.calendarId &&
    body.draftVersion.atRiskThresholdPct === input.atRiskThresholdPct &&
    body.draftVersion.effectiveFrom === null &&
    sameGoals(body.draftVersion.goals, replayValidatedGoals(input.goals))
  );
}

export function updatedPolicyReceiptMatches(
  input: z.infer<typeof updatePolicyBody>,
  body: ReplayedSlaPolicy,
  id: string,
  workspaceId: string,
): boolean {
  if (body.id !== id || body.workspaceId !== workspaceId) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (
    input.description !== undefined &&
    body.description !==
      (input.description === null ? null : utf8StoredForm(input.description))
  )
    return false;
  const draft = body.draftVersion;
  if (!draft) return false;
  if (input.calendarId !== undefined && draft.calendarId !== input.calendarId)
    return false;
  if (
    input.atRiskThresholdPct !== undefined &&
    draft.atRiskThresholdPct !== input.atRiskThresholdPct
  )
    return false;
  if (
    input.goals !== undefined &&
    !sameGoals(draft.goals, replayValidatedGoals(input.goals))
  )
    return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createPolicyBody,
    unavailableSlaPolicyReplay,
  );
  const workspaceId = new URL(c.req.url).searchParams.get("workspaceId") ?? "";
  const body = receipt(value);
  if (!createdPolicyReceiptMatches(input, body, workspaceId))
    unavailableSlaPolicyReplay();
  await requireLivePolicy(body, workspaceId);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updatePolicyBody,
    unavailableSlaPolicyReplay,
  );
  const body = receipt(value);
  const workspaceId = c.get("workspaceId") as string;
  if (
    !updatedPolicyReceiptMatches(
      input,
      body,
      c.req.param("id") ?? "",
      workspaceId,
    ) ||
    !versionIncrementMatches(c, body)
  )
    unavailableSlaPolicyReplay();
  await requireLivePolicy(body, workspaceId);
}

async function validatePublish(c: Context, value: unknown) {
  const body = receipt(value);
  const workspaceId = c.get("workspaceId") as string;
  if (
    body.id !== (c.req.param("id") ?? "") ||
    body.workspaceId !== workspaceId ||
    body.activeVersion === null ||
    body.activeVersion.effectiveFrom === null ||
    !versionIncrementMatches(c, body)
  )
    unavailableSlaPolicyReplay();
  await requireLivePolicy(body, workspaceId);
}

export const revalidateCreateSlaPolicyReplay = revalidateIdempotent200(
  unavailableSlaPolicyReplay,
  validateCreate,
);
export const revalidateUpdateSlaPolicyReplay = revalidateIdempotent200(
  unavailableSlaPolicyReplay,
  validateUpdate,
);
export const revalidatePublishSlaPolicyReplay = revalidateIdempotent200(
  unavailableSlaPolicyReplay,
  validatePublish,
);

export const revalidateApplyOpenReplay = revalidateIdempotent200(
  unavailableSlaPolicyReplay,
  async (c, receipt) => {
    const body = await parseReplayBody(
      c,
      applyOpenBody,
      unavailableSlaPolicyReplay,
    );
    const parsed = parseReplayReceipt(
      applyOpenResponseSchema
        .extend({ _scopeHash: z.string().regex(/^[0-9a-f]{64}$/) })
        .strict(),
      receipt,
      unavailableSlaPolicyReplay,
    );
    if (
      body.workspaceId !== c.get("workspaceId") ||
      parsed.dryRun !== body.dryRun ||
      !(await replayScopeMatches(
        body.workspaceId,
        body.projectId,
        parsed._scopeHash,
        await identityOf(c),
      ))
    )
      unavailableSlaPolicyReplay();
    const { _scopeHash, ...response } = parsed;
    replaceReplayedResponse(c, response);
  },
);
