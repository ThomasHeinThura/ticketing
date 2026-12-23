import { and, desc, eq, sql } from "drizzle-orm";
import db, { schema } from "../database";

/**
 * Statement ownership for the workspace parked-200 replay validators
 * (`workspace/replay.ts`). Every query the revalidation middleware needs lives here so the
 * validator module itself holds no builder calls, and audit `after` payloads come back as
 * parsed concrete shapes rather than raw jsonb `unknown`.
 */

export type ReplayWorkspaceRow = {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  description: string | null;
  createdAt: Date;
  deletedAt: Date | null;
};

export async function loadReplayWorkspace(
  id: string,
): Promise<ReplayWorkspaceRow | undefined> {
  const [row] = await db
    .select({
      id: schema.workspaceTable.id,
      name: schema.workspaceTable.name,
      slug: schema.workspaceTable.slug,
      logo: schema.workspaceTable.logo,
      description: schema.workspaceTable.description,
      createdAt: schema.workspaceTable.createdAt,
      deletedAt: schema.workspaceTable.deletedAt,
    })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, id))
    .limit(1);
  return row;
}

/** An existing, active, unsuspended staff user — the workspace-owner eligibility invariant. */
export async function isActiveStaffUserUnbanned(
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ banned: schema.userTable.banned })
    .from(schema.userTable)
    .innerJoin(
      schema.personTable,
      and(
        eq(schema.personTable.userId, schema.userTable.id),
        eq(schema.personTable.side, "staff"),
        eq(schema.personTable.active, true),
      ),
    )
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return row !== undefined && row.banned !== true;
}

export type ReplayMembershipRow = {
  id: string;
  role: string;
  joinedAt: Date;
};

/** Every membership row for the pair — the table has no unique constraint on it. */
export async function listReplayMembershipRows(
  workspaceId: string,
  userId: string,
): Promise<ReplayMembershipRow[]> {
  return db
    .select({
      id: schema.workspaceUserTable.id,
      role: schema.workspaceUserTable.role,
      joinedAt: schema.workspaceUserTable.joinedAt,
    })
    .from(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, userId),
      ),
    );
}

export async function loadReplaySessionActiveWorkspace(
  sessionId: string,
): Promise<{ activeOrganizationId: string | null } | undefined> {
  const [row] = await db
    .select({ activeOrganizationId: schema.sessionTable.activeOrganizationId })
    .from(schema.sessionTable)
    .where(eq(schema.sessionTable.id, sessionId))
    .limit(1);
  return row;
}

export type ReplayUserIdentity = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

export async function loadReplayUserIdentity(
  userId: string,
): Promise<ReplayUserIdentity | undefined> {
  const [row] = await db
    .select({
      id: schema.userTable.id,
      name: schema.userTable.name,
      email: schema.userTable.email,
      image: schema.userTable.image,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return row;
}

export type ReplayInvitationRow = {
  id: string;
  email: string;
  role: string | null;
  status: string;
  inviterId: string;
  scope: string;
  expiresAt: Date;
  createdAt: Date;
};

export async function loadReplayInvitation(
  workspaceId: string,
  invitationId: string,
  scope?: "staff",
): Promise<ReplayInvitationRow | undefined> {
  const [row] = await db
    .select({
      id: schema.invitationTable.id,
      email: schema.invitationTable.email,
      role: schema.invitationTable.role,
      status: schema.invitationTable.status,
      inviterId: schema.invitationTable.inviterId,
      scope: schema.invitationTable.scope,
      expiresAt: schema.invitationTable.expiresAt,
      createdAt: schema.invitationTable.createdAt,
    })
    .from(schema.invitationTable)
    .where(
      and(
        eq(schema.invitationTable.id, invitationId),
        eq(schema.invitationTable.workspaceId, workspaceId),
        ...(scope === undefined
          ? []
          : [eq(schema.invitationTable.scope, scope)]),
      ),
    )
    .limit(1);
  return row;
}

function parseAuditAfterJson(
  value: unknown,
): Record<string, unknown> | undefined {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  return parsed as Record<string, unknown>;
}

function stringArrayOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return undefined;
    out.push(entry);
  }
  return out;
}

