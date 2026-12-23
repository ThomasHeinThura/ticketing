import { capabilityTier, isCapability } from "@taskdesk/permissions";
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
import { isRemoteMcpOAuthRequest } from "../utils/require-session-only";
import { buildStaffInvitationLink } from "../utils/send-workspace-invitation-email";
import {
  hasReplayWorkspaceMemberByEmail,
  isActiveStaffUserUnbanned,
  listReplayMembershipRows,
  loadLatestRoleReassignReplayAudit,
  loadLatestRoleUpdateReplayAudit,
  loadReplayInvitation,
  loadReplaySessionActiveWorkspace,
  loadReplayStaffInvitationsByEmail,
  loadReplayUserIdentity,
  loadReplayWorkspace,
} from "./replay.repository";
import {
  activatedWorkspaceSchema,
  invitedWorkspaceMemberSchema,
  remoteInvitedWorkspaceMemberSchema,
  workspaceMemberRoleSchema,
  workspaceMemberSchema,
  workspaceRoleSchema,
  workspaceSchema,
} from "./response";
import { assertMayAssignRole } from "./role-assignment-guard";
import { roleErrorToHttp } from "./role-http";
import {
  capabilitiesBeyond,
  capabilitiesFromLegacyBody,
  closureOfRequested,
  findProjectRole,
  getRole,
  resolveRoleCaller,
  roleKeyFromName,
} from "./role-service";
import { toRoleView } from "./role-view";
import {
  addWorkspaceMemberBody,
  createWorkspaceBody,
  createWorkspaceRoleBody,
  inviteWorkspaceMemberBody,
  reassignWorkspaceRoleBody,
  updateWorkspaceBody,
  updateWorkspaceMemberRoleBody,
  updateWorkspaceRoleBody,
} from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });

const replayedWorkspaceSchema = z.strictObject({
  ...workspaceSchema.shape,
  createdAt: replayTimestamp,
});
export type ReplayedWorkspace = z.infer<typeof replayedWorkspaceSchema>;

const replayedWorkspaceMemberSchema = z.strictObject({
  ...workspaceMemberSchema.shape,
  joinedAt: replayTimestamp,
});
export type ReplayedWorkspaceMember = z.infer<
  typeof replayedWorkspaceMemberSchema
>;

const replayedWorkspaceMemberRoleSchema = z.strictObject(
  workspaceMemberRoleSchema.shape,
);
export type ReplayedWorkspaceMemberRole = z.infer<
  typeof replayedWorkspaceMemberRoleSchema
>;

const replayedActivatedWorkspaceSchema = z.strictObject(
  activatedWorkspaceSchema.shape,
);
export type ReplayedActivatedWorkspace = z.infer<
  typeof replayedActivatedWorkspaceSchema
>;

const replayedInvitationSchema = z.strictObject({
  ...invitedWorkspaceMemberSchema.shape,
  expiresAt: replayTimestamp,
  createdAt: replayTimestamp,
});
export type ReplayedInvitation = z.infer<typeof replayedInvitationSchema>;

const replayedRemoteInvitationSchema = z.strictObject({
  ...remoteInvitedWorkspaceMemberSchema.shape,
  expiresAt: replayTimestamp,
  createdAt: replayTimestamp,
});
type ReplayedRemoteInvitation = z.infer<typeof replayedRemoteInvitationSchema>;

