import { createId } from "@paralleldrive/cuid2";
import {
  BUILT_IN_ROLE_KEYS,
  BUILT_IN_ROLES,
  type Capability,
  capabilityTier,
  expandCapabilities,
  isCapability,
  statement,
} from "@taskdesk/permissions";
import { eq, inArray, sql } from "drizzle-orm";
import {
  captureWorkspaceServiceKeyAuthority,
  markServiceKeysForAuthorityLoss,
} from "../api-key/authority-loss";
import { appendAuditLog } from "../audit/audit-writer";
import type { StepUpExecutor } from "../auth/repository";
import db, { schema } from "../database";
import { apiKeyExtensionTable } from "../database/schema";
import { retryIdentityGrantClosure } from "../identity/membership-projection";
import {
  reportIdentityAuditFailure,
  writeRoleChangeEvidence,
} from "../identity/oidc-group-mapping-admin";
import {
  hasSafeIdpRoleCapabilities,
  lockRoleIdentityGrantClosure,
  projectMembershipKeys,
  validateIdpMappingRole,
} from "../identity/repository";
import { withWorkspaceDeletionAccessLifecycle } from "../pending-action/workspace-access-invalidation";
import {
  applyCapabilityDeltaToLegacyStatements,
  capabilitiesFromLegacyStatements,
  LEGACY_PAIR_CAPABILITY,
} from "../permissions/legacy-statements";
import { resolveIdentity } from "../permissions/resolve-identity";
import {
  expandedRoleCapabilities,
  findWorkspaceRoleByKey,
  storedCapabilities,
} from "../permissions/workspace-role-authority.repository";
import {
  isRosterRoleKey,
  ROSTER_ROLE_DEFINITIONS,
} from "../project/members/roster.repository";
import { listLiveProjectReachFacts } from "../user-preference/repository";
import { resolveMembershipRole } from "../utils/workspace-member-roles";
import { MAX_WORKSPACE_ROLES_PER_WORKSPACE } from "../utils/workspace-role-limits";
import {
  CannotChangeOwnerRoleHereError,
  WorkspaceRoleNotFoundError,
} from "./controllers/workspace-membership-errors";
import {
  InsufficientPermissionToGrantError,
  InvalidCapabilityError,
  InvalidPermissionResourceError,
  ProjectRoleDetailsOnlyError,
  RoleChangedError,
  RoleInIdentityUseError,
  RoleLimitReachedError,
  RoleNameInvalidError,
  RoleNameReservedError,
  RoleNameTakenError,
  RoleNotEditableError,
  RoleRankError,
  RoleReassignError,
  SelfEditConfirmationError,
} from "./controllers/workspace-role-errors";
import { WORKSPACE_ROLE_LOCK_NAMESPACE } from "./controllers/workspace-role-lock";
import {
  countActiveRoleImpactWorkItems,
  countCustomRoles,
  countRoleHolders,
  getProjectRoleWithHolderCount,
  getRoleWithHolderCount,
  insertRoleRow,
  listActiveRoleHolderUserIds,
  listActiveRoleImpactProjectIds,
  listPersonNames,
  listProjectRoleHolds,
  listProjectRolesWithHolderCounts,
  listRoleHistory,
  listRoleHolders,
  listRolesWithHolderCounts,
  lockLegacySystemPermission,
  lockProjectRoleRows,
  lockRoleHolderUserIds,
  lockRoleRow,
  setHolderRole,
  setLegacySystemPermission,
  summariseProjectRoleHolds,
  updateRoleRow,
} from "./role.repository";
import {
  appendRoleAudit,
  assertActiveRoleManagerRemains,
  diffCapabilities,
  type RoleAuditActor,
} from "./role-governance";
import { type RoleView, toRoleView } from "./role-view";
import {
  lockPersonsInOrder,
  syncWorkspaceAdminReach,
} from "./workspace-admin-reach";
import { lockWorkspaceRoleAssignment } from "./workspace-role-assignment.repository";

/** Every resource key `@taskdesk/permissions`'s legacy `statement` recognizes. */
const VALID_PERMISSION_RESOURCES = new Set(Object.keys(statement));
const RESERVED_ROLE_KEYS: ReadonlySet<string> = new Set(BUILT_IN_ROLE_KEYS);
/** The default roles that still carry a legacy statement row the legacy gates read. */
const LEGACY_SYSTEM_STATEMENT_KEYS: ReadonlySet<string> = new Set([
  "viewer",
  "member",
  "admin",
]);
const DEFAULT_NEW_ROLE_RANK = 30;
const MAX_ROLE_RANK = 99;

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

/**
 * The immutable role key a name produces: lower-case letters and digits joined by single dashes
 * (any script's letters). It can never contain a comma or edge whitespace, so it always satisfies
 * the `workspace_member_role_single_value` CHECK.
 */
export function roleKeyFromName(name: string): string {
  return name
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100)
    .replace(/-+$/g, "");
}

/** A name is reserved when any of its normalisations is a built-in key (`Instance Admin`, ...). */
export function isReservedRoleName(name: string, key: string): boolean {
  const lowered = name.normalize("NFKC").trim().toLowerCase();
  return (
    RESERVED_ROLE_KEYS.has(lowered) ||
    RESERVED_ROLE_KEYS.has(key) ||
    RESERVED_ROLE_KEYS.has(key.replaceAll("-", "_")) ||
    RESERVED_ROLE_KEYS.has(lowered.replace(/\s+/g, "_"))
  );
}

/** RL-3 input: validate and expand a requested set. Returns the stored closure, sorted. */
export function closureOfRequested(requested: readonly string[]): Capability[] {
  const bad = requested.filter(
    (name) => !isCapability(name) || capabilityTier(name) !== "workspace",
  );
  if (bad.length > 0) throw new InvalidCapabilityError([...new Set(bad)]);
  return [...expandCapabilities(requested, { tier: "workspace" })].sort();
}

/**
 * Only the three system workspace roles that see every project may hold
 * `project:self_assign_lead` — a custom or narrower role must never carry it.
 */
export function canRoleHoldSelfAssignLead(role: {
  scope?: string;
  isSystem: boolean;
  key: string;
}): boolean {
  return (
    role.isSystem === true &&
    (role.scope === undefined || role.scope === "workspace") &&
    (role.key === "owner" || role.key === "admin" || role.key === "manager")
  );
}