/**
 * The `after` payload of the newest `role.updated` audit row for one role. `capabilities` is
 * absent when the row predates capability auditing; `added` mirrors the validator's contract:
 * the string entries of the payload's array, or null when the payload carried no array.
 */
export type RoleUpdateReplayAudit = {
  capabilities: string[] | undefined;
  holderCount: number | undefined;
  added: string[] | null;
};

export async function loadLatestRoleUpdateReplayAudit(
  workspaceId: string,
  roleId: string,
): Promise<RoleUpdateReplayAudit | undefined> {
  const [row] = await db
    .select({ after: schema.auditLogTable.after })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.workspaceId, workspaceId),
        eq(schema.auditLogTable.action, "role.updated"),
        eq(schema.auditLogTable.entityType, "workspace_role"),
        eq(schema.auditLogTable.entityId, roleId),
      ),
    )
    .orderBy(desc(schema.auditLogTable.seq))
    .limit(1);
  const after = parseAuditAfterJson(row?.after);
  if (!after) return undefined;
  return {
    capabilities: stringArrayOrUndefined(after.capabilities),
    holderCount:
      typeof after.holderCount === "number" ? after.holderCount : undefined,
    added: Array.isArray(after.added)
      ? after.added.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : null,
  };
}

/** The parsed `after` payload of the newest `membership.changed` reassign audit row. */
export type RoleReassignReplayAudit = {
  kind: string | undefined;
  from: string | undefined;
  to: string | undefined;
  moved: number | undefined;
};

export async function loadLatestRoleReassignReplayAudit(
  workspaceId: string,
  roleId: string,
): Promise<RoleReassignReplayAudit | undefined> {
  const [row] = await db
    .select({ after: schema.auditLogTable.after })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.workspaceId, workspaceId),
        eq(schema.auditLogTable.action, "membership.changed"),
        eq(schema.auditLogTable.entityType, "workspace_role"),
        eq(schema.auditLogTable.entityId, roleId),
      ),
    )
    .orderBy(desc(schema.auditLogTable.seq))
    .limit(1);
  const after = parseAuditAfterJson(row?.after);
  if (!after) return undefined;
  return {
    kind: typeof after.kind === "string" ? after.kind : undefined,
    from: typeof after.from === "string" ? after.from : undefined,
    to: typeof after.to === "string" ? after.to : undefined,
    moved: typeof after.moved === "number" ? after.moved : undefined,
  };
}

export async function hasReplayWorkspaceMemberByEmail(
  workspaceId: string,
  email: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.workspaceUserTable.id })
    .from(schema.workspaceUserTable)
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.workspaceUserTable.userId),
    )
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        sql`lower(trim(${schema.userTable.email})) = lower(trim(${email}))`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export async function loadReplayStaffInvitationsByEmail(
  workspaceId: string,
  email: string,
): Promise<ReplayInvitationRow[]> {
  return db
    .select({
      id: schema.invitationTable.id,
      email: schema.invitationTable.email,
      role: schema.invitationTable.role,
      status: schema.invitationTable.status,
      inviterId: schema.invitationTable.inviterId,
      scope: schema.invitationTable.scope,
      expiresAt: schema.invitationTable.expiresAt,
      createdAt: schema.invitationTable.createdAt,
    })
    .from(schema.invitationTable)
    .where(
      and(
        eq(schema.invitationTable.workspaceId, workspaceId),
        eq(schema.invitationTable.email, email),
        eq(schema.invitationTable.scope, "staff"),
        eq(schema.invitationTable.status, "pending"),
      ),
    )
    .orderBy(desc(schema.invitationTable.createdAt));
}