const replayedRoleSchema = z.strictObject({
  ...workspaceRoleSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedRole = z.infer<typeof replayedRoleSchema>;

const replayedRolePreviewSchema = z.strictObject({
  affected: z.strictObject({
    people: z.number().int().nonnegative(),
    workItems: z.number().int().nonnegative(),
    projects: z.number().int().nonnegative(),
  }),
});

const replayedReassignSchema = z.strictObject({
  fromRoleId: z.string(),
  toRoleId: z.string(),
  moved: z.number().int().nonnegative(),
});
export type ReplayedReassign = z.infer<typeof replayedReassignSchema>;

export function unavailableWorkspaceReplay(): never {
  replayResultUnavailable("workspace_replay_result_unavailable");
}

function parseReceipt<Output>(
  schema: z.ZodType<Output>,
  value: unknown,
): Output {
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailableWorkspaceReplay();
  return parsed.data;
}

function timestampEqual(serialized: string, value: Date): boolean {
  const at = new Date(serialized).getTime();
  return Number.isFinite(at) && at === value.getTime();
}

function stored(value: string): string {
  return utf8StoredForm(value);
}

function nullableStored(value: string | null | undefined): string | null {
  return value === undefined || value === null ? null : stored(value);
}

function workspaceReceiptFields(
  input: {
    name?: string;
    slug?: string;
    logo?: string | null;
    description?: string | null;
  },
  receipt: ReplayedWorkspace,
  workspaceId?: string,
): boolean {
  if (workspaceId !== undefined && receipt.id !== workspaceId) return false;
  // The handlers store `body.name.trim()` (createWorkspaceRoute / updateWorkspaceRoute).
  if (input.name !== undefined && receipt.name !== stored(input.name.trim()))
    return false;
  if (input.slug !== undefined && receipt.slug !== input.slug) return false;
  if (input.logo !== undefined && receipt.logo !== nullableStored(input.logo))
    return false;
  if (
    input.description !== undefined &&
    receipt.description !== nullableStored(input.description)
  )
    return false;
  return true;
}

export function createdWorkspaceReceiptMatches(
  input: z.infer<typeof createWorkspaceBody>,
  receipt: ReplayedWorkspace,
): boolean {
  return workspaceReceiptFields(input, receipt);
}

export function updatedWorkspaceReceiptMatches(
  input: z.infer<typeof updateWorkspaceBody>,
  receipt: ReplayedWorkspace,
  workspaceId: string,
): boolean {
  return workspaceReceiptFields(input, receipt, workspaceId);
}

export function addedWorkspaceMemberReceiptMatches(
  input: z.infer<typeof addWorkspaceMemberBody>,
  receipt: ReplayedWorkspaceMember,
): boolean {
  return (
    receipt.id === input.userId &&
    receipt.role === input.role &&
    receipt.workspaceMemberId !== ""
  );
}

export function updatedWorkspaceMemberRoleReceiptMatches(
  input: z.infer<typeof updateWorkspaceMemberRoleBody>,
  receipt: ReplayedWorkspaceMemberRole,
  targetUserId: string,
): boolean {
  return receipt.userId === targetUserId && receipt.role === input.role;
}

export function invitationReceiptMatches(
  input: z.infer<typeof inviteWorkspaceMemberBody>,
  receipt: Pick<ReplayedRemoteInvitation, "email" | "role" | "inviterId">,
  inviterId: string,
): boolean {
  const email = input.email.trim().toLowerCase();
  const role = input.role ?? receipt.role;
  return (
    receipt.email === email &&
    receipt.inviterId === inviterId &&
    role !== undefined &&
    receipt.role === role
  );
}

const replayedCopiedLinkSchema = z.strictObject({
  link: z.string().min(1),
  expiresAt: replayTimestamp,
});
export type ReplayedCopiedLink = z.infer<typeof replayedCopiedLinkSchema>;

export function copiedLinkReceiptMatches(
  receipt: ReplayedCopiedLink,
  expectedLink: string,
): boolean {
  return receipt.link === expectedLink;
}

export function createdWorkspaceRoleReceiptMatches(
  input: z.infer<typeof createWorkspaceRoleBody>,
  receipt: ReplayedRole,
  workspaceId: string,
  capabilities: readonly string[],
): boolean {
  return (
    receipt.workspaceId === workspaceId &&
    receipt.role === roleKeyFromName(input.role) &&
    receipt.name === stored(input.role.trim()) &&
    receipt.description === nullableStored(input.description?.trim() || null) &&
    (input.rank === undefined || receipt.rank === input.rank) &&
    receipt.scope === "workspace" &&
    receipt.isSystem === false &&
    receipt.isEditable === true &&
    receipt.holderCount === 0 &&
    sameStringArray(receipt.capabilities, capabilities)
  );
}

export function updatedWorkspaceRoleReceiptMatches(
  input: z.infer<typeof updateWorkspaceRoleBody>,
  receipt: ReplayedRole,
  workspaceId: string,
  roleId: string,
): boolean {
  if (receipt.id !== roleId || receipt.workspaceId !== workspaceId)
    return false;
  if (input.name !== undefined && receipt.name !== stored(input.name.trim()))
    return false;
  if (
    input.description !== undefined &&
    receipt.description !== nullableStored(input.description?.trim() || null)
  )
    return false;
  if (input.rank !== undefined && receipt.rank !== input.rank) return false;
  return true;
}

function liveWorkspaceMatches(
  row: NonNullable<Awaited<ReturnType<typeof loadReplayWorkspace>>>,
  receipt: ReplayedWorkspace,
): boolean {
  return (
    row.deletedAt === null &&
    row.id === receipt.id &&
    row.name === receipt.name &&
    row.slug === receipt.slug &&
    row.logo === receipt.logo &&
    row.description === receipt.description &&
    timestampEqual(receipt.createdAt, row.createdAt)
  );
}

async function requireWorkspaceReceiptLive(receipt: ReplayedWorkspace) {
  const row = await loadReplayWorkspace(receipt.id);
  if (!row) throw new HTTPException(404, { message: "Workspace not found" });
  if (!liveWorkspaceMatches(row, receipt)) unavailableWorkspaceReplay();
}

async function validateCreateWorkspace(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createWorkspaceBody,
    unavailableWorkspaceReplay,
  );
  const body = parseReceipt(replayedWorkspaceSchema, value);
  if (!workspaceReceiptFields(input, body)) unavailableWorkspaceReplay();
  if (!(await isActiveStaffUserUnbanned(input.ownerUserId)))
    throw new HTTPException(400, {
      message:
        "The workspace owner must be an existing, active, unsuspended staff user.",
    });
  const ownerRows = await listReplayMembershipRows(body.id, input.ownerUserId);
  if (!ownerRows.some((row) => row.role === "owner"))
    unavailableWorkspaceReplay();
  await requireWorkspaceReceiptLive(body);
}

async function validateUpdateWorkspace(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateWorkspaceBody,
    unavailableWorkspaceReplay,
  );
  const id = c.req.param("workspaceId") ?? "";
  const body = parseReceipt(replayedWorkspaceSchema, value);
  if (!workspaceReceiptFields(input, body, id)) unavailableWorkspaceReplay();
  await requireWorkspaceReceiptLive(body);
}