/** The legacy `{resource: action[]}` body, validated the way the inherited route did. */
export function capabilitiesFromLegacyBody(
  permission: Record<string, string[]>,
): Capability[] {
  const badResources = Object.keys(permission).filter(
    (resource) => !VALID_PERMISSION_RESOURCES.has(resource),
  );
  if (badResources.length > 0) {
    throw new InvalidPermissionResourceError(badResources);
  }
  const unmapped: string[] = [];
  for (const [resource, actions] of Object.entries(permission)) {
    for (const action of actions) {
      const pair = `${resource}:${action}`;
      if (!Object.hasOwn(LEGACY_PAIR_CAPABILITY, pair) && !isCapability(pair)) {
        unmapped.push(pair);
      }
    }
  }
  if (unmapped.length > 0) throw new InvalidPermissionResourceError(unmapped);
  return capabilitiesFromLegacyStatements(permission);
}

export type RequestedCapabilities = {
  capabilities?: readonly string[] | undefined;
  permission?: Record<string, string[]> | undefined;
};

function requestedClosure(input: RequestedCapabilities): Capability[] | null {
  if (input.capabilities !== undefined && input.permission !== undefined) {
    throw new InvalidCapabilityError(["capabilities and permission together"]);
  }
  if (input.capabilities !== undefined) {
    return closureOfRequested(input.capabilities);
  }
  if (input.permission !== undefined) {
    return closureOfRequested(capabilitiesFromLegacyBody(input.permission));
  }
  return null;
}

/** Capabilities in `wanted` the caller does not hold, in the order given. */
export function capabilitiesBeyond(
  wanted: readonly string[],
  held: ReadonlySet<string> | null,
): string[] {
  return wanted.filter((name) => !held?.has(name));
}

/* ------------------------------------------------------------------ *
 * Caller
 * ------------------------------------------------------------------ */

export type RoleCaller = {
  userId: string;
  roleKey: string;
  rank: number;
  capabilities: ReadonlySet<Capability>;
  actor: RoleAuditActor;
};

/**
 * The calling member's own role, rank and capabilities in this workspace. `owner` is compiled;
 * every other key reads its canonical row. `null` means nothing usable resolves, and a caller
 * must treat that as "holds nothing" (every grant is refused).
 */
