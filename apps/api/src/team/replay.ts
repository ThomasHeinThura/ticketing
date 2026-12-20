import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  timestampEqual,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { memberRefusal } from "./logic";
import { findTeamMemberCandidate, getTeam, listMembers } from "./repository";
import { teamSchema } from "./response";
import {
  addTeamMemberBody,
  createTeamBody,
  updateTeamBody,
  updateTeamMemberBody,
} from "./schema";

export const replayedTeamSchema = z.strictObject({
  ...teamSchema.shape,
  createdAt: replayTimestamp,
});
export const replayedTeamOkSchema = z.strictObject({ ok: z.literal(true) });
export type ReplayedTeam = z.infer<typeof replayedTeamSchema>;

export function unavailableTeamReplay(): never {
  replayResultUnavailable("team_replay_result_unavailable");
}

function teamReceipt(value: unknown): ReplayedTeam {
  return parseReplayReceipt(replayedTeamSchema, value, unavailableTeamReplay);
}

function okReceipt(value: unknown) {
  parseReplayReceipt(replayedTeamOkSchema, value, unavailableTeamReplay);
}

function capacity(value: number | null | undefined): number | null {
  return value === undefined || value === null
    ? null
    : Number(value.toFixed(1));
}

function teamRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof getTeam>>>,
  body: ReplayedTeam,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.name === body.name &&
    row.isCab === body.isCab &&
    row.capacityDaysPerWeek === body.capacityDaysPerWeek &&
    row.memberCount === body.memberCount &&
    timestampEqual(body.createdAt, row.createdAt)
  );
}

async function requireLiveTeam(body: ReplayedTeam) {
  const live = await getTeam(body.id, body.workspaceId);
  if (!live) throw new HTTPException(404, { message: "Team not found" });
  if (!teamRowMatches(live, body)) unavailableTeamReplay();
}

export function createdTeamReceiptMatches(
  input: z.infer<typeof createTeamBody>,
  body: ReplayedTeam,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.name === utf8StoredForm(input.name) &&
    body.isCab === (input.isCab ?? false) &&
    body.capacityDaysPerWeek === capacity(input.capacityDaysPerWeek) &&
    body.memberCount === 0
  );
}

export function updatedTeamReceiptMatches(
  input: z.infer<typeof updateTeamBody>,
  body: ReplayedTeam,
  id: string,
  workspaceId: string,
): boolean {
  if (body.id !== id || body.workspaceId !== workspaceId) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (
    input.capacityDaysPerWeek !== undefined &&
    body.capacityDaysPerWeek !== capacity(input.capacityDaysPerWeek)
  )
    return false;
  if (input.isCab !== undefined && body.isCab !== input.isCab) return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(c, createTeamBody, unavailableTeamReplay);
  const body = teamReceipt(value);
  if (!createdTeamReceiptMatches(input, body)) unavailableTeamReplay();
  await requireLiveTeam(body);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(c, updateTeamBody, unavailableTeamReplay);
  const body = teamReceipt(value);
  if (
    !updatedTeamReceiptMatches(
      input,
      body,
      c.req.param("id") ?? "",
      c.get("workspaceId") as string,
    )
  )
    unavailableTeamReplay();
  await requireLiveTeam(body);
}

async function liveMember(
  teamId: string,
  personId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof listMembers>>>[number]> {
  const rows = await listMembers(db, teamId, true);
  const member = rows.find((row) => row.personId === personId);
  if (!member)
    throw new HTTPException(404, { message: "Team member not found" });
  return member;
}

async function validateAddMember(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    addTeamMemberBody,
    unavailableTeamReplay,
  );
  okReceipt(value);
  const member = await liveMember(c.req.param("id") ?? "", input.personId);
  const { person, isWorkspaceMember } = await findTeamMemberCandidate(
    db,
    c.get("workspaceId") as string,
    input.personId,
  );
  const refusal = memberRefusal(person, isWorkspaceMember);
  if (refusal || !person?.userId)
    throw new HTTPException(person ? 400 : 404, {
      message: refusal ?? "Person not found",
    });
  if (
    member.isLead !== (input.isLead ?? false) ||
    member.allocationPct !== (input.allocationPct ?? null) ||
    member.active !== true
  )
    unavailableTeamReplay();
}

async function validateUpdateMember(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateTeamMemberBody,
    unavailableTeamReplay,
  );
  okReceipt(value);
  const personId = c.req.param("personId") ?? "";
  const member = await liveMember(c.req.param("id") ?? "", personId);
  if (input.isLead !== undefined && member.isLead !== input.isLead)
    unavailableTeamReplay();
  if (
    input.allocationPct !== undefined &&
    member.allocationPct !== input.allocationPct
  )
    unavailableTeamReplay();
}

export const revalidateCreateTeamReplay = revalidateIdempotent200(
  unavailableTeamReplay,
  validateCreate,
);
export const revalidateUpdateTeamReplay = revalidateIdempotent200(
  unavailableTeamReplay,
  validateUpdate,
);
export const revalidateAddTeamMemberReplay = revalidateIdempotent200(
  unavailableTeamReplay,
  validateAddMember,
);
export const revalidateUpdateTeamMemberReplay = revalidateIdempotent200(
  unavailableTeamReplay,
  validateUpdateMember,
);