async function validateActivateWorkspace(c: Context, value: unknown) {
  const id = c.req.param("workspaceId") ?? "";
  const body = parseReceipt(replayedActivatedWorkspaceSchema, value);
  if (body.workspaceId !== id) unavailableWorkspaceReplay();
  const session = c.get("session") as { id?: string } | null;
  if (!session?.id) throw new HTTPException(401, { message: "Unauthorized" });
  const row = await loadReplaySessionActiveWorkspace(session.id);
  if (!row || row.activeOrganizationId !== id) unavailableWorkspaceReplay();
}

async function guardMayAssign(
  workspaceId: string,
  actorUserId: string,
  targetRoleKey: string,
  currentRoleKey?: string,
) {
  try {
    await assertMayAssignRole(db, {
      workspaceId,
      actorUserId,
      targetRoleKey,
      ...(currentRoleKey === undefined ? {} : { currentRoleKey }),
    });
  } catch (error) {
    roleErrorToHttp(error);
  }
}

async function validateAddWorkspaceMember(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    addWorkspaceMemberBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const body = parseReceipt(replayedWorkspaceMemberSchema, value);
  if (!addedWorkspaceMemberReceiptMatches(input, body))
    unavailableWorkspaceReplay();
  await guardMayAssign(workspaceId, c.get("userId") as string, input.role);
  const rows = await listReplayMembershipRows(workspaceId, input.userId);
  const live = rows.find((row) => row.id === body.workspaceMemberId);
  if (!live || live.role !== input.role) unavailableWorkspaceReplay();
  if (!timestampEqual(body.joinedAt, live.joinedAt))
    unavailableWorkspaceReplay();
  const user = await loadReplayUserIdentity(input.userId);
  if (
    !user ||
    user.name !== body.name ||
    user.email !== body.email ||
    user.image !== body.image
  )
    unavailableWorkspaceReplay();
}

async function validateUpdateWorkspaceMemberRole(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateWorkspaceMemberRoleBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const targetUserId = c.req.param("userId") ?? "";
  const body = parseReceipt(replayedWorkspaceMemberRoleSchema, value);
  if (!updatedWorkspaceMemberRoleReceiptMatches(input, body, targetUserId))
    unavailableWorkspaceReplay();
  const rows = await listReplayMembershipRows(workspaceId, targetUserId);
  if (rows.length === 0)
    throw new HTTPException(404, { message: "Member not found" });
  if (rows.some((row) => row.role !== input.role)) unavailableWorkspaceReplay();
  await guardMayAssign(
    workspaceId,
    c.get("userId") as string,
    input.role,
    input.role,
  );
}