export async function resolveRoleCaller(
  workspaceId: string,
  userId: string,
  actor: RoleAuditActor,
): Promise<RoleCaller | null> {
  const membership = await resolveMembershipRole(db, workspaceId, userId);
  if (!membership.ok) return null;
  if (membership.role === "owner") {
    return {
      userId,
      roleKey: "owner",
      rank: BUILT_IN_ROLES.owner.rank,
      capabilities: expandCapabilities(BUILT_IN_ROLES.owner.capabilities, {
        tier: "workspace",
      }),
      actor,
    };
  }
  const row = await findWorkspaceRoleByKey(db, workspaceId, membership.role);
  if (!row) return null;
  return {
    userId,
    roleKey: row.key,
    rank: row.rank,
    capabilities: expandedRoleCapabilities(row.capabilities),
    actor,
  };
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

export async function listRoles(
  workspaceId: string,
  scope: "workspace" | "project" = "workspace",
): Promise<RoleView[]> {
  const rows =
    scope === "project"
      ? await listProjectRolesWithHolderCounts(db, workspaceId)
      : await listRolesWithHolderCounts(db, workspaceId);
  return rows.map(toRoleView);
}

/** The project-scope role with this id in this workspace, or undefined (also for another workspace's). */
export function findProjectRole(workspaceId: string, roleId: string) {
  return getProjectRoleWithHolderCount(db, workspaceId, roleId);
}

export async function getRole(
  workspaceId: string,
  roleId: string,
): Promise<RoleView> {
  const row = await getRoleWithHolderCount(db, workspaceId, roleId);
  if (!row) throw new WorkspaceRoleNotFoundError(roleId);
  return toRoleView(row);
}

export async function getRoleHolders(
  workspaceId: string,
  roleId: string,
  limit = 200,
) {
  const row = await getRoleWithHolderCount(db, workspaceId, roleId);
  if (!row) throw new WorkspaceRoleNotFoundError(roleId);
  return {
    role: toRoleView(row),
    holders: await listRoleHolders(db, workspaceId, row.key, limit),
  };
}

export type RoleHistoryEntry = {
  id: string;
  action: string;
  actorName: string | null;
  actorType: string;
  added: string[];
  removed: string[];
  rank: { before: number | null; after: number | null } | null;
  /** Project-role renames and re-descriptions (and the name a delete removed). */
  name: { before: string | null; after: string | null } | null;
  description: { before: string | null; after: string | null } | null;
  createdAt: Date;
};

function change(
  value: unknown,
): { before: string | null; after: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const { before, after } = value as Record<string, unknown>;
  return {
    before: typeof before === "string" ? before : null,
    after: typeof after === "string" ? after : null,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export async function getRoleHistory(
  workspaceId: string,
  roleId: string,
  limit = 50,
): Promise<RoleHistoryEntry[]> {
  // Both lookups keep `workspace_id`, so another workspace's role is the same 404 as a missing one.
  const row =
    (await getRoleWithHolderCount(db, workspaceId, roleId)) ??
    (await getProjectRoleWithHolderCount(db, workspaceId, roleId));
  if (!row) throw new WorkspaceRoleNotFoundError(roleId);
  const rows = await listRoleHistory(db, workspaceId, roleId, limit);
  const names = await listPersonNames(
    db,
    rows.flatMap((entry) => (entry.actorId ? [entry.actorId] : [])),
  );
  return rows.map((entry) => {
    const after =
      entry.after && typeof entry.after === "object"
        ? (entry.after as Record<string, unknown>)
        : {};
    const before =
      entry.before && typeof entry.before === "object"
        ? (entry.before as Record<string, unknown>)
        : {};
    const afterCaps = stringList(after.capabilities);
    const beforeCaps = stringList(before.capabilities);
    // Rows written by `role.created/updated` carry the diff; a delete carries only `before`.
    const diff = diffCapabilities(
      entry.action === "role.created" ? [] : beforeCaps,
      entry.action === "role.deleted" ? [] : afterCaps,
    );
    const rank =
      after.rank && typeof after.rank === "object"
        ? (after.rank as { before: number | null; after: number | null })
        : null;
    return {
      id: entry.id,
      action: entry.action,
      actorName: entry.actorId ? (names.get(entry.actorId) ?? null) : null,
      actorType: entry.actorType,
      added: entry.action === "role.created" ? afterCaps : diff.added,
      removed: diff.removed,
      rank,
      // A delete keeps the plain name and description it removed in `before`.
      name:
        entry.action === "role.deleted"
          ? typeof before.name === "string"
            ? { before: before.name, after: null }
            : null
          : change(after.name),
      description:
        entry.action === "role.deleted"
          ? typeof before.description === "string"
            ? { before: before.description, after: null }
            : null
          : change(after.description),
      createdAt: entry.createdAt,
    };
  });
}

/* ------------------------------------------------------------------ *
 * Preview (RL-12): navigation entries and sample work-item actions for a DRAFT set
 * ------------------------------------------------------------------ */

type PreviewEntry = {
  key: string;
  label: string;
  requires: Capability;
};

/** Where each navigation entry of the app shell becomes available. */
const PREVIEW_NAVIGATION: readonly PreviewEntry[] = [
  { key: "projects", label: "Projects", requires: "project:read" },
  { key: "work_items", label: "Work items", requires: "work_item:read" },
  { key: "views", label: "Saved views", requires: "saved_view:read" },
  { key: "reports", label: "Reports", requires: "report:read" },
  { key: "time", label: "Time tracking", requires: "time_entry:create" },
  { key: "knowledge", label: "Knowledge base", requires: "kb_article:read" },
  { key: "services", label: "Services", requires: "service:read" },
  { key: "approvals", label: "Approvals", requires: "approval:decide" },
  {
    key: "settings_workspace",
    label: "Settings: workspace",
    requires: "workspace:update",
  },
  {
    key: "settings_members",
    label: "Settings: members",
    requires: "workspace:manage_members",
  },
  {
    key: "settings_roles",
    label: "Settings: roles",
    requires: "workspace:manage_roles",
  },
  {
    key: "settings_automations",
    label: "Settings: automations",
    requires: "automation:manage",
  },
  {
    key: "settings_api_keys",
    label: "Settings: API keys",
    requires: "api_key:manage",
  },
  {
    key: "settings_webhooks",
    label: "Settings: webhooks",
    requires: "webhook:manage",
  },
];

/** The actions on one sample work item. */
const PREVIEW_ACTIONS: readonly PreviewEntry[] = [
  { key: "create", label: "Create a work item", requires: "work_item:create" },
  {
    key: "edit",
    label: "Edit title, description and fields",
    requires: "work_item:update",
  },
  {
    key: "transition",
    label: "Change state",
    requires: "work_item:transition",
  },
  {
    key: "assign",
    label: "Assign to anyone on the roster",
    requires: "work_item:assign",
  },
  {
    key: "priority",
    label: "Set priority",
    requires: "work_item:set_priority",
  },
  {
    key: "comment_internal",
    label: "Add an internal comment",
    requires: "comment:create_internal",
  },
  { key: "attach", label: "Add an attachment", requires: "attachment:create" },
  { key: "log_time", label: "Log time", requires: "time_entry:create" },
  {
    key: "delete",
    label: "Delete the work item",
    requires: "work_item:delete",
  },
];

export type RolePreview = {
  navigation: {
    key: string;
    label: string;
    requires: string;
    allowed: boolean;
  }[];
  workItemActions: {
    key: string;
    label: string;
    requires: string;
    allowed: boolean;
  }[];
  capabilityCount: number;
};

/**
 * RL-12: what a holder of this DRAFT capability set would see. A preview, not impersonation:
 * it reads nothing about any person, accepts the unsaved set from the request body, and never
 * persists. Unknown or instance-tier names are refused rather than ignored.
 */
export function previewCapabilitySet(
  requested: readonly string[],
): RolePreview {
  const closure = new Set(closureOfRequested(requested));
  const project = (entries: readonly PreviewEntry[]) =>
    entries.map((entry) => ({
      key: entry.key,
      label: entry.label,
      requires: entry.requires,
      allowed: closure.has(entry.requires),
    }));
  return {
    navigation: project(PREVIEW_NAVIGATION),
    workItemActions: project(PREVIEW_ACTIONS),
    capabilityCount: closure.size,
  };
}

/* ------------------------------------------------------------------ *
 * Create
 * ------------------------------------------------------------------ */

export type CreateRoleInput = {
  workspaceId: string;
  name: string;
  description?: string | null | undefined;
  rank?: number | undefined;
  cloneFromRoleId?: string | undefined;
  caller: RoleCaller | null;
  /**
   * Spends the caller's step-up proof inside this transaction, after every check and right before
   * the write, so a refused create never burns it.
   */
  beforeWrite?: (tx: StepUpExecutor) => Promise<void>;
} & RequestedCapabilities;

export async function createRole(input: CreateRoleInput): Promise<RoleView> {
  const key = roleKeyFromName(input.name);
  if (key === "") throw new RoleNameInvalidError();
  if (isReservedRoleName(input.name, key)) {
    throw new RoleNameReservedError(key.replaceAll("-", "_"));
  }

  let closure = requestedClosure(input);
  if (closure !== null && input.cloneFromRoleId !== undefined) {
    throw new InvalidCapabilityError([
      "cloneFromRoleId together with capabilities",
    ]);
  }
  // Newly created roles are always custom roles, which may never hold it.
  if (closure?.includes("project:self_assign_lead")) {
    throw new InvalidCapabilityError(["project:self_assign_lead"]);
  }

  const callerRank = input.caller?.rank ?? 0;
  const rank =
    input.rank ?? Math.max(1, Math.min(DEFAULT_NEW_ROLE_RANK, callerRank - 1));
  if (!Number.isInteger(rank) || rank < 1 || rank > MAX_ROLE_RANK) {
    throw new RoleRankError(
      `A role rank must be a whole number from 1 to ${MAX_ROLE_RANK}`,
    );
  }
  // RL-14: never create a role at or above your own highest rank.
  if (rank >= callerRank) {
    throw new RoleRankError(
      "You cannot create a role ranked at or above your own rank",
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${WORKSPACE_ROLE_LOCK_NAMESPACE}, hashtext(${input.workspaceId}))`,
    );

    if (input.cloneFromRoleId !== undefined) {
      const source = await getRoleWithHolderCount(
        tx,
        input.workspaceId,
        input.cloneFromRoleId,
      );
      if (!source) throw new WorkspaceRoleNotFoundError(input.cloneFromRoleId);
      closure = closureOfRequested(
        // A clone never inherits an instance-tier entry, whatever the source row says;
        // nor `project:self_assign_lead`, which only the three system roles may hold.
        storedCapabilities(source.capabilities).filter(
          (name) =>
            isCapability(name) &&
            capabilityTier(name) === "workspace" &&
            name !== "project:self_assign_lead",
        ),
      );
    }
    const capabilities = closure ?? [];

    // RL-3: the caller may never grant a capability they do not hold themselves.
    const missing = capabilitiesBeyond(
      capabilities,
      input.caller?.capabilities ?? null,
    );
    if (missing.length > 0)
      throw new InsufficientPermissionToGrantError(missing);

    if (
      (await countCustomRoles(tx, input.workspaceId)) >=
      MAX_WORKSPACE_ROLES_PER_WORKSPACE
    ) {
      throw new RoleLimitReachedError(MAX_WORKSPACE_ROLES_PER_WORKSPACE);
    }
    if (await findWorkspaceRoleByKey(tx, input.workspaceId, key)) {
      throw new RoleNameTakenError(key);
    }

    await input.beforeWrite?.(tx);
    const created = await insertRoleRow(tx, {
      id: createId(),
      scope: "workspace",
      workspaceId: input.workspaceId,
      key,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      rank,
      capabilities,
      isSystem: false,
      isEditable: true,
    });

    await appendRoleAudit(tx, {
      action: "role.created",
      workspaceId: input.workspaceId,
      roleId: created.id,
      roleName: created.key,
      actor: input.caller?.actor ?? { userId: "", actorType: "person" },
      before: null,
      after: capabilities,
      rank: { before: null, after: rank },
    });

    return toRoleView({ ...created, holderCount: 0 });
  });
}

/* ------------------------------------------------------------------ *
 * Update
 * ------------------------------------------------------------------ */

export type UpdateRoleInput = {
  workspaceId: string;
  roleId: string;
  name?: string | undefined;
  description?: string | null | undefined;
  rank?: number | undefined;
  /** The `version` the editor loaded; a mismatch is a 409 with the current role. */
  expectedVersion?: string | undefined;
  /** Typed confirmation for removing capabilities from the role the caller holds. */
  confirmSelfEdit?: boolean | undefined;
  caller: RoleCaller | null;
  /** As on create: spends the step-up proof in this transaction, right before the write. */
  beforeWrite?: (tx: StepUpExecutor) => Promise<void>;
  /** Read-only impact preview through the same role and CAS validation path. */
  dryRun?: boolean;
} & RequestedCapabilities;

export type RoleImpactPreview = {
  affected: { people: number; workItems: number; projects: number };
};

async function captureRoleServiceKeyAuthority(
  tx: StepUpExecutor,
  workspaceId: string,
) {
  const owners = await tx
    .selectDistinct({ userId: schema.personTable.userId })
    .from(apiKeyExtensionTable)
    .innerJoin(
      schema.personTable,
      eq(schema.personTable.id, apiKeyExtensionTable.createdByPersonId),
    )
    .where(eq(apiKeyExtensionTable.workspaceId, workspaceId));
  const snapshots = [];
  for (const owner of owners) {
    if (!owner.userId) continue;
    const snapshot = await captureWorkspaceServiceKeyAuthority(
      tx,
      owner.userId,
      workspaceId,
    );
    if (snapshot) snapshots.push(snapshot);
  }
  return snapshots;
}

async function recordRoleServiceKeyAuthorityLoss(
  tx: StepUpExecutor,
  snapshots: Awaited<ReturnType<typeof captureRoleServiceKeyAuthority>>,
) {
  for (const before of snapshots) {
    const after = await captureWorkspaceServiceKeyAuthority(
      tx,
      before.userId,
      before.workspaceId,
    );
    await markServiceKeysForAuthorityLoss(tx, {
      before,
      after,
      now: new Date(),
    });
  }
}

export async function updateRole(
  input: UpdateRoleInput,
): Promise<RoleView | RoleImpactPreview> {
  const closure = requestedClosure(input);
  if (
    closure === null &&
    input.name === undefined &&
    input.description === undefined &&
    input.rank === undefined
  ) {
    throw new InvalidCapabilityError(["nothing to change"]);
  }
  if (
    input.rank !== undefined &&
    (!Number.isInteger(input.rank) ||
      input.rank < 1 ||
      input.rank > MAX_ROLE_RANK)
  ) {
    throw new RoleRankError(
      `A role rank must be a whole number from 1 to ${MAX_ROLE_RANK}`,
    );
  }

  const outcome = await retryIdentityGrantClosure(() =>
    withWorkspaceDeletionAccessLifecycle(input.workspaceId, async (tx) => {
      await lockWorkspaceRoleAssignment(tx, input.workspaceId);

      const discoveredRole = await getRoleWithHolderCount(
        tx,
        input.workspaceId,
        input.roleId,
      );
      if (!discoveredRole) throw new WorkspaceRoleNotFoundError(input.roleId);
      // RL-6: owner is compiled and never edited.
      if (discoveredRole.key === "owner" || !discoveredRole.isEditable) {
        throw new RoleNotEditableError(discoveredRole.key);
      }
      if (
        closure?.includes("project:self_assign_lead") &&
        !canRoleHoldSelfAssignLead(discoveredRole)
      ) {
        throw new InvalidCapabilityError(["project:self_assign_lead"]);
      }
      // A built-in role keeps its key, name and rank; only its capabilities and description change,
      // and only through `capabilities` (a legacy statement body is not a faithful edit of a row
      // whose compiled list is wider than the legacy vocabulary).
      if (
        discoveredRole.isSystem &&
        (input.permission !== undefined ||
          input.name !== undefined ||
          input.rank !== undefined)
      ) {
        throw new RoleNotEditableError(discoveredRole.key);
      }

      const identityClosure = await lockRoleIdentityGrantClosure(tx, {
        workspaceId: input.workspaceId,
        roleId: input.roleId,
      });
      const existing = await lockRoleRow(tx, input.workspaceId, input.roleId);
      if (!existing) throw new WorkspaceRoleNotFoundError(input.roleId);

      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== String(existing.updatedAt.getTime())
      ) {
        throw new RoleChangedError(
          toRoleView({
            ...existing,
            holderCount: await countRoleHolders(
              tx,
              input.workspaceId,
              existing.key,
            ),
          }),
        );
      }

      const caller = input.caller;
      const callerRank = caller?.rank ?? 0;
      const isOwnRole = caller !== null && caller.roleKey === existing.key;
      // RL-4: nothing at or above your own rank, except the role you hold yourself.
      if (existing.rank >= callerRank && !isOwnRole) {
        throw new RoleRankError(
          "You cannot edit a role ranked at or above your own rank",
        );
      }
      // RL-14: nor move a role to a rank at or above your own.
      if (input.rank !== undefined && input.rank >= callerRank) {
        throw new RoleRankError(
          "You cannot give a role a rank at or above your own rank",
        );
      }

      const before = expandedRoleCapabilities(
        storedCapabilities(existing.capabilities),
      );
      const nextCapabilities = closure ?? [...before].sort();
      if (
        closure !== null &&
        nextCapabilities.includes("project:self_assign_lead") &&
        !canRoleHoldSelfAssignLead(existing)
      ) {
        throw new InvalidCapabilityError(["project:self_assign_lead"]);
      }
      const { added, removed } = diffCapabilities(
        [...before],
        nextCapabilities,
      );

      // RL-3 applies to what this save ADDS.
      const missing = capabilitiesBeyond(added, caller?.capabilities ?? null);
      if (missing.length > 0)
        throw new InsufficientPermissionToGrantError(missing);

      if (isOwnRole && removed.length > 0 && input.confirmSelfEdit !== true) {
        throw new SelfEditConfirmationError(removed);
      }

      const capabilitiesChanged = added.length > 0 || removed.length > 0;
      const rankChanged =
        input.rank !== undefined && input.rank !== existing.rank;
      const hasIdentityReferences =
        identityClosure.identityReferenceConnectionIds.length > 0 ||
        identityClosure.activeRoleGrants.length > 0 ||
        identityClosure.oidcMappings.length > 0 ||
        identityClosure.scimMappings.length > 0;
      if (
        (capabilitiesChanged || rankChanged) &&
        hasIdentityReferences &&
        !hasSafeIdpRoleCapabilities(existing.scope, nextCapabilities)
      ) {
        throw new RoleInIdentityUseError();
      }

      // RL-7: the post-save world still has an active person who can manage roles.
      if (capabilitiesChanged) {
        await assertActiveRoleManagerRemains(tx, input.workspaceId, {
          kind: "update",
          roleId: existing.id,
          capabilities: nextCapabilities,
        });
      }

      if (input.dryRun) {
        const holderUserIds = await listActiveRoleHolderUserIds(
          tx,
          input.workspaceId,
          existing.key,
        );
        const candidateProjectIds = await listActiveRoleImpactProjectIds(
          tx,
          input.workspaceId,
        );
        const reachableProjectIds = new Set<string>();
        const activeHolderPersonIds = new Set<string>();
        for (const userId of holderUserIds) {
          const identity = await resolveIdentity(
            { userId, credential: "session" },
            tx,
          );
          if (identity?.side !== "staff") continue;
          activeHolderPersonIds.add(identity.personId);
          const projects = await listLiveProjectReachFacts(
            identity,
            candidateProjectIds,
            tx,
          );
          for (const project of projects) reachableProjectIds.add(project.id);
        }
        const projectIds = [...reachableProjectIds];
        return {
          kind: "preview" as const,
          preview: {
            affected: {
              people: activeHolderPersonIds.size,
              workItems: await countActiveRoleImpactWorkItems(tx, projectIds),
              projects: projectIds.length,
            },
          },
        };
      }

      await input.beforeWrite?.(tx);

      const serviceKeyAuthority =
        capabilitiesChanged || rankChanged
          ? await captureRoleServiceKeyAuthority(tx, input.workspaceId)
          : [];

      // The three built-in defaults that still have a legacy statement row keep that row in step
      // with the canonical set, by delta, because the legacy gates read it (owner decision, 23 Oct:
      // capabilities live in `role`; the legacy row is a derived, readable projection).
      if (
        existing.isSystem &&
        capabilitiesChanged &&
        LEGACY_SYSTEM_STATEMENT_KEYS.has(existing.key)
      ) {
        const stored = await lockLegacySystemPermission(
          tx,
          input.workspaceId,
          existing.key,
        );
        if (stored !== null) {
          let parsed: Record<string, readonly string[]> = {};
          try {
            const value: unknown = JSON.parse(stored);
            if (value && typeof value === "object" && !Array.isArray(value)) {
              parsed = Object.fromEntries(
                Object.entries(value).map(([resource, actions]) => [
                  resource,
                  Array.isArray(actions)
                    ? actions.filter(
                        (action): action is string =>
                          typeof action === "string",
                      )
                    : [],
                ]),
              );
            }
          } catch {
            parsed = {};
          }
          await setLegacySystemPermission(
            tx,
            input.workspaceId,
            existing.key,
            JSON.stringify(
              applyCapabilityDeltaToLegacyStatements(parsed, {
                added,
                removed,
              }),
            ),
          );
        }
      }

      const updated = await updateRoleRow(tx, existing.id, {
        ...(closure === null ? {} : { capabilities: nextCapabilities }),
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.description === undefined
          ? {}
          : { description: input.description?.trim() || null }),
        ...(input.rank === undefined ? {} : { rank: input.rank }),
      });

      let identityAuditFailed = false;
      if (capabilitiesChanged || rankChanged) {
        const invalidGrantIds: string[] = [];
        const invalidGrantCountByConnection = new Map<string, number>();
        const now = new Date();
        const roleGrants = identityClosure.activeRoleGrants;
        const externalIdentityIds = [
          ...new Set(
            roleGrants.flatMap((grant) =>
              grant.externalIdentityId ? [grant.externalIdentityId] : [],
            ),
          ),
        ];
        const peopleIds = [
          ...new Set(roleGrants.map((grant) => grant.personId)),
        ];
        const identities = externalIdentityIds.length
          ? await tx
              .select({
                id: schema.externalIdentityTable.id,
                active: schema.externalIdentityTable.active,
              })
              .from(schema.externalIdentityTable)
              .where(
                inArray(schema.externalIdentityTable.id, externalIdentityIds),
              )
          : [];
        const people = peopleIds.length
          ? await tx
              .select({
                id: schema.personTable.id,
                active: schema.personTable.active,
              })
              .from(schema.personTable)
              .where(inArray(schema.personTable.id, peopleIds))
          : [];
        const oidcMappingIds = [
          ...new Set(
            roleGrants.flatMap((grant) =>
              grant.oidcGroupMappingId ? [grant.oidcGroupMappingId] : [],
            ),
          ),
        ];
        const oidcMappings = oidcMappingIds.length
          ? await tx
              .select({
                id: schema.oidcGroupMappingTable.id,
                identityConnectionId:
                  schema.oidcGroupMappingTable.identityConnectionId,
                roleId: schema.oidcGroupMappingTable.roleId,
                scope: schema.oidcGroupMappingTable.scope,
                scopeId: schema.oidcGroupMappingTable.scopeId,
                enabled: schema.oidcGroupMappingTable.enabled,
              })
              .from(schema.oidcGroupMappingTable)
              .where(inArray(schema.oidcGroupMappingTable.id, oidcMappingIds))
          : [];
        const scimMappingIds = [
          ...new Set(
            roleGrants.flatMap((grant) =>
              grant.scimGroupMappingId ? [grant.scimGroupMappingId] : [],
            ),
          ),
        ];
        const scimGrantIds = roleGrants
          .filter((grant) => grant.sourceKind === "scim_group")
          .map((grant) => grant.id);
        const scimMembers = scimGrantIds.length
          ? await tx
              .select({
                membershipGrantId:
                  schema.scimGroupMemberTable.membershipGrantId,
                scimGroupMappingId:
                  schema.scimGroupMemberTable.scimGroupMappingId,
                externalIdentityId:
                  schema.scimGroupMemberTable.externalIdentityId,
                revokedAt: schema.scimGroupMemberTable.revokedAt,
              })
              .from(schema.scimGroupMemberTable)
              .where(
                inArray(
                  schema.scimGroupMemberTable.membershipGrantId,
                  scimGrantIds,
                ),
              )
          : [];
        const scimMappings = scimMappingIds.length
          ? await tx
              .select({
                id: schema.scimGroupMappingTable.id,
                identityConnectionId:
                  schema.scimConnectionTable.identityConnectionId,
                externalGroupId: schema.scimGroupMappingTable.externalGroupId,
                roleId: schema.scimGroupMappingTable.roleId,
                scope: schema.scimGroupMappingTable.scope,
                scopeId: schema.scimGroupMappingTable.scopeId,
                enabled: schema.scimGroupMappingTable.enabled,
              })
              .from(schema.scimGroupMappingTable)
              .innerJoin(
                schema.scimConnectionTable,
                eq(
                  schema.scimConnectionTable.identityConnectionId,
                  schema.scimGroupMappingTable.scimConnectionId,
                ),
              )
              .where(inArray(schema.scimGroupMappingTable.id, scimMappingIds))
          : [];
        const scimConnections = identityClosure.connections.length
          ? await tx
              .select({
                identityConnectionId:
                  schema.scimConnectionTable.identityConnectionId,
                enabled: schema.scimConnectionTable.enabled,
                allowedResources: schema.scimConnectionTable.allowedResources,
              })
              .from(schema.scimConnectionTable)
              .where(
                inArray(
                  schema.scimConnectionTable.identityConnectionId,
                  identityClosure.connections.map(
                    (connection) => connection.id,
                  ),
                ),
              )
          : [];
        const identityById = new Map(
          identities.map((identity) => [identity.id, identity]),
        );
        const personById = new Map(people.map((person) => [person.id, person]));
        const connectionById = new Map(
          identityClosure.connections.map((connection) => [
            connection.id,
            connection,
          ]),
        );
        const oidcById = new Map(
          oidcMappings.map((mapping) => [mapping.id, mapping]),
        );
        const scimById = new Map(
          scimMappings.map((mapping) => [mapping.id, mapping]),
        );
        const scimMemberByGrantId = new Map(
          scimMembers.map((member) => [member.membershipGrantId, member]),
        );
        const scimDirectoryMembers = new Set(
          identityClosure.scimDirectoryMembers
            .filter((member) => member.memberActive && member.groupActive)
            .map(
              (member) =>
                `${member.connectionId}\0${member.externalIdentityId}\0${member.externalGroupId}`,
            ),
        );
        const scimConnectionById = new Map(
          scimConnections.map((connection) => [
            connection.identityConnectionId,
            connection,
          ]),
        );
        for (const grant of roleGrants) {
          const connection = grant.identityConnectionId
            ? connectionById.get(grant.identityConnectionId)
            : undefined;
          const person = personById.get(grant.personId);
          const identity = grant.externalIdentityId
            ? identityById.get(grant.externalIdentityId)
            : undefined;
          let sourceMatches = Boolean(
            connection?.enabled &&
              person?.active &&
              identity?.active &&
              grant.scope === "workspace" &&
              grant.roleId === existing.id,
          );
          let sourceScope = grant.scope === "workspace" ? "workspace" : null;
          let sourceScopeId = grant.scopeId;
          if (sourceMatches && grant.sourceKind === "jit_default") {
            const policy = connection?.jitPolicy;
            const jit =
              policy && typeof policy === "object" && !Array.isArray(policy)
                ? (policy as Record<string, unknown>)
                : {};
            sourceMatches =
              jit.enabled === true &&
              jit.default_role_id === grant.roleId &&
              connection?.defaultWorkspaceId === grant.scopeId;
          } else if (sourceMatches && grant.sourceKind === "oidc_group") {
            const mapping = grant.oidcGroupMappingId
              ? oidcById.get(grant.oidcGroupMappingId)
              : undefined;
            sourceMatches = Boolean(
              mapping?.enabled &&
                mapping.roleId === grant.roleId &&
                mapping.identityConnectionId === grant.identityConnectionId &&
                mapping.scope === grant.scope &&
                mapping.scopeId === grant.scopeId,
            );
            sourceScope = mapping?.scope === "workspace" ? "workspace" : null;
            sourceScopeId = mapping?.scopeId ?? grant.scopeId;
          } else if (sourceMatches && grant.sourceKind === "scim_group") {
            const mapping = grant.scimGroupMappingId
              ? scimById.get(grant.scimGroupMappingId)
              : undefined;
            const scimConnection = grant.identityConnectionId
              ? scimConnectionById.get(grant.identityConnectionId)
              : undefined;
            const scimMember = scimMemberByGrantId.get(grant.id);
            sourceMatches = Boolean(
              mapping?.enabled &&
                mapping.roleId === grant.roleId &&
                mapping.identityConnectionId === grant.identityConnectionId &&
                mapping.scope === grant.scope &&
                mapping.scopeId === grant.scopeId &&
                scimMember?.revokedAt === null &&
                scimMember.scimGroupMappingId === mapping.id &&
                scimMember.externalIdentityId === grant.externalIdentityId &&
                Boolean(
                  grant.identityConnectionId &&
                    grant.externalIdentityId &&
                    scimDirectoryMembers.has(
                      `${grant.identityConnectionId}\0${grant.externalIdentityId}\0${mapping?.externalGroupId ?? ""}`,
                    ),
                ) &&
                scimConnection?.enabled &&
                scimConnection.allowedResources.includes("groups"),
            );
            sourceScope = mapping?.scope === "workspace" ? "workspace" : null;
            sourceScopeId = mapping?.scopeId ?? grant.scopeId;
          } else if (
            grant.sourceKind !== "jit_default" &&
            grant.sourceKind !== "oidc_group" &&
            grant.sourceKind !== "scim_group"
          ) {
            sourceMatches = false;
          }
          const roleValid =
            sourceMatches && sourceScope === "workspace" && connection
              ? await validateIdpMappingRole(tx, {
                  portalScope: connection.portalScope,
                  organisationId: connection.organisationId,
                  maxRoleRank: connection.maxRoleRank,
                  scope: "workspace",
                  scopeId: sourceScopeId,
                  roleId: grant.roleId,
                })
              : false;
          if (!roleValid) {
            invalidGrantIds.push(grant.id);
            if (grant.identityConnectionId) {
              invalidGrantCountByConnection.set(
                grant.identityConnectionId,
                (invalidGrantCountByConnection.get(
                  grant.identityConnectionId,
                ) ?? 0) + 1,
              );
            }
          }
        }
        if (invalidGrantIds.length) {
          await tx
            .update(schema.scimGroupMemberTable)
            .set({ revokedAt: now, membershipId: null })
            .where(
              inArray(
                schema.scimGroupMemberTable.membershipGrantId,
                invalidGrantIds,
              ),
            );
          await tx
            .update(schema.membershipGrantTable)
            .set({
              revokedAt: now,
              revocationReason: "mapping_changed",
              membershipId: null,
              updatedAt: now,
            })
            .where(inArray(schema.membershipGrantTable.id, invalidGrantIds));
        }
        await projectMembershipKeys(tx, identityClosure.projectionKeys);
        const roleSourceConnections = new Set(
          identityClosure.identityReferenceConnectionIds,
        );
        for (const connection of identityClosure.connections.filter((source) =>
          roleSourceConnections.has(source.id),
        )) {
          const evidence = await writeRoleChangeEvidence(tx, {
            actorId: caller?.actor.userId ?? "",
            connectionId: connection.id,
            roleId: existing.id,
            configVersion: connection.configVersion,
            changedFields: [
              ...(capabilitiesChanged ? ["capabilities"] : []),
              ...(rankChanged ? ["rank"] : []),
            ],
            retiredGrantCount:
              invalidGrantCountByConnection.get(connection.id) ?? 0,
          });
          identityAuditFailed ||= !evidence;
        }
      }

      await recordRoleServiceKeyAuthorityLoss(tx, serviceKeyAuthority);

      const holderCount = await countRoleHolders(
        tx,
        input.workspaceId,
        existing.key,
      );
      await appendRoleAudit(tx, {
        action: "role.updated",
        workspaceId: input.workspaceId,
        roleId: updated.id,
        roleName: updated.key,
        actor: caller?.actor ?? { userId: "", actorType: "person" },
        before: [...before],
        after: nextCapabilities,
        holderCount,
        ...(rankChanged
          ? { rank: { before: existing.rank, after: input.rank ?? null } }
          : {}),
      });

      return {
        kind: "updated" as const,
        role: toRoleView({ ...updated, holderCount }),
        identityAuditFailed,
      };
    }),
  );
  if (outcome.kind === "preview") return outcome.preview;
  if (outcome.identityAuditFailed) await reportIdentityAuditFailure();
  return outcome.role;
}

/* ------------------------------------------------------------------ *
 * Project-role details (rename / re-describe)
 * ------------------------------------------------------------------ */

export type UpdateProjectRoleInput = {
  workspaceId: string;
  roleId: string;
  name?: string | undefined;
  description?: string | null | undefined;
  expectedVersion?: string | undefined;
  caller: RoleCaller | null;
  /** Spends the step-up proof (`workspace_role_update`, which covers project scope too). */
  beforeWrite?: (tx: StepUpExecutor) => Promise<void>;
  dryRun?: boolean;
};

const comparableName = (name: string) =>
  name.normalize("NFKC").trim().toLowerCase();

/**
 * Renames or re-describes a project-scope role. Never touches the key, capabilities or rank, and
 * never a built-in project role (materialised or not). Every project role of the workspace is
 * locked in id order first, so two renames to the same name serialise and the loser sees the
 * winner's name. Name uniqueness is an application check under those locks (no DB constraint:
 * existing data could violate one).
 */
export async function updateProjectRoleDetails(
  input: UpdateProjectRoleInput,
): Promise<RoleView | RoleImpactPreview> {
  if (input.name === undefined && input.description === undefined) {
    throw new InvalidCapabilityError(["nothing to change"]);
  }
  const outcome = await withWorkspaceDeletionAccessLifecycle(
    input.workspaceId,
    async (tx) => {
      const rows = await lockProjectRoleRows(tx, input.workspaceId);
      const existing = rows.find((row) => row.id === input.roleId);
      if (!existing) throw new WorkspaceRoleNotFoundError(input.roleId);
      if (
        existing.isSystem ||
        !existing.isEditable ||
        isRosterRoleKey(existing.key)
      ) {
        throw new RoleNotEditableError(existing.key);
      }
      const summary = summariseProjectRoleHolds(
        await listProjectRoleHolds(tx, input.workspaceId, existing.id),
      );
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== String(existing.updatedAt.getTime())
      ) {
        throw new RoleChangedError(toRoleView({ ...existing, ...summary }));
      }
      // RL-4 on its own terms: workspace and project role keys share no space, so there is no
      // "own role" exemption here.
      if (existing.rank >= (input.caller?.rank ?? 0)) {
        throw new RoleRankError(
          "You cannot edit a role ranked at or above your own rank",
        );
      }
      const name = input.name?.trim();
      if (name !== undefined) {
        const taken = new Set([
          ...rows
            .filter((row) => row.id !== existing.id)
            .map((row) => comparableName(row.name)),
          ...Object.values(ROSTER_ROLE_DEFINITIONS).map((definition) =>
            comparableName(definition.name),
          ),
        ]);
        if (taken.has(comparableName(name))) throw new RoleNameTakenError(name);
      }
      if (input.dryRun) {
        // A rename changes no access, so a preview has nothing to count.
        return {
          kind: "preview" as const,
          preview: { affected: { people: 0, workItems: 0, projects: 0 } },
        };
      }

      await input.beforeWrite?.(tx);
      const updated = await updateRoleRow(tx, existing.id, {
        ...(name === undefined ? {} : { name }),
        ...(input.description === undefined
          ? {}
          : { description: input.description?.trim() || null }),
      });
      const capabilities = storedCapabilities(existing.capabilities);
      await appendRoleAudit(tx, {
        action: "role.updated",
        workspaceId: input.workspaceId,
        roleId: updated.id,
        roleName: updated.key,
        actor: input.caller?.actor ?? { userId: "", actorType: "person" },
        before: capabilities,
        after: capabilities,
        holderCount: summary.holderCount,
        scope: "project",
        name: { before: existing.name, after: updated.name },
        description: {
          before: existing.description,
          after: updated.description,
        },
      });
      return {
        kind: "updated" as const,
        role: toRoleView({ ...updated, ...summary }),
      };
    },
  );
  return outcome.kind === "preview" ? outcome.preview : outcome.role;
}

/** Fields a project-role PATCH may not carry: they would silently be ignored otherwise. */
export function assertProjectRoleDetailsOnly(body: {
  rank?: unknown;
  capabilities?: unknown;
  permission?: unknown;
}) {
  if (
    body.rank !== undefined ||
    body.capabilities !== undefined ||
    body.permission !== undefined
  ) {
    throw new ProjectRoleDetailsOnlyError();
  }
}

/* ------------------------------------------------------------------ *
 * Bulk reassignment (RL-8)
 * ------------------------------------------------------------------ */

export type ReassignInput = {
  workspaceId: string;
  fromRoleId: string;
  toRoleId: string;
  /** Restrict the move to these people; omitted moves every holder. */
  userIds?: readonly string[] | undefined;
  caller: RoleCaller | null;
};

export type ReassignResult = {
  fromRoleId: string;
  toRoleId: string;
  moved: number;
};

export async function reassignRoleHolders(
  input: ReassignInput,
): Promise<ReassignResult> {
  if (input.fromRoleId === input.toRoleId) {
    throw new RoleReassignError("Choose a different role to move people to");
  }
  const caller = input.caller;
  const callerRank = caller?.rank ?? 0;

  return withWorkspaceDeletionAccessLifecycle(input.workspaceId, async (tx) => {
    await lockWorkspaceRoleAssignment(tx, input.workspaceId);

    const from = await lockRoleRow(tx, input.workspaceId, input.fromRoleId);
    if (!from) throw new WorkspaceRoleNotFoundError(input.fromRoleId);
    const to = await lockRoleRow(tx, input.workspaceId, input.toRoleId);
    if (!to) throw new WorkspaceRoleNotFoundError(input.toRoleId);

    // Ownership moves only through the ownership-transfer endpoint, in either direction.
    if (from.key === "owner") throw new CannotChangeOwnerRoleHereError();
    if (to.key === "owner") {
      throw new RoleReassignError(
        "Ownership is granted only by the ownership-transfer endpoint",
      );
    }
    // Nobody moves people at or above their own rank, nor hands out such a role.
    if (from.rank >= callerRank || to.rank >= callerRank) {
      throw new RoleRankError(
        "You cannot move people from or to a role ranked at or above your own rank",
      );
    }

    // RL-3: rank is not authority; the role people are moved into may not carry a capability the
    // caller does not hold (an Admin clone sits at rank 30).
    const beyond = capabilitiesBeyond(
      [...expandedRoleCapabilities(storedCapabilities(to.capabilities))],
      caller?.capabilities ?? null,
    );
    if (beyond.length > 0) throw new InsufficientPermissionToGrantError(beyond);

    const userIds = await lockRoleHolderUserIds(
      tx,
      input.workspaceId,
      from.key,
      input.userIds ?? null,
    );
    if (userIds.length === 0) {
      return { fromRoleId: from.id, toRoleId: to.id, moved: 0 };
    }

    await lockPersonsInOrder(tx, userIds);
    const serviceKeyAuthority = await captureRoleServiceKeyAuthority(
      tx,
      input.workspaceId,
    );
    await setHolderRole(tx, input.workspaceId, userIds, to.key);
    for (const userId of userIds) {
      await syncWorkspaceAdminReach(tx, input.workspaceId, userId);
    }

    await recordRoleServiceKeyAuthorityLoss(tx, serviceKeyAuthority);

    // RL-7: moving people must not strand role management.
    await assertActiveRoleManagerRemains(tx, input.workspaceId, {
      kind: "current",
    });

    await appendAuditLog(tx, {
      actorId: caller?.actor.userId ?? null,
      actorType: caller?.actor.actorType ?? "person",
      apiKeyId: caller?.actor.apiKeyId ?? null,
      workspaceId: input.workspaceId,
      action: "membership.changed",
      entityType: "workspace_role",
      entityId: from.id,
      before: { role: from.key },
      after: {
        kind: "role_reassigned",
        from: from.key,
        to: to.key,
        moved: userIds.length,
      },
    });

    return { fromRoleId: from.id, toRoleId: to.id, moved: userIds.length };
  });
}