function sessionUserId(c: Context): string {
  return c.get("userId") as string;
}

async function validateInviteWorkspaceMember(c: Context, value: unknown) {
  if (!isRemoteMcpOAuthRequest(c)) unavailableWorkspaceReplay();
  const input = await parseReplayBody(
    c,
    inviteWorkspaceMemberBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const body = parseReceipt(replayedRemoteInvitationSchema, value);
  if (
    body.status !== "pending" ||
    !invitationReceiptMatches(input, body, sessionUserId(c))
  )
    unavailableWorkspaceReplay();
  const role = input.role ?? body.role;
  if (!role) unavailableWorkspaceReplay();
  await guardMayAssign(workspaceId, sessionUserId(c), role);
  if (await hasReplayWorkspaceMemberByEmail(workspaceId, body.email))
    unavailableWorkspaceReplay();
  const rows = await loadReplayStaffInvitationsByEmail(workspaceId, body.email);
  if (
    !rows.some(
      (row) =>
        row.email === body.email &&
        row.role === body.role &&
        row.status === body.status &&
        row.inviterId === body.inviterId &&
        timestampEqual(body.expiresAt, row.expiresAt) &&
        timestampEqual(body.createdAt, row.createdAt) &&
        row.expiresAt.getTime() > Date.now(),
    )
  )
    unavailableWorkspaceReplay();
}

async function validateCopyWorkspaceInvitationLink(c: Context, value: unknown) {
  const workspaceId = c.req.param("workspaceId") ?? "";
  const invitationId = c.req.param("invitationId") ?? "";
  const body = parseReceipt(replayedCopiedLinkSchema, value);
  if (!copiedLinkReceiptMatches(body, buildStaffInvitationLink(invitationId)))
    unavailableWorkspaceReplay();
  const row = await loadReplayInvitation(workspaceId, invitationId, "staff");
  if (!row) throw new HTTPException(404, { message: "Invitation not found" });
  if (row.status !== "pending" || row.expiresAt.getTime() <= Date.now())
    throw new HTTPException(409, {
      message: "Only a pending, unexpired invitation link can be copied",
    });
  if (!timestampEqual(body.expiresAt, row.expiresAt))
    unavailableWorkspaceReplay();
}

function roleCallerActor(c: Context) {
  return { userId: c.get("userId") as string, actorType: "person" as const };
}

async function requireRoleCaller(workspaceId: string, c: Context) {
  const caller = await resolveRoleCaller(
    workspaceId,
    c.get("userId") as string,
    roleCallerActor(c),
  );
  if (!caller) throw new HTTPException(403, { message: "rank_guard" });
  return caller;
}

function requestedCapabilities(input: {
  capabilities?: readonly string[] | undefined;
  permission?: Record<string, string[]> | undefined;
}): string[] | null {
  try {
    if (input.capabilities !== undefined && input.permission !== undefined)
      return null;
    if (input.capabilities !== undefined)
      return closureOfRequested(input.capabilities);
    if (input.permission !== undefined)
      return closureOfRequested(capabilitiesFromLegacyBody(input.permission));
    return null;
  } catch {
    unavailableWorkspaceReplay();
  }
}

function sameStringArray(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

async function validateCreateWorkspaceRole(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createWorkspaceRoleBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const body = parseReceipt(replayedRoleSchema, value);
  const caller = await requireRoleCaller(workspaceId, c);

  let capabilities = requestedCapabilities(input);
  if (capabilities !== null && input.cloneFromRoleId !== undefined)
    unavailableWorkspaceReplay();
  if (input.cloneFromRoleId !== undefined) {
    let source: Awaited<ReturnType<typeof getRole>>;
    try {
      source = await getRole(workspaceId, input.cloneFromRoleId);
    } catch {
      unavailableWorkspaceReplay();
    }
    try {
      capabilities = closureOfRequested(
        source.capabilities.filter(
          (name) =>
            isCapability(name) &&
            capabilityTier(name) === "workspace" &&
            name !== "project:self_assign_lead",
        ),
      );
    } catch {
      unavailableWorkspaceReplay();
    }
  }
  const finalCapabilities = capabilities ?? [];
  if (
    body.workspaceId !== workspaceId ||
    body.role !== roleKeyFromName(input.role) ||
    body.name !== stored(input.role.trim()) ||
    body.description !== nullableStored(input.description?.trim() || null) ||
    (input.rank !== undefined && body.rank !== input.rank) ||
    body.scope !== "workspace" ||
    body.isSystem !== false ||
    body.isEditable !== true ||
    body.holderCount !== 0 ||
    !sameStringArray(body.capabilities, finalCapabilities)
  )
    unavailableWorkspaceReplay();
  if (body.rank >= caller.rank)
    throw new HTTPException(403, { message: "rank_guard" });
  if (capabilitiesBeyond(finalCapabilities, caller.capabilities).length > 0)
    throw new HTTPException(403, { message: "capabilities_beyond_caller" });
  const live = await getRole(workspaceId, body.id).catch(() => null);
  if (!live || !roleReceiptMatchesLive(body, live))
    unavailableWorkspaceReplay();
}

function roleReceiptMatchesLive(
  receipt: ReplayedRole,
  live: {
    id: string;
    workspaceId: string;
    role: string;
    name: string;
    description: string | null;
    rank: number;
    capabilities: string[];
    isSystem: boolean;
    isEditable: boolean;
    scope: string;
    version: string;
    createdAt: Date;
    updatedAt: Date;
  },
): boolean {
  return (
    live.id === receipt.id &&
    live.workspaceId === receipt.workspaceId &&
    live.role === receipt.role &&
    live.name === receipt.name &&
    live.description === receipt.description &&
    live.rank === receipt.rank &&
    sameJson(live.capabilities, receipt.capabilities) &&
    live.isSystem === receipt.isSystem &&
    live.isEditable === receipt.isEditable &&
    live.scope === receipt.scope &&
    live.version === receipt.version &&
    timestampEqual(receipt.createdAt, live.createdAt) &&
    timestampEqual(receipt.updatedAt, live.updatedAt)
  );
}

async function requireOriginalRoleUpdateAudit(
  workspaceId: string,
  roleId: string,
  receipt: ReplayedRole,
  caller: Awaited<ReturnType<typeof resolveRoleCaller>>,
): Promise<void> {
  const after = await loadLatestRoleUpdateReplayAudit(workspaceId, roleId);
  if (!after) unavailableWorkspaceReplay();
  if (!sameJson(after.capabilities, receipt.capabilities))
    unavailableWorkspaceReplay();
  if (after.holderCount !== receipt.holderCount) unavailableWorkspaceReplay();
  if (
    !after.added ||
    capabilitiesBeyond(after.added, caller?.capabilities ?? null).length > 0
  )
    throw new HTTPException(403, { message: "capabilities_beyond_caller" });
}

async function validateUpdateWorkspaceRole(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateWorkspaceRoleBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const roleId = c.req.param("roleId") ?? "";
  const caller = await requireRoleCaller(workspaceId, c);
  const projectRole = await findProjectRole(workspaceId, roleId);
  const dryRun = new URL(c.req.url).searchParams.get("dryRun") === "true";

  const live = projectRole
    ? toRoleView(projectRole)
    : await getRole(workspaceId, roleId).catch(() => null);
  if (!live || live.id !== roleId || live.workspaceId !== workspaceId)
    unavailableWorkspaceReplay();

  if (projectRole) {
    if (
      input.rank !== undefined ||
      input.capabilities !== undefined ||
      input.permission !== undefined
    )
      unavailableWorkspaceReplay();
    if (live.rank >= caller.rank)
      throw new HTTPException(403, { message: "rank_guard" });
  } else {
    const capabilities = requestedCapabilities(input);
    if (
      capabilities !== null &&
      capabilitiesBeyond(capabilities, caller.capabilities).length > 0
    )
      throw new HTTPException(403, {
        message: "capabilities_beyond_caller",
      });
    if (live.rank >= caller.rank && caller.roleKey !== live.role)
      throw new HTTPException(403, { message: "rank_guard" });
    if (input.rank !== undefined && input.rank >= caller.rank)
      throw new HTTPException(403, { message: "rank_guard" });
  }

  if (dryRun) {
    parseReceipt(replayedRolePreviewSchema, value);
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== live.version
    )
      unavailableWorkspaceReplay();
    return;
  }

  const body = parseReceipt(replayedRoleSchema, value);
  if (body.id !== roleId || body.workspaceId !== workspaceId)
    unavailableWorkspaceReplay();
  if (!projectRole) {
    const capabilities = requestedCapabilities(input);
    if (
      capabilities !== null &&
      !sameStringArray(body.capabilities, capabilities)
    )
      unavailableWorkspaceReplay();
  }
  if (input.name !== undefined && body.name !== stored(input.name.trim()))
    unavailableWorkspaceReplay();
  if (
    input.description !== undefined &&
    body.description !== nullableStored(input.description?.trim() || null)
  )
    unavailableWorkspaceReplay();
  if (input.rank !== undefined && body.rank !== input.rank)
    unavailableWorkspaceReplay();
  if (!roleReceiptMatchesLive(body, live)) unavailableWorkspaceReplay();
  await requireOriginalRoleUpdateAudit(workspaceId, roleId, body, caller);
}

async function validateReassignWorkspaceRole(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    reassignWorkspaceRoleBody,
    unavailableWorkspaceReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const fromRoleId = c.req.param("roleId") ?? "";
  const body = parseReceipt(replayedReassignSchema, value);
  if (body.fromRoleId !== fromRoleId || body.toRoleId !== input.toRoleId)
    unavailableWorkspaceReplay();
  if (fromRoleId === input.toRoleId) unavailableWorkspaceReplay();
  const caller = await requireRoleCaller(workspaceId, c);
  let from: Awaited<ReturnType<typeof getRole>> | null = null;
  let to: Awaited<ReturnType<typeof getRole>> | null = null;
  try {
    from = await getRole(workspaceId, fromRoleId);
    to = await getRole(workspaceId, input.toRoleId);
  } catch {
    throw new HTTPException(404, { message: "The role does not exist" });
  }
  if (!from || !to)
    throw new HTTPException(404, { message: "The role does not exist" });
  if (from.rank >= caller.rank || to.rank >= caller.rank)
    throw new HTTPException(403, { message: "rank_guard" });
  if (capabilitiesBeyond(to.capabilities, caller.capabilities).length > 0)
    throw new HTTPException(403, { message: "capabilities_beyond_caller" });

  if (input.userIds) {
    const expected = new Set(input.userIds);
    if (expected.size !== input.userIds.length) unavailableWorkspaceReplay();
    for (const userId of expected) {
      const rows = await listReplayMembershipRows(workspaceId, userId);
      if (!rows.some((row) => row.role === to.role))
        unavailableWorkspaceReplay();
    }
  }
  if (body.moved === 0) return;
  const after = await loadLatestRoleReassignReplayAudit(
    workspaceId,
    fromRoleId,
  );
  if (
    after?.kind !== "role_reassigned" ||
    after?.from !== from.role ||
    after?.to !== to.role ||
    after?.moved !== body.moved
  )
    unavailableWorkspaceReplay();
}

export const revalidateCreateWorkspaceReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateCreateWorkspace,
);
export const revalidateUpdateWorkspaceReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateUpdateWorkspace,
);
export const revalidateActivateWorkspaceReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateActivateWorkspace,
);
export const revalidateAddWorkspaceMemberReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateAddWorkspaceMember,
);
export const revalidateUpdateWorkspaceMemberRoleReplay =
  revalidateIdempotent200(
    unavailableWorkspaceReplay,
    validateUpdateWorkspaceMemberRole,
  );
export const revalidateInviteWorkspaceMemberReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateInviteWorkspaceMember,
  201,
);
export const revalidateCopyWorkspaceInvitationLinkReplay =
  revalidateIdempotent200(
    unavailableWorkspaceReplay,
    validateCopyWorkspaceInvitationLink,
  );
export const revalidateCreateWorkspaceRoleReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateCreateWorkspaceRole,
);
export const revalidateUpdateWorkspaceRoleReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateUpdateWorkspaceRole,
);
export const revalidateReassignWorkspaceRoleReplay = revalidateIdempotent200(
  unavailableWorkspaceReplay,
  validateReassignWorkspaceRole,
);
