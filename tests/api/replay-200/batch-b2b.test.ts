import { type Context, Hono, type MiddlewareHandler } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findPendingActionReplayRow: vi.fn(),
  requirePendingActionRequesterIdentity: vi.fn(),
  currentPendingActionProjectionForReplay: vi.fn(),
  revalidatePendingActionIdempotentReplay: vi.fn(
    async (_c: unknown, replay: Response) => replay,
  ),
  resolveApprovalIdentity: vi.fn(),
  loadApprovalTargetByApprovalId: vi.fn(),
  listApprovalRows: vi.fn(),
  hasWorkItemReach: vi.fn(),
  hasPortalApprovalDecideCapability: vi.fn(),
  customerPortalOnFor: vi.fn(),
  customerPortalScope: vi.fn(),
  resolveRequestIdentity: vi.fn(),
  listInstanceFeatures: vi.fn(),
  listWorkspaceFeatures: vi.fn(),
  listProjectFeatures: vi.fn(),
  requireActiveProject: vi.fn(),
  listTerminologyOverrides: vi.fn(),
  terminologyEtag: vi.fn(),
  portalForHost: vi.fn(),
  findProjectReplayRow: vi.fn(),
  findStakeholderReplayRow: vi.fn(),
  findDocumentLinkReplayRow: vi.fn(),
  findCustomerProjectAccessReplayRow: vi.fn(),
  findCustomerAccessTargetReplayRow: vi.fn(),
  findProjectMemberReplayPerson: vi.fn(),
  findProjectMemberAuditReplayEvidenceById: vi.fn(),
  findActiveDirectGrantForReplay: vi.fn(),
  listProjectScopeRoles: vi.fn(),
  loadProjectRoleCapabilities: vi.fn(),
  userIsActiveUnsuspended: vi.fn(),
  isWorkspaceMemberPerson: vi.fn(),
  resolveRosterActor: vi.fn(),
  assertCanManageProspectiveParent: vi.fn(),
  listProjectRoster: vi.fn(),
  listProjectStates: vi.fn(),
  readProjectSettingsInheritanceForReplay: vi.fn(),
  resolveCallerIdentity: vi.fn(),
  findWorkItemReplayRow: vi.fn(),
  findLiveWorkItemReplayRow: vi.fn(),
  findStateTemplateIdForReplay: vi.fn(),
  findWorkItemProjectReplayState: vi.fn(),
  findLatestTransitionReplayEvidence: vi.fn(),
  listWorkItemActorRoleIdsForReplay: vi.fn(),
  resolveWorkItemProjectAuthority: vi.fn(),
  resolveAssigneeEligibility: vi.fn(),
  dbSelect: vi.fn(),
  dbTransaction: vi.fn(),
  dbResults: [] as unknown[][],
  loadProjectAncestorIdsForRequest: vi.fn(),
  loadProjectOwnerTeamId: vi.fn(),
  loadProjectAncestorIdsFor: vi.fn(),
  loadProjectOwnerTeamIdFor: vi.fn(),
  projectReadDecision: vi.fn(),
  isCustomerPrincipal: vi.fn(),
  validateWorkspaceAccess: vi.fn(),
  workspaceMemberRoles: vi.fn(),
  callerReach: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: { select: mocks.dbSelect, transaction: mocks.dbTransaction },
  };
});
vi.mock("../../../apps/api/src/audit/audit-writer", () => ({
  appendAuditLog: vi.fn(async () => undefined),
}));
vi.mock("../../../apps/api/src/permissions/shadow-config", () => ({
  policyShadowEnabled: false,
}));
vi.mock("../../../apps/api/src/permissions/shadow-context", () => ({
  ensurePolicyRequestId: vi.fn(() => "policy-request-test"),
  markShadowLegacyAuthorizationUnknown: vi.fn(),
  setShadowLegacyAuthorization: vi.fn(),
  setStrictPolicyWitness: vi.fn(),
}));
vi.mock("../../../apps/api/src/project/hierarchy.repository", () => ({
  loadProjectAncestorIdsForRequest: mocks.loadProjectAncestorIdsForRequest,
  loadProjectOwnerTeamId: mocks.loadProjectOwnerTeamId,
  loadProjectAncestorIdsFor: mocks.loadProjectAncestorIdsFor,
  loadProjectOwnerTeamIdFor: mocks.loadProjectOwnerTeamIdFor,
}));
vi.mock("../../../apps/api/src/utils/is-customer-principal", () => ({
  isCustomerPrincipal: mocks.isCustomerPrincipal,
}));
vi.mock("../../../apps/api/src/utils/validate-workspace-access", () => ({
  validateWorkspaceAccess: mocks.validateWorkspaceAccess,
}));
vi.mock("../../../apps/api/src/utils/workspace-member-roles", () => ({
  anyRoleIsOwner: (roles: string[]) => roles.includes("owner"),
  isGenuineBuiltInRoleGrant: () => true,
  isUnambiguousMembership: (roles: string[]) => roles.length === 1,
  roleGrantsOwner: (role: string) => role.split(",").includes("owner"),
  workspaceMemberRoles: mocks.workspaceMemberRoles,
}));
vi.mock("../../../apps/api/src/utils/caller-reach", () => ({
  callerReach: mocks.callerReach,
}));
vi.mock("../../../apps/api/src/utils/workspace-access-middleware", () => ({
  workspaceAccess: {
    fromProject: () => async (c: Context, next: () => Promise<void>) => {
      c.set("workspaceId", workspaceId);
      c.set("workspaceIdSource", "row");
      c.set("projectId", c.req.param("projectId"));
      c.set("policyScopeResource", "project");
      await next();
    },
  },
}));

vi.mock("../../../apps/api/src/pending-action/replay.repository", () => ({
  findPendingActionReplayRow: mocks.findPendingActionReplayRow,
}));
vi.mock("../../../apps/api/src/pending-action/service", () => ({
  currentPendingActionProjectionForReplay:
    mocks.currentPendingActionProjectionForReplay,
  revalidatePendingActionIdempotentReplay:
    mocks.revalidatePendingActionIdempotentReplay,
  requirePendingActionRequesterIdentity:
    mocks.requirePendingActionRequesterIdentity,
}));
vi.mock("../../../apps/api/src/approval/repository", () => ({
  canWithdrawApproval: vi.fn(),
  hasApprovalCapability: vi.fn(),
  hasPortalApprovalDecideCapability: mocks.hasPortalApprovalDecideCapability,
  hasWorkItemReach: mocks.hasWorkItemReach,
  isCabTeamMember: vi.fn(),
  listApprovalRows: mocks.listApprovalRows,
  loadApprovalRequestFacts: vi.fn(),
  loadApprovalTargetByApprovalId: mocks.loadApprovalTargetByApprovalId,
  loadApprovalTargetByKey: vi.fn(),
  resolveApprovalFeatureFlag: vi.fn(),
  resolveApprovalIdentity: mocks.resolveApprovalIdentity,
  resolveApprovalIdentityIfActive: vi.fn(),
}));
vi.mock("../../../apps/api/src/feature-flag/enforce", () => ({
  customerPortalOnFor: mocks.customerPortalOnFor,
  customerPortalScope: mocks.customerPortalScope,
  invalidateFeatureFlagCache: vi.fn(),
}));
vi.mock("../../../apps/api/src/permissions/resolve-request-identity", () => ({
  resolveRequestIdentity: mocks.resolveRequestIdentity,
}));
vi.mock("../../../apps/api/src/permissions/enforcement-config", () => ({
  enforcedPolicySources: new Set(["apps/api/src/work-item/policy.ts"]),
}));
vi.mock("../../../apps/api/src/instance/require-instance-admin", () => ({
  requireCurrentInstanceAdmin: vi.fn(async () => undefined),
}));
vi.mock("../../../apps/api/src/feature-flag/repository", () => ({
  listInstanceFeatures: mocks.listInstanceFeatures,
  listProjectFeatures: mocks.listProjectFeatures,
  listWorkspaceFeatures: mocks.listWorkspaceFeatures,
}));
vi.mock("../../../apps/api/src/project/require-active-project", () => ({
  requireActiveProject: mocks.requireActiveProject,
  requireLiveProjectOnReplay:
    () => async (_c: Context, next: () => Promise<void>) =>
      await next(),
}));
vi.mock("../../../apps/api/src/terminology/service", () => ({
  listTerminologyOverrides: mocks.listTerminologyOverrides,
  terminologyEtag: mocks.terminologyEtag,
}));
vi.mock("../../../apps/api/src/auth", () => ({
  portalForHost: mocks.portalForHost,
}));
vi.mock("../../../apps/api/src/project/replay.repository", () => ({
  findProjectReplayRow: mocks.findProjectReplayRow,
  findStakeholderReplayRow: mocks.findStakeholderReplayRow,
  findDocumentLinkReplayRow: mocks.findDocumentLinkReplayRow,
  findCustomerProjectAccessReplayRow: mocks.findCustomerProjectAccessReplayRow,
  findCustomerAccessTargetReplayRow: mocks.findCustomerAccessTargetReplayRow,
  hasCustomerAccessAuditTombstone: vi.fn(),
  findProjectMemberAuditReplayEvidenceById:
    mocks.findProjectMemberAuditReplayEvidenceById,
  findProjectMemberReplayPerson: mocks.findProjectMemberReplayPerson,
  findActiveDirectGrantForReplay: mocks.findActiveDirectGrantForReplay,
}));
vi.mock("../../../apps/api/src/project/members/roster.repository", () => ({
  ROSTER_ROLE_DEFINITIONS: {
    "project-lead": { builtIn: "lead" },
    "project-member": { builtIn: "member" },
    "project-viewer": { builtIn: "viewer" },
  },
  isWorkspaceMemberPerson: mocks.isWorkspaceMemberPerson,
  listProjectScopeRoles: mocks.listProjectScopeRoles,
  loadProjectRoleCapabilities: mocks.loadProjectRoleCapabilities,
  userIsActiveUnsuspended: mocks.userIsActiveUnsuspended,
}));
vi.mock("../../../apps/api/src/project/members/actor", () => ({
  assertCanManageProspectiveParent: mocks.assertCanManageProspectiveParent,
  resolveRosterActor: mocks.resolveRosterActor,
}));
vi.mock("../../../apps/api/src/project/members/service", () => ({
  listProjectRoster: mocks.listProjectRoster,
}));
vi.mock(
  "../../../apps/api/src/project/controllers/list-project-states",
  () => ({ default: mocks.listProjectStates }),
);
vi.mock(
  "../../../apps/api/src/project/settings-inheritance",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/project/settings-inheritance")
      >();
    return {
      ...actual,
      readProjectSettingsInheritanceForReplay:
        mocks.readProjectSettingsInheritanceForReplay,
    };
  },
);
vi.mock("../../../apps/api/src/utils/has-project-reach", () => ({
  projectCapabilityRefused: (
    decision: { capable: boolean; ownerCapable: boolean },
    options: {
      deferCapability?: boolean;
      deferApiKeyCapability?: boolean;
      isApiKey: boolean;
    },
  ) => {
    if (options.deferCapability === true) return false;
    if (options.isApiKey && options.deferApiKeyCapability === true)
      return !decision.ownerCapable;
    return !decision.capable;
  },
  projectReadDecision: mocks.projectReadDecision,
  resolveCallerIdentity: mocks.resolveCallerIdentity,
}));
vi.mock("../../../apps/api/src/work-item/replay.repository", () => ({
  findWorkItemReplayRow: mocks.findWorkItemReplayRow,
  findLiveWorkItemReplayRow: mocks.findLiveWorkItemReplayRow,
  findStateTemplateIdForReplay: mocks.findStateTemplateIdForReplay,
  findWorkItemProjectReplayState: mocks.findWorkItemProjectReplayState,
  findLatestTransitionReplayEvidence: mocks.findLatestTransitionReplayEvidence,
  listWorkItemActorRoleIdsForReplay: mocks.listWorkItemActorRoleIdsForReplay,
}));
vi.mock("../../../apps/api/src/work-item/project-authority", () => ({
  resolveWorkItemProjectAuthority: mocks.resolveWorkItemProjectAuthority,
}));
vi.mock("../../../apps/api/src/work-item/assignee-eligibility", () => ({
  resolveAssigneeEligibility: mocks.resolveAssigneeEligibility,
}));

import { revalidateDecidePortalApprovalReplay } from "../../../apps/api/src/approval/replay";
import { schema } from "../../../apps/api/src/database";
import {
  instanceFeatureReceiptMatches,
  revalidateInstanceFeaturesReplay,
  revalidateProjectFeaturesReplay,
  revalidateWorkspaceFeaturesReplay,
} from "../../../apps/api/src/feature-flag/replay";
import {
  createMemoryIdempotencyStore,
  idempotencyKeyMiddleware,
  takeIdempotentReplay,
} from "../../../apps/api/src/middleware/idempotency";
import { revalidateParked200Replay } from "../../../apps/api/src/middleware/replay-revalidation";
import {
  revalidateApprovePendingActionReplay,
  revalidateCancelPendingActionReplay,
  revalidateDenyPendingActionReplay,
} from "../../../apps/api/src/pending-action/replay";
import { installStrictPolicyRegistration } from "../../../apps/api/src/permissions/strict-route-registration";
import {
  revalidateAddProjectMemberReplay,
  revalidateAddStakeholderReplay,
  revalidateArchiveProjectReplay,
  revalidateArchiveProjectStateReplay,
  revalidateCreateProjectStateReplay,
  revalidateGrantProjectCustomerReplay,
  revalidateJoinProjectReplay,
  revalidateProjectOwnershipReplay,
  revalidateProjectStateSetReplay,
  revalidateRemoveProjectMemberReplay,
  revalidateRestoreProjectReplay,
  revalidateRevokeProjectCustomerReplay,
  revalidateStandDownStakeholderReplay,
  revalidateUnarchiveProjectReplay,
  revalidateUpdateDocumentLinkReplay,
  revalidateUpdateProjectMemberReplay,
  revalidateUpdateProjectStateReplay,
  revalidateUpdateStakeholderReplay,
} from "../../../apps/api/src/project/replay";
import { projectSettingsInheritanceApi } from "../../../apps/api/src/project/settings-inheritance";
import { revalidateWorkspaceTerminologyReplay } from "../../../apps/api/src/terminology/replay";
import { requireWorkspaceCapability } from "../../../apps/api/src/utils/require-workspace-capability";
import {
  revalidateArchiveWorkItemReplay,
  revalidateAssignWorkItemReplay,
  revalidateRestoreWorkItemReplay,
  revalidateSetWorkItemParentReplay,
  revalidateTransitionWorkItemReplay,
} from "../../../apps/api/src/work-item/replay";
import { requireDeletedWorkItemReach } from "../../../apps/api/src/work-item/require-deleted-work-item-reach";
import { requireWorkItemReach } from "../../../apps/api/src/work-item/require-work-item-reach";

const at = "2026-02-03T04:05:06.000Z";
const date = new Date(at);
const workspaceId = "ws-1";
const projectId = "project-1";
const CANNOT_GRANT_TO_SELF =
  "cannot_grant_to_self: you cannot add yourself or change your own role on a project roster";

function replayContext(input: {
  body?: unknown;
  malformedBody?: boolean;
  receipt?: unknown;
  receiptRaw?: string;
  params?: Record<string, string>;
  variables?: Record<string, unknown>;
  headers?: Record<string, string>;
  status?: number;
}): Context {
  const response = new Response(
    input.receiptRaw ?? JSON.stringify(input.receipt),
    {
      status: input.status ?? 200,
      headers: {
        "content-type": "application/json",
        "idempotent-replayed": "true",
      },
    },
  );
  return {
    res: response,
    req: {
      json: vi.fn(async () => {
        if (input.malformedBody) throw new SyntaxError("Unexpected token");
        return input.body ?? {};
      }),
      param: vi.fn((key: string) => input.params?.[key]),
      header: vi.fn(
        (key: string) =>
          input.headers?.[key.toLowerCase()] ??
          (key.toLowerCase() === "content-type"
            ? "application/json"
            : key.toLowerCase() === "host"
              ? "agent.test"
              : undefined),
      ),
    },
    get: vi.fn((key: string) => input.variables?.[key]),
    header(name: string, value?: string) {
      if (value === undefined) response.headers.delete(name);
      else response.headers.set(name, value);
    },
  } as unknown as Context;
}

async function run(middleware: MiddlewareHandler, c: Context) {
  await middleware(c, async () => {});
}

async function expect409(promise: Promise<unknown>, message: string) {
  await expect(promise).rejects.toMatchObject({ status: 409, message });
}

function projectReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: projectId,
    workspaceId,
    slug: "SUP",
    icon: null,
    name: "Support",
    description: null,
    defaultCommentVisibility: "internal",
    defaultBillable: false,
    kind: "project",
    health: null,
    supportLevel: null,
    serviceCalendarId: null,
    slaPolicyId: null,
    slaPolicyMode: "inherit",
    serviceCalendarMode: "inherit",
    stateSetMode: "inherit",
    projectSettingsVersion: 1,
    parentId: null,
    ownerTeamId: null,
    managerId: null,
    startDate: null,
    endDate: null,
    defaultAssigneeId: null,
    organisationId: "org-1",
    createdBy: null,
    createdAt: at,
    archivedAt: null,
    archiveVersion: 0,
    organisationDeletionOperationId: null,
    deletedAt: null,
    purgeAfter: null,
    position: 0,
    lastTaskNumber: 4,
    status: "active",
    objective: null,
    inScope: null,
    outOfScope: null,
    successCriteria: null,
    statusNote: null,
    statusNoteAt: null,
    ...overrides,
  };
}

function stakeholderReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: "stakeholder-1",
    projectId,
    personId: "person-target",
    role: "Sponsor",
    escalationOrder: 1,
    escalationWaitMinutes: 0,
    active: true,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function documentLinkReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: "doc-1",
    projectId,
    url: "https://example.test/contract",
    title: "Contract",
    kind: "contract",
    description: null,
    customerVisible: false,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function stateReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: "state-1",
    stateTemplateId: "template-1",
    name: "Triage",
    group: "unstarted",
    position: 0,
    isDefault: true,
    ...overrides,
  };
}

function rosterEntry(overrides: Record<string, unknown> = {}) {
  return {
    personId: "person-target",
    displayName: "Target",
    active: true,
    jobTitle: null,
    roleId: "role-1",
    roleKey: "project-member",
    roleName: "Member",
    roleRank: 10,
    membershipId: "membership-1",
    source: "direct",
    inheritedFrom: null,
    overridesInherited: null,
    managedExternally: false,
    removable: true,
    ...overrides,
  };
}

function memberReceipt(overrides: Record<string, unknown> = {}) {
  return {
    __kind: "project_member_replay",
    projectId,
    personId: "person-target",
    action: "added",
    outcome: "changed",
    auditId: "audit-add",
    ...overrides,
  };
}

function memberAuditEvidence(overrides: Record<string, unknown> = {}) {
  return {
    id: "audit-add",
    actorId: "user-1",
    actorType: "person",
    change: "added",
    beforeRole: null,
    afterRole: "project-member",
    granted: "true",
    ...overrides,
  };
}

function mockMemberAuditEvidence(rows: Array<Record<string, unknown>>) {
  mocks.findProjectMemberAuditReplayEvidenceById.mockImplementation(
    async ({ auditId }: { auditId: string }) =>
      rows.find((row) => row.id === auditId),
  );
}

function inheritanceReceipt() {
  const setting = {
    mode: "inherit",
    overrideId: null,
    effectiveId: null,
    effectiveName: null,
    source: "none",
  };
  return {
    projectId,
    workspaceId,
    projectVersion: 2,
    workspaceVersion: 3,
    slaPolicy: setting,
    serviceCalendar: setting,
    states: {
      mode: "inherit",
      activeTemplateIds: ["template-1"],
      workspaceTemplateIds: ["template-1"],
    },
  };
}

function workItemReceipt(overrides: Record<string, unknown> = {}) {
  return {
    id: "wi-1",
    projectId,
    workspaceId,
    typeId: "type-1",
    number: 7,
    key: "SUP-7",
    title: "Item",
    description: null,
    stateId: "state-1",
    priority: null,
    assigneeId: null,
    requesterId: null,
    parentId: null,
    serviceId: null,
    cycleId: null,
    moduleId: null,
    estimatePointId: null,
    slaStartedAt: null,
    slaPolicyVersionId: null,
    firstResponseAt: null,
    resolvedAt: null,
    position: "1",
    customerVisibility: "private",
    startDate: null,
    dueDate: null,
    archivedAt: null,
    deletedAt: null,
    version: 2,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function liveWorkItem(overrides: Record<string, unknown> = {}) {
  const receipt = workItemReceipt(overrides);
  const timestamp = (value: unknown) =>
    typeof value === "string" ? new Date(value) : value;
  return {
    ...receipt,
    slaStartedAt: timestamp(receipt.slaStartedAt),
    firstResponseAt: timestamp(receipt.firstResponseAt),
    resolvedAt: timestamp(receipt.resolvedAt),
    startDate: timestamp(receipt.startDate),
    dueDate: timestamp(receipt.dueDate),
    archivedAt: timestamp(receipt.archivedAt),
    deletedAt: timestamp(receipt.deletedAt),
    createdAt: date,
    updatedAt: date,
  };
}

function workItemContext(
  body: unknown,
  variables: Record<string, unknown> = {},
) {
  return replayContext({
    body,
    params: { key: "SUP-7" },
    variables: {
      workspaceId,
      userId: "user-1",
      workItemId: "wi-1",
      projectId,
      ...variables,
    },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requirePendingActionRequesterIdentity.mockResolvedValue("person-1");
  mocks.currentPendingActionProjectionForReplay.mockResolvedValue({
    action: "delete",
    targetType: "work_item",
    targetIds: ["SUP-7"],
    summary: {},
    approvalSupported: true,
    stepUpRequired: false,
  });
  mocks.requireActiveProject.mockResolvedValue(undefined);
  mocks.portalForHost.mockReturnValue("agent");
  mocks.terminologyEtag.mockReturnValue("etag-1");
  mocks.resolveRequestIdentity.mockImplementation(
    async (input?: {
      userId?: string;
      apiKey?: { permissions?: Record<string, string[]> | null } | null;
    }) => {
      const apiKey = input?.apiKey;
      const keyCapabilities = apiKey
        ? Object.entries(apiKey.permissions ?? {}).flatMap(
            ([resource, actions]) =>
              actions.map((action) => `${resource}:${action}`),
          )
        : undefined;
      return {
        personId: "person-1",
        userId: input?.userId || "user-1",
        side: "staff",
        credential: apiKey ? "api_key" : "session",
        reach: { kind: "all" },
        ...(keyCapabilities !== undefined ? { keyCapabilities } : {}),
        authority: [
          {
            scope: "workspace",
            scopeId: workspaceId,
            roleKey: "owner",
            rank: 100,
            capabilities: ["work_item:update"],
          },
        ],
      };
    },
  );
  mocks.findProjectMemberReplayPerson.mockResolvedValue({
    id: "person-target",
    userId: "user-target",
    side: "staff",
    active: true,
    organisationId: "org-1",
  });
  mocks.userIsActiveUnsuspended.mockResolvedValue(true);
  mocks.isWorkspaceMemberPerson.mockResolvedValue(true);
  mocks.listProjectScopeRoles.mockResolvedValue([
    {
      roleId: "role-member",
      roleKey: "project-member",
      roleName: "Member",
      roleRank: 10,
      isSystem: true,
      description: null,
    },
    {
      roleId: "role-lead",
      roleKey: "project-lead",
      roleName: "Lead",
      roleRank: 30,
      isSystem: true,
      description: null,
    },
  ]);
  mocks.loadProjectRoleCapabilities.mockResolvedValue(
    new Set(["project:manage_members"]),
  );
  mockMemberAuditEvidence([memberAuditEvidence()]);
  mocks.findActiveDirectGrantForReplay.mockResolvedValue({ id: "grant-1" });
  mocks.findWorkItemProjectReplayState.mockResolvedValue({
    archivedAt: null,
    deletedAt: null,
  });
  mocks.findLatestTransitionReplayEvidence.mockResolvedValue({
    transitionId: "transition-1",
    workflowVersionId: "workflow-version-1",
    newStateId: "state-1",
    edgeRoleId: null,
    edgeToStateTemplateId: "template-1",
  });
  mocks.listWorkItemActorRoleIdsForReplay.mockResolvedValue([]);
  mocks.dbResults.length = 0;
  mocks.dbSelect.mockImplementation(() => ({
    from: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      chain.innerJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => ({
        limit: vi.fn(async () => mocks.dbResults.shift() ?? []),
      }));
      chain.limit = vi.fn(async () => mocks.dbResults.shift() ?? []);
      return chain;
    }),
  }));
  mocks.loadProjectAncestorIdsForRequest.mockResolvedValue([]);
  mocks.loadProjectOwnerTeamId.mockResolvedValue(null);
  mocks.loadProjectAncestorIdsFor.mockResolvedValue([]);
  mocks.loadProjectOwnerTeamIdFor.mockResolvedValue(null);
  mocks.projectReadDecision.mockResolvedValue({
    reachable: true,
    capable: true,
    ownerCapable: true,
  });
  mocks.isCustomerPrincipal.mockResolvedValue(false);
  mocks.validateWorkspaceAccess.mockResolvedValue(undefined);
  mocks.workspaceMemberRoles.mockResolvedValue(["owner"]);
  mocks.callerReach.mockResolvedValue({
    reaches: vi.fn(() => true),
    reachableProjectIds: vi.fn(() => null),
  });
  mocks.resolveRosterActor.mockResolvedValue({
    personId: "person-caller",
    rank: 50,
    actorId: "user-1",
    actorType: "person",
    held: new Set(["project:manage_members"]),
    canManageMembers: true,
    credential: "session",
    eligibleSelfWorkspaceRole: true,
    workspaceSelfHeld: new Set(["project:manage_members"]),
    workspaceSelfRank: 50,
  });
  mocks.resolveCallerIdentity.mockResolvedValue({
    credential: "session",
    side: "staff",
    personId: "person-caller",
    authority: [{ scope: "workspace", scopeId: workspaceId, roleKey: "owner" }],
  });
});

describe("portal approval decide replay", () => {
  const receipt = {
    id: "approval-1",
    workItemId: "wi-1",
    workItemKey: "SUP-7",
    workItemTitle: "Item",
    transitionId: "transition-1",
    kind: "customer",
    state: "approved",
    requester: { id: "person-requester", displayName: null },
    approver: { id: "person-approver", displayName: null },
    createdAt: at,
    expiresAt: "2026-03-01T00:00:00.000Z",
    decidedAt: at,
    decisionNote: null,
    approverReachLost: false,
    canWithdraw: false,
  };
  const row = {
    id: receipt.id,
    workItemId: receipt.workItemId,
    transitionId: receipt.transitionId,
    kind: "customer",
    requesterId: "person-requester",
    approverId: "person-approver",
    state: "approved",
    createdAt: date,
    expiresAt: new Date("2026-03-01T00:00:00.000Z"),
    decidedAt: date,
    decisionNote: null,
  };
  const target = {
    workItemId: "wi-1",
    workspaceId,
    projectId,
  };

  function setup() {
    mocks.resolveApprovalIdentity.mockResolvedValue({
      personId: "person-approver",
      side: "customer",
    });
    mocks.loadApprovalTargetByApprovalId.mockResolvedValue(target);
    mocks.customerPortalScope.mockResolvedValue({});
    mocks.customerPortalOnFor.mockReturnValue(true);
    mocks.hasWorkItemReach.mockResolvedValue(true);
    mocks.listApprovalRows.mockResolvedValue([row]);
    mocks.hasPortalApprovalDecideCapability.mockReturnValue(true);
  }

  function approvalContext() {
    return replayContext({
      body: { action: "approve" },
      params: { id: "approval-1" },
      variables: { userId: "user-1", session: null },
    });
  }

  it("accepts an exact persisted customer decision", async () => {
    setup();
    await expect(
      revalidateDecidePortalApprovalReplay(approvalContext(), receipt),
    ).resolves.toBeUndefined();
  });

  it("keeps lost reach as 403 and malformed receipts as unavailable", async () => {
    setup();
    mocks.hasWorkItemReach.mockResolvedValue(false);
    await expect(
      revalidateDecidePortalApprovalReplay(approvalContext(), receipt),
    ).rejects.toMatchObject({ status: 403 });

    setup();
    await expect409(
      revalidateDecidePortalApprovalReplay(approvalContext(), {
        ...receipt,
        extra: true,
      }),
      "approval_replay_result_unavailable",
    );
  });
});

describe("pending-action decision replays", () => {
  function pendingRow(state: string) {
    return {
      id: "pa-1",
      requestedByPersonId: "person-1",
      origin: "web",
      confirmationRequired: "click",
      state,
      createdAt: date,
      expiresAt: date,
      decidedByPersonId: "person-1",
      decisionSessionId: "session-1",
      decidedAt: date,
      executedAt: state === "executed" ? date : null,
      payloadSummary: {
        result: { succeeded: [], failed: [] },
      },
    };
  }
  const decisionReceipt = {
    id: "pa-1",
    action: "delete",
    origin: "web",
    targetType: "work_item",
    targetIds: ["SUP-7"],
    summary: {},
    confirmation: "click",
    approvalSupported: true,
    stepUpRequired: false,
    state: "denied",
    createdAt: at,
    expiresAt: at,
  };
  const variables = {
    userId: "user-1",
    session: { id: "session-1", impersonatedBy: null },
  };

  it("accepts exact approve, deny and cancel terminal rows without re-consuming proof", async () => {
    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("executed"));
    await run(
      revalidateApprovePendingActionReplay,
      replayContext({
        receipt: {
          id: "pa-1",
          state: "executed",
          result: { succeeded: [], failed: [] },
        },
        params: { id: "pa-1" },
        variables,
      }),
    );

    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("denied"));
    await run(
      revalidateDenyPendingActionReplay,
      replayContext({
        receipt: decisionReceipt,
        params: { id: "pa-1" },
        variables,
      }),
    );

    mocks.findPendingActionReplayRow.mockResolvedValue({
      ...pendingRow("cancelled"),
      decisionSessionId: null,
    });
    await run(
      revalidateCancelPendingActionReplay,
      replayContext({
        receipt: { ...decisionReceipt, state: "cancelled" },
        params: { id: "pa-1" },
        variables: { userId: "user-1", session: null },
      }),
    );
    expect(mocks.requirePendingActionRequesterIdentity).toHaveBeenCalledTimes(
      3,
    );
  });

  it("keeps approve/deny session-only and rejects terminal drift", async () => {
    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("executed"));
    const apiKeyContext = replayContext({
      receipt: { id: "pa-1", state: "executed" },
      params: { id: "pa-1" },
      variables: { userId: "user-1", apiKey: { id: "key-1" }, session: null },
    });
    await expect(
      run(revalidateApprovePendingActionReplay, apiKeyContext),
    ).rejects.toMatchObject({ status: 403, message: "session_required" });
    expect(apiKeyContext.res.headers.has("idempotent-replayed")).toBe(false);

    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("executed"));
    await run(
      revalidateApprovePendingActionReplay,
      replayContext({
        receipt: { id: "pa-1", state: "executed" },
        params: { id: "pa-1" },
        variables: {
          userId: "user-1",
          session: { id: "new-session-after-relogin", impersonatedBy: null },
        },
      }),
    );

    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("cancelled"));
    await expect409(
      run(
        revalidateDenyPendingActionReplay,
        replayContext({
          receipt: decisionReceipt,
          params: { id: "pa-1" },
          variables,
        }),
      ),
      "pending_action_replay_result_unavailable",
    );
  });

  it("fails closed when the live decision projection is redacted or unavailable", async () => {
    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("denied"));
    mocks.currentPendingActionProjectionForReplay.mockResolvedValue(null);
    await expect409(
      run(
        revalidateDenyPendingActionReplay,
        replayContext({
          receipt: decisionReceipt,
          params: { id: "pa-1" },
          variables,
        }),
      ),
      "pending_action_replay_result_unavailable",
    );

    const redacted = {
      targetIds: [],
      summary: { redacted: true, targetCount: 1 },
    };
    mocks.currentPendingActionProjectionForReplay.mockResolvedValue({
      action: "delete",
      targetType: "work_item",
      ...redacted,
      approvalSupported: false,
      stepUpRequired: false,
    });
    await expect409(
      run(
        revalidateDenyPendingActionReplay,
        replayContext({
          receipt: decisionReceipt,
          params: { id: "pa-1" },
          variables,
        }),
      ),
      "pending_action_replay_result_unavailable",
    );

    await run(
      revalidateDenyPendingActionReplay,
      replayContext({
        receipt: {
          ...decisionReceipt,
          ...redacted,
          approvalSupported: false,
        },
        params: { id: "pa-1" },
        variables,
      }),
    );
  });

  it("preserves a recorded expired decision outcome", async () => {
    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("expired"));
    await run(
      revalidateDenyPendingActionReplay,
      replayContext({
        receipt: { ...decisionReceipt, state: "expired" },
        params: { id: "pa-1" },
        variables,
      }),
    );
  });

  it("strictly validates approval result shape and payload-summary evidence", async () => {
    mocks.findPendingActionReplayRow.mockResolvedValue(pendingRow("executed"));
    const contextWith = (result: unknown) =>
      replayContext({
        receipt: { id: "pa-1", state: "executed", result },
        params: { id: "pa-1" },
        variables,
      });
    await run(
      revalidateApprovePendingActionReplay,
      contextWith({ succeeded: [], failed: [] }),
    );
    await expect409(
      run(
        revalidateApprovePendingActionReplay,
        contextWith({ succeeded: ["SUP-1", 2], failed: [] }),
      ),
      "pending_action_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateApprovePendingActionReplay,
        contextWith({
          succeeded: [],
          failed: [{ id: "SUP-1", reason: "denied", extra: true }],
        }),
      ),
      "pending_action_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateApprovePendingActionReplay,
        contextWith({ succeeded: ["SUP-1"], failed: [] }),
      ),
      "pending_action_replay_result_unavailable",
    );
  });
});

describe("feature-flag and terminology replays", () => {
  const feature = {
    key: "feature.cycles",
    enabled: true,
    source: "workspace",
    locked: false,
    defaultEnabled: false,
    version: 2,
    updatedAt: null,
    updatedBy: null,
    override: true,
    inherited: { enabled: false, source: "default" },
  };
  const featureBody = {
    changes: [{ key: "feature.cycles", enabled: true }],
  };

  it("accepts exact workspace and project feature states", async () => {
    mocks.listWorkspaceFeatures.mockResolvedValue([feature]);
    await run(
      revalidateWorkspaceFeaturesReplay,
      replayContext({
        body: featureBody,
        receipt: { features: [feature] },
        params: { workspaceId },
        variables: { userId: "user-1", session: null },
      }),
    );

    const projectFeature = {
      ...feature,
      source: "project",
      inherited: { enabled: true, source: "workspace" },
    };
    mocks.listProjectFeatures.mockResolvedValue([projectFeature]);
    await run(
      revalidateProjectFeaturesReplay,
      replayContext({
        body: featureBody,
        receipt: { features: [projectFeature] },
        params: { projectId },
        variables: { userId: "user-1", session: null, workspaceId },
      }),
    );
    expect(mocks.requireActiveProject).toHaveBeenCalledWith(
      projectId,
      workspaceId,
    );
  });

  it("rejects extra-key and drifted feature receipts", async () => {
    mocks.listWorkspaceFeatures.mockResolvedValue([feature]);
    await expect409(
      run(
        revalidateWorkspaceFeaturesReplay,
        replayContext({
          body: featureBody,
          receipt: { features: [{ ...feature, extra: true }] },
          params: { workspaceId },
          variables: { userId: "user-1", session: null },
        }),
      ),
      "features_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateWorkspaceFeaturesReplay,
        replayContext({
          body: featureBody,
          receipt: { features: [{ ...feature, enabled: false }] },
          params: { workspaceId },
          variables: { userId: "user-1", session: null },
        }),
      ),
      "features_replay_result_unavailable",
    );
  });

  it("accepts exact workspace terminology and rejects live drift", async () => {
    const override = {
      scope: "workspace",
      workspaceId,
      audience: "agent",
      termKey: "work_item",
      locale: "en-US",
      forms: { singular: "Ticket" },
    };
    const body = {
      expectedEtag: "old",
      override: {
        audience: "agent",
        termKey: "work_item",
        locale: "en-US",
        forms: { singular: "Ticket" },
      },
    };
    mocks.listTerminologyOverrides.mockResolvedValue([override]);
    const receipt = { overrides: [override], etag: "etag-1" };
    await run(
      revalidateWorkspaceTerminologyReplay,
      replayContext({
        body,
        receipt,
        params: { workspaceId },
        variables: { userId: "user-1" },
      }),
    );

    mocks.listTerminologyOverrides.mockResolvedValue([
      { ...override, forms: { singular: "Case" } },
    ]);
    await expect409(
      run(
        revalidateWorkspaceTerminologyReplay,
        replayContext({
          body,
          receipt,
          params: { workspaceId },
          variables: { userId: "user-1" },
        }),
      ),
      "terminology_replay_result_unavailable",
    );
  });

  it("accepts either requested value for a duplicate-key feature batch", async () => {
    mocks.listWorkspaceFeatures.mockResolvedValue([feature]);
    await run(
      revalidateWorkspaceFeaturesReplay,
      replayContext({
        body: {
          changes: [
            { key: "feature.cycles", enabled: true },
            { key: "feature.cycles", enabled: false },
          ],
        },
        receipt: { features: [feature] },
        params: { workspaceId },
        variables: { userId: "user-1", session: null },
      }),
    );
  });

  it("accepts complementary partial instance duplicate entries in either order", () => {
    const instanceFeature = {
      key: "feature.cycles",
      enabled: true,
      source: "instance" as const,
      locked: true,
      defaultEnabled: false,
      version: 2,
      updatedAt: null,
      updatedBy: null,
    };
    const receipt = { features: [instanceFeature] };
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: true },
            { key: "feature.cycles", locked: true },
          ],
        },
        receipt,
      ),
    ).toBe(true);
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", locked: true },
            { key: "feature.cycles", enabled: true },
          ],
        },
        receipt,
      ),
    ).toBe(true);
  });

  it("rejects instance duplicate entries with inconsistent versions or impossible outcomes", () => {
    const instanceFeature = {
      key: "feature.cycles",
      enabled: true,
      source: "instance" as const,
      locked: true,
      defaultEnabled: false,
      version: 2,
      updatedAt: null,
      updatedBy: null,
    };
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: true, expectedVersion: 0 },
            { key: "feature.cycles", locked: true, expectedVersion: 1 },
          ],
        },
        { features: [instanceFeature] },
      ),
    ).toBe(false);
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: true },
            { key: "feature.cycles", locked: true },
          ],
        },
        {
          features: [{ ...instanceFeature, enabled: false, locked: false }],
        },
      ),
    ).toBe(false);
  });

  it("honours attainable versions and persisted source for instance feature receipts", async () => {
    const instanceFeature = {
      key: "feature.cycles",
      enabled: false,
      source: "instance" as const,
      locked: false,
      defaultEnabled: false,
      version: 1,
      updatedAt: null,
      updatedBy: null,
    };
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: false, expectedVersion: 0 },
          ],
        },
        { features: [instanceFeature] },
      ),
    ).toBe(true);
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: false, expectedVersion: 0 },
          ],
        },
        {
          features: [{ ...instanceFeature, source: "default", version: 0 }],
        },
      ),
    ).toBe(false);
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: false, expectedVersion: 0 },
          ],
        },
        { features: [{ ...instanceFeature, version: 2 }] },
      ),
    ).toBe(false);
    expect(
      instanceFeatureReceiptMatches(
        {
          changes: [
            { key: "feature.cycles", enabled: false, expectedVersion: 2 },
          ],
        },
        { features: [instanceFeature] },
      ),
    ).toBe(false);

    const singleEntryBody = {
      changes: [
        {
          key: "feature.cycles" as const,
          enabled: false,
          expectedVersion: 1,
        },
      ],
    };
    expect(
      instanceFeatureReceiptMatches(singleEntryBody, {
        features: [{ ...instanceFeature, version: 1 }],
      }),
    ).toBe(true);
    expect(
      instanceFeatureReceiptMatches(singleEntryBody, {
        features: [{ ...instanceFeature, version: 2 }],
      }),
    ).toBe(true);
    const superseded = { ...instanceFeature, version: 3 };
    expect(
      instanceFeatureReceiptMatches(singleEntryBody, {
        features: [superseded],
      }),
    ).toBe(false);
    mocks.listInstanceFeatures.mockResolvedValue([superseded]);
    await expect409(
      run(
        revalidateInstanceFeaturesReplay,
        replayContext({
          body: singleEntryBody,
          receipt: { features: [superseded] },
          variables: { userId: "user-1", session: null },
        }),
      ),
      "instance_features_replay_result_unavailable",
    );
  });

  it("compares workspace terminology overrides independently of database row order", async () => {
    const first = {
      scope: "workspace",
      workspaceId,
      audience: "agent",
      termKey: "work_item",
      locale: "en-US",
      forms: { singular: "Ticket" },
    };
    const second = {
      scope: "workspace",
      workspaceId,
      audience: "customer",
      termKey: "project",
      locale: "fr-FR",
      forms: { singular: "Project" },
    };
    const body = {
      expectedEtag: "old",
      override: {
        audience: "agent",
        termKey: "work_item",
        locale: "en-US",
        forms: { singular: "Ticket" },
      },
    };
    mocks.listTerminologyOverrides.mockResolvedValue([second, first]);
    await run(
      revalidateWorkspaceTerminologyReplay,
      replayContext({
        body,
        receipt: { overrides: [first, second], etag: "etag-1" },
        params: { workspaceId },
        variables: { userId: "user-1" },
      }),
    );
  });
});

describe("project lifecycle and ownership replays", () => {
  it("accepts exact archive, unarchive and restore rows", async () => {
    const cases = [
      [revalidateArchiveProjectReplay, projectReceipt({ archivedAt: at })],
      [revalidateUnarchiveProjectReplay, projectReceipt()],
      [revalidateRestoreProjectReplay, projectReceipt()],
    ] as const;
    for (const [middleware, receipt] of cases) {
      mocks.findProjectReplayRow.mockResolvedValue(receipt);
      await run(
        middleware,
        replayContext({
          receipt,
          params: { id: projectId },
          variables: { workspaceId },
        }),
      );
    }
    expect(mocks.findProjectReplayRow).toHaveBeenCalledTimes(3);
  });

  it("rejects lifecycle row drift and wrong replay status", async () => {
    const receipt = projectReceipt({ archivedAt: at });
    mocks.findProjectReplayRow.mockResolvedValue({
      ...receipt,
      archivedAt: null,
    });
    await expect409(
      run(
        revalidateArchiveProjectReplay,
        replayContext({
          receipt,
          params: { id: projectId },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );

    mocks.findProjectReplayRow.mockResolvedValue(receipt);
    await expect409(
      run(
        revalidateArchiveProjectReplay,
        replayContext({
          receipt,
          status: 201,
          params: { id: projectId },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("returns 404 for missing or soft-deleted lifecycle targets before receipt drift", async () => {
    const receipt = projectReceipt({ archivedAt: at });
    mocks.findProjectReplayRow.mockResolvedValue(undefined);
    await expect(
      run(
        revalidateArchiveProjectReplay,
        replayContext({
          receipt,
          params: { id: projectId },
          variables: { workspaceId },
        }),
      ),
    ).rejects.toMatchObject({ status: 404 });

    mocks.findProjectReplayRow.mockResolvedValue({
      ...receipt,
      deletedAt: date,
    });
    await expect(
      run(
        revalidateProjectOwnershipReplay,
        replayContext({
          body: { parentId: null },
          receipt,
          params: { projectId },
          variables: { workspaceId },
        }),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("rechecks prospective-parent authority and exact ownership outcome", async () => {
    const receipt = projectReceipt({
      parentId: "parent-1",
      ownerTeamId: "team-1",
    });
    mocks.findProjectReplayRow.mockResolvedValue(receipt);
    await run(
      revalidateProjectOwnershipReplay,
      replayContext({
        body: { parentId: "parent-1", ownerTeamId: "team-1" },
        receipt,
        params: { projectId },
        variables: { workspaceId },
      }),
    );
    expect(mocks.assertCanManageProspectiveParent).toHaveBeenCalledWith(
      expect.anything(),
      { workspaceId, parentId: "parent-1" },
    );

    await expect409(
      run(
        revalidateProjectOwnershipReplay,
        replayContext({
          body: { parentId: "parent-2" },
          receipt,
          params: { projectId },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });
});

describe("project stakeholder, document-link and state replays", () => {
  it("accepts exact add, update and stand-down stakeholder rows", async () => {
    const added = stakeholderReceipt();
    mocks.findStakeholderReplayRow.mockResolvedValue(added);
    await run(
      revalidateAddStakeholderReplay,
      replayContext({
        body: {
          personId: "person-target",
          role: "Sponsor",
          escalationOrder: 1,
        },
        receipt: added,
        params: { id: projectId },
        variables: { workspaceId },
      }),
    );

    const updated = stakeholderReceipt({ escalationOrder: 2, updatedAt: at });
    mocks.findStakeholderReplayRow.mockResolvedValue(updated);
    await run(
      revalidateUpdateStakeholderReplay,
      replayContext({
        body: { escalationOrder: 2 },
        receipt: updated,
        params: { id: projectId, stakeholderId: "stakeholder-1" },
        variables: { workspaceId },
      }),
    );

    const stoodDown = stakeholderReceipt({ active: false });
    mocks.findStakeholderReplayRow.mockResolvedValue(stoodDown);
    await run(
      revalidateStandDownStakeholderReplay,
      replayContext({
        receipt: stoodDown,
        params: { id: projectId, stakeholderId: "stakeholder-1" },
        variables: { workspaceId },
      }),
    );
  });

  it("rejects malformed stakeholder receipts and live row drift", async () => {
    const receipt = stakeholderReceipt();
    mocks.findStakeholderReplayRow.mockResolvedValue(receipt);
    await expect409(
      run(
        revalidateUpdateStakeholderReplay,
        replayContext({
          body: { role: "Sponsor" },
          receipt: { ...receipt, extra: true },
          params: { id: projectId, stakeholderId: "stakeholder-1" },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
    mocks.findStakeholderReplayRow.mockResolvedValue({
      ...receipt,
      role: "Changed",
    });
    await expect409(
      run(
        revalidateUpdateStakeholderReplay,
        replayContext({
          body: { role: "Sponsor" },
          receipt,
          params: { id: projectId, stakeholderId: "stakeholder-1" },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("accepts an exact document-link edit and rejects drift", async () => {
    const receipt = documentLinkReceipt({ title: "Master contract" });
    mocks.findDocumentLinkReplayRow.mockResolvedValue(receipt);
    await run(
      revalidateUpdateDocumentLinkReplay,
      replayContext({
        body: { title: "Master contract" },
        receipt,
        params: { id: projectId, documentLinkId: "doc-1" },
        variables: { workspaceId },
      }),
    );
    mocks.findDocumentLinkReplayRow.mockResolvedValue({
      ...receipt,
      customerVisible: true,
    });
    await expect409(
      run(
        revalidateUpdateDocumentLinkReplay,
        replayContext({
          body: { title: "Master contract" },
          receipt,
          params: { id: projectId, documentLinkId: "doc-1" },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("accepts exact create, update and archive project-state lists", async () => {
    const rows = [stateReceipt()];
    mocks.listProjectStates.mockResolvedValue(rows);
    await run(
      revalidateCreateProjectStateReplay,
      replayContext({
        body: { stateTemplateId: "template-1" },
        receipt: rows,
        params: { projectId },
        variables: { workspaceId },
      }),
    );
    await run(
      revalidateUpdateProjectStateReplay,
      replayContext({
        body: { isDefault: true },
        receipt: rows,
        params: { projectId, stateId: "state-1" },
        variables: { workspaceId },
      }),
    );
    mocks.listProjectStates.mockResolvedValue([]);
    await run(
      revalidateArchiveProjectStateReplay,
      replayContext({
        receipt: [],
        params: { projectId, stateId: "state-1" },
        variables: { workspaceId },
      }),
    );
  });

  it("accepts a reorder whose requested position was clamped like the writer", async () => {
    const rows = [
      stateReceipt({ id: "state-2", position: 0, isDefault: false }),
      stateReceipt({ id: "state-1", position: 1 }),
    ];
    mocks.listProjectStates.mockResolvedValue(rows);
    await run(
      revalidateUpdateProjectStateReplay,
      replayContext({
        body: { position: 1000 },
        receipt: rows,
        params: { projectId, stateId: "state-1" },
        variables: { workspaceId },
      }),
    );
  });

  it("rejects an archived project state still present in the live list", async () => {
    const rows = [stateReceipt()];
    mocks.listProjectStates.mockResolvedValue(rows);
    await expect409(
      run(
        revalidateArchiveProjectStateReplay,
        replayContext({
          receipt: rows,
          params: { projectId, stateId: "state-1" },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });
});

describe("project roster and customer-access replays", () => {
  const memberContext = (
    receipt: unknown,
    overrides: {
      body?: unknown;
      params?: Record<string, string>;
      variables?: Record<string, unknown>;
    } = {},
  ) =>
    replayContext({
      body: overrides.body,
      receipt,
      params: { projectId, ...overrides.params },
      variables: { workspaceId, userId: "user-1", ...overrides.variables },
    });

  function setActor(overrides: Record<string, unknown> = {}) {
    mocks.resolveRosterActor.mockResolvedValue({
      personId: "person-caller",
      rank: 50,
      actorId: "user-1",
      actorType: "person",
      held: new Set(["project:manage_members"]),
      canManageMembers: true,
      credential: "session",
      eligibleSelfWorkspaceRole: true,
      workspaceSelfHeld: new Set(["project:manage_members"]),
      workspaceSelfRank: 50,
      ...overrides,
    });
  }

  it("accepts operation-bound join, add, update and remove roster outcomes", async () => {
    const callerRow = rosterEntry({ personId: "person-caller" });
    mocks.listProjectRoster.mockResolvedValue([callerRow]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-join",
        change: "added",
        afterRole: "project-member",
        granted: "true",
      }),
    ]);
    await run(
      revalidateJoinProjectReplay,
      memberContext(
        memberReceipt({
          personId: "person-caller",
          auditId: "audit-join",
        }),
      ),
    );

    const targetRow = rosterEntry();
    mocks.listProjectRoster.mockResolvedValue([targetRow]);
    mockMemberAuditEvidence([memberAuditEvidence({ id: "audit-add" })]);
    await run(
      revalidateAddProjectMemberReplay,
      memberContext(memberReceipt({ auditId: "audit-add" }), {
        body: { personId: "person-target", roleKey: "project-member" },
      }),
    );

    const leadRow = rosterEntry({ roleKey: "project-lead" });
    mocks.listProjectRoster.mockResolvedValue([leadRow]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-update",
        change: "role_changed",
        beforeRole: "project-member",
        afterRole: "project-lead",
        granted: "true",
      }),
    ]);
    await run(
      revalidateUpdateProjectMemberReplay,
      memberContext(
        memberReceipt({ action: "updated", auditId: "audit-update" }),
        {
          body: { roleKey: "project-lead" },
          params: { personId: "person-target" },
        },
      ),
    );

    mocks.listProjectRoster.mockResolvedValue([]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-remove",
        change: "removed",
        beforeRole: "project-member",
        afterRole: null,
        granted: "false",
      }),
    ]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    await run(
      revalidateRemoveProjectMemberReplay,
      memberContext(
        memberReceipt({ action: "removed", auditId: "audit-remove" }),
        { params: { personId: "person-target" } },
      ),
    );
  });

  it("fails closed for legacy roster arrays and unattributed bounded receipts", async () => {
    const row = rosterEntry();
    mocks.listProjectRoster.mockResolvedValue([row]);
    await expect409(
      run(
        revalidateAddProjectMemberReplay,
        memberContext([row], {
          body: { personId: "person-target", roleKey: "project-member" },
        }),
      ),
      "project_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateAddProjectMemberReplay,
        memberContext(
          {
            __kind: "project_member_replay",
            projectId,
            personId: "person-target",
            action: "added",
          },
          { body: { personId: "person-target", roleKey: "project-member" } },
        ),
      ),
      "project_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateUpdateProjectMemberReplay,
        memberContext([row], {
          body: { roleKey: "project-member" },
          params: { personId: "person-target" },
        }),
      ),
      "project_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateRemoveProjectMemberReplay,
        memberContext([], { params: { personId: "person-target" } }),
      ),
      "project_replay_result_unavailable",
    );
    await expect409(
      run(
        revalidateJoinProjectReplay,
        memberContext([rosterEntry({ personId: "person-caller" })]),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("matches removal evidence strictly by auditId before applying the rank ceiling", async () => {
    mocks.listProjectRoster.mockResolvedValue([]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-remove-lead",
        change: "removed",
        beforeRole: "project-lead",
        afterRole: null,
        granted: "false",
      }),
      memberAuditEvidence({
        id: "audit-remove-member",
        change: "removed",
        beforeRole: "project-member",
        afterRole: null,
        granted: "false",
      }),
    ]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    setActor({ rank: 20 });
    await expect(
      run(
        revalidateRemoveProjectMemberReplay,
        memberContext(
          memberReceipt({ action: "removed", auditId: "audit-remove-lead" }),
          { params: { personId: "person-target" } },
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });

    await run(
      revalidateRemoveProjectMemberReplay,
      memberContext(
        memberReceipt({ action: "removed", auditId: "audit-remove-member" }),
        { params: { personId: "person-target" } },
      ),
    );
    expect(
      mocks.findProjectMemberAuditReplayEvidenceById,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({ auditId: "audit-remove-member" }),
    );
  });

  it("enforces the non-self prior-role rank ceiling from attributed evidence", async () => {
    mocks.listProjectRoster.mockResolvedValue([rosterEntry()]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-update",
        change: "role_changed",
        beforeRole: "project-lead",
        afterRole: "project-member",
        granted: "true",
      }),
    ]);
    setActor({ rank: 20 });
    await expect(
      run(
        revalidateUpdateProjectMemberReplay,
        memberContext(
          memberReceipt({ action: "updated", auditId: "audit-update" }),
          {
            body: { roleKey: "project-member" },
            params: { personId: "person-target" },
          },
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("enforces self-write external management, grant presence and archived-project state", async () => {
    setActor({
      workspaceSelfHeld: new Set([
        "project:manage_members",
        "project:self_assign_lead",
      ]),
    });
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-self",
        change: "role_changed",
        beforeRole: "project-member",
        afterRole: "project-lead",
        granted: "true",
      }),
    ]);
    const receipt = memberReceipt({
      personId: "person-caller",
      action: "updated",
      auditId: "audit-self",
    });
    const input = {
      body: { roleKey: "project-lead" },
      params: { personId: "person-caller" },
    };

    mocks.listProjectRoster.mockResolvedValue([
      rosterEntry({
        personId: "person-caller",
        roleKey: "project-lead",
        managedExternally: true,
      }),
    ]);
    await expect(
      run(revalidateUpdateProjectMemberReplay, memberContext(receipt, input)),
    ).rejects.toMatchObject({ status: 403, message: CANNOT_GRANT_TO_SELF });

    mocks.listProjectRoster.mockResolvedValue([
      rosterEntry({ personId: "person-caller", roleKey: "project-lead" }),
    ]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    await expect409(
      run(revalidateUpdateProjectMemberReplay, memberContext(receipt, input)),
      "project_replay_result_unavailable",
    );

    mocks.requireActiveProject.mockRejectedValueOnce(
      Object.assign(new Error("Project is archived"), { status: 409 }),
    );
    await expect(
      run(revalidateUpdateProjectMemberReplay, memberContext(receipt, input)),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("accepts valid self-update changed and noop outcomes distinctly", async () => {
    setActor({
      workspaceSelfHeld: new Set([
        "project:manage_members",
        "project:self_assign_lead",
      ]),
    });
    mocks.listProjectRoster.mockResolvedValue([
      rosterEntry({ personId: "person-caller", roleKey: "project-lead" }),
    ]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-self",
        change: "role_changed",
        beforeRole: "project-member",
        afterRole: "project-lead",
        granted: "true",
      }),
    ]);
    const input = {
      body: { roleKey: "project-lead" },
      params: { personId: "person-caller" },
    };
    await run(
      revalidateUpdateProjectMemberReplay,
      memberContext(
        memberReceipt({
          personId: "person-caller",
          action: "updated",
          auditId: "audit-self",
        }),
        input,
      ),
    );

    mocks.findProjectMemberAuditReplayEvidenceById.mockClear();
    await run(
      revalidateUpdateProjectMemberReplay,
      memberContext(
        memberReceipt({
          personId: "person-caller",
          action: "updated",
          outcome: "noop",
          auditId: undefined,
        }),
        input,
      ),
    );
    expect(
      mocks.findProjectMemberAuditReplayEvidenceById,
    ).not.toHaveBeenCalled();
  });

  it("accepts a non-self noop on an IdP-backed direct row without an explicit grant", async () => {
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    mocks.listProjectRoster.mockResolvedValue([
      rosterEntry({ managedExternally: true }),
    ]);
    await run(
      revalidateUpdateProjectMemberReplay,
      memberContext(
        memberReceipt({
          action: "updated",
          outcome: "noop",
          auditId: undefined,
        }),
        {
          body: { roleKey: "project-member" },
          params: { personId: "person-target" },
        },
      ),
    );
  });

  it("rechecks join eligibility for noop but skips audit and grant checks", async () => {
    const callerRow = rosterEntry({ personId: "person-caller" });
    mocks.listProjectRoster.mockResolvedValue([callerRow]);
    const receipt = memberReceipt({
      personId: "person-caller",
      outcome: "noop",
      auditId: undefined,
    });
    mocks.findProjectMemberAuditReplayEvidenceById.mockClear();
    mocks.findActiveDirectGrantForReplay.mockClear();
    await run(revalidateJoinProjectReplay, memberContext(receipt));
    expect(
      mocks.findProjectMemberAuditReplayEvidenceById,
    ).not.toHaveBeenCalled();
    expect(mocks.findActiveDirectGrantForReplay).not.toHaveBeenCalled();

    mocks.findProjectMemberReplayPerson.mockResolvedValue({
      id: "person-caller",
      userId: "user-1",
      side: "staff",
      active: false,
      organisationId: "org-1",
    });
    await expect(
      run(revalidateJoinProjectReplay, memberContext(receipt)),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("revalidates a changed join with audit evidence, authority and a live grant", async () => {
    const callerRow = rosterEntry({ personId: "person-caller" });
    mocks.listProjectRoster.mockResolvedValue([callerRow]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-join",
        change: "added",
        afterRole: "project-member",
        granted: "true",
      }),
    ]);
    await run(
      revalidateJoinProjectReplay,
      memberContext(
        memberReceipt({ personId: "person-caller", auditId: "audit-join" }),
      ),
    );

    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    await expect409(
      run(
        revalidateJoinProjectReplay,
        memberContext(
          memberReceipt({ personId: "person-caller", auditId: "audit-join" }),
        ),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("preserves a retained IdP row after removal but rejects a retained non-external direct row", async () => {
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-remove",
        change: "removed",
        beforeRole: "project-member",
        afterRole: null,
        granted: "false",
      }),
    ]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    const idpRow = rosterEntry({ managedExternally: true, removable: false });
    mocks.listProjectRoster.mockResolvedValue([idpRow]);
    const ctx = memberContext(
      memberReceipt({ action: "removed", auditId: "audit-remove" }),
      { params: { personId: "person-target" } },
    );
    await run(revalidateRemoveProjectMemberReplay, ctx);
    expect(await ctx.res.json()).toEqual([idpRow]);

    mocks.listProjectRoster.mockResolvedValue([rosterEntry()]);
    await expect409(
      run(
        revalidateRemoveProjectMemberReplay,
        memberContext(
          memberReceipt({ action: "removed", auditId: "audit-remove" }),
          { params: { personId: "person-target" } },
        ),
      ),
      "project_replay_result_unavailable",
    );
  });

  it("rechecks roster-manager authority before reading the live roster", async () => {
    setActor({ canManageMembers: false, held: new Set() });
    mocks.listProjectRoster.mockClear();
    await expect(
      run(
        revalidateAddProjectMemberReplay,
        memberContext(memberReceipt(), {
          body: { personId: "person-target", roleKey: "project-member" },
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.listProjectRoster).not.toHaveBeenCalled();
  });

  it("rejects target-role authority, capability and eligibility loss before receipt outcome checks", async () => {
    setActor({ rank: 5, workspaceSelfRank: 5 });
    await expect(
      run(
        revalidateAddProjectMemberReplay,
        memberContext(memberReceipt(), {
          body: { personId: "person-target", roleKey: "project-member" },
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    setActor();
    mocks.loadProjectRoleCapabilities.mockResolvedValue(
      new Set(["project:manage_members", "work_item:update"]),
    );
    await expect(
      run(
        revalidateAddProjectMemberReplay,
        memberContext(memberReceipt(), {
          body: { personId: "person-target", roleKey: "project-member" },
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    mocks.loadProjectRoleCapabilities.mockResolvedValue(
      new Set(["project:manage_members"]),
    );
    mocks.userIsActiveUnsuspended.mockResolvedValue(false);
    await expect(
      run(
        revalidateAddProjectMemberReplay,
        memberContext(memberReceipt(), {
          body: { personId: "person-target", roleKey: "project-member" },
        }),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("accepts exact customer grant and revoke outcomes", async () => {
    mocks.findCustomerAccessTargetReplayRow.mockResolvedValue({
      organisationId: "org-1",
    });
    mocks.findCustomerProjectAccessReplayRow.mockResolvedValue({
      projectId,
      personId: "customer-1",
    });
    await run(
      revalidateGrantProjectCustomerReplay,
      replayContext({
        receipt: { granted: true },
        params: { projectId, personId: "customer-1" },
        variables: { workspaceId },
      }),
    );

    mocks.findCustomerProjectAccessReplayRow.mockResolvedValue(undefined);
    await run(
      revalidateRevokeProjectCustomerReplay,
      replayContext({
        receipt: { granted: false },
        params: { projectId, personId: "customer-1" },
        variables: { workspaceId },
      }),
    );
  });

  it("keeps a missing live customer target as 404", async () => {
    mocks.findCustomerAccessTargetReplayRow.mockResolvedValue(undefined);
    await expect(
      run(
        revalidateGrantProjectCustomerReplay,
        replayContext({
          receipt: { granted: true },
          params: { projectId, personId: "customer-1" },
          variables: { workspaceId },
        }),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("accepts exact inherited state-set settings and rejects drift", async () => {
    const receipt = inheritanceReceipt();
    mocks.readProjectSettingsInheritanceForReplay.mockResolvedValue(receipt);
    const body = {
      expectedProjectVersion: 1,
      expectedWorkspaceVersion: 3,
      mode: "inherit",
    };
    await run(
      revalidateProjectStateSetReplay,
      replayContext({
        body,
        receipt,
        params: { projectId },
        variables: { workspaceId },
      }),
    );
    mocks.readProjectSettingsInheritanceForReplay.mockResolvedValue({
      ...receipt,
      projectVersion: 4,
    });
    await expect409(
      run(
        revalidateProjectStateSetReplay,
        replayContext({
          body,
          receipt,
          params: { projectId },
          variables: { workspaceId },
        }),
      ),
      "project_replay_result_unavailable",
    );
  });
});

describe("work-item parent, assign, transition, archive and restore replays", () => {
  it("accepts an exact parent link with a live same-project parent", async () => {
    const receipt = workItemReceipt({ parentId: "parent-id" });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ parentId: "parent-id" }),
    );
    mocks.findLiveWorkItemReplayRow.mockResolvedValue({
      ...liveWorkItem({ parentId: null }),
      id: "parent-id",
      key: "SUP-1",
    });
    await expect(
      revalidateSetWorkItemParentReplay(
        workItemContext({ parentKey: "SUP-1" }),
        receipt,
      ),
    ).resolves.toBeUndefined();
  });

  it("fails closed when the parent is no longer live or the child row drifted", async () => {
    const receipt = workItemReceipt({ parentId: "parent-id" });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ parentId: "parent-id" }),
    );
    mocks.findLiveWorkItemReplayRow.mockResolvedValue(null);
    await expect(
      revalidateSetWorkItemParentReplay(
        workItemContext({ parentKey: "SUP-1" }),
        receipt,
      ),
    ).rejects.toMatchObject({
      status: 404,
      message: "Parent work item not found",
    });

    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ parentId: null }),
    );
    mocks.findLiveWorkItemReplayRow.mockResolvedValue({
      ...liveWorkItem(),
      id: "parent-id",
      key: "SUP-1",
    });
    await expect409(
      revalidateSetWorkItemParentReplay(
        workItemContext({ parentKey: "SUP-1" }),
        receipt,
      ),
      "work_item_parent_replay_result_unavailable",
    );
  });

  it("accepts exact assignment and preserves the same-holder no-op", async () => {
    const authority = {
      identity: { personId: "person-caller" },
      can: vi.fn((capability: string) => capability === "work_item:assign"),
    };
    mocks.resolveWorkItemProjectAuthority.mockResolvedValue(authority);
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ assigneeId: "person-target", version: 3 }),
    );
    mocks.resolveAssigneeEligibility.mockResolvedValue({ eligible: true });
    await expect(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: null,
          version: 3,
        },
      ),
    ).resolves.toBeUndefined();
    expect(mocks.resolveAssigneeEligibility).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    mocks.resolveWorkItemProjectAuthority.mockResolvedValue(authority);
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ assigneeId: "person-target", version: 3 }),
    );
    await expect(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: "person-target",
          version: 3,
        },
      ),
    ).resolves.toBeUndefined();
    expect(mocks.resolveAssigneeEligibility).not.toHaveBeenCalled();
  });

  it("keeps lost assignment authority as 403 and outcome drift as 409", async () => {
    mocks.resolveWorkItemProjectAuthority.mockResolvedValue(null);
    await expect(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: null,
          version: 3,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    mocks.resolveWorkItemProjectAuthority.mockResolvedValue({
      identity: { personId: "person-caller" },
      can: vi.fn(() => true),
    });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ assigneeId: "person-other", version: 3 }),
    );
    await expect409(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: null,
          version: 3,
        },
      ),
      "work_item_assign_replay_result_unavailable",
    );
  });

  it("returns 404 when the containing project is no longer live", async () => {
    mocks.findWorkItemProjectReplayState.mockResolvedValue({
      archivedAt: date,
      deletedAt: null,
    });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ parentId: "parent-id" }),
    );
    await expect(
      revalidateSetWorkItemParentReplay(
        workItemContext({ parentKey: "SUP-1" }),
        workItemReceipt({ parentId: "parent-id" }),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });

    mocks.resolveWorkItemProjectAuthority.mockResolvedValue({
      identity: { personId: "person-caller" },
      can: vi.fn(() => true),
    });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ assigneeId: "person-target", version: 3 }),
    );
    await expect(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: null,
          version: 3,
        },
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });

    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ archivedAt: at }),
    );
    await expect(
      revalidateArchiveWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt({ archivedAt: at }),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
  });

  it("accepts an exact transition outcome and rejects target/state drift", async () => {
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ stateId: "state-2", version: 4 }),
    );
    mocks.findStateTemplateIdForReplay.mockResolvedValue({
      stateTemplateId: "template-2",
    });
    mocks.findLatestTransitionReplayEvidence.mockResolvedValue({
      transitionId: "transition-1",
      workflowVersionId: "workflow-version-1",
      newStateId: "state-2",
      edgeRoleId: null,
      edgeToStateTemplateId: "template-2",
    });
    const receipt = {
      key: "SUP-7",
      stateId: "state-2",
      assigneeId: null,
      resolvedAt: null,
      version: 4,
    };
    await expect(
      revalidateTransitionWorkItemReplay(
        workItemContext({ toStateTemplateId: "template-2" }),
        receipt,
      ),
    ).resolves.toBeUndefined();

    mocks.findStateTemplateIdForReplay.mockResolvedValue({
      stateTemplateId: "template-3",
    });
    await expect409(
      revalidateTransitionWorkItemReplay(
        workItemContext({ toStateTemplateId: "template-2" }),
        receipt,
      ),
      "work_item_transition_replay_result_unavailable",
    );
  });

  it("revalidates the recorded workflow edge role against live roles", async () => {
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ stateId: "state-2", version: 4 }),
    );
    mocks.findStateTemplateIdForReplay.mockResolvedValue({
      stateTemplateId: "template-2",
    });
    mocks.findLatestTransitionReplayEvidence.mockResolvedValue({
      transitionId: "transition-1",
      workflowVersionId: "workflow-version-1",
      newStateId: "state-2",
      edgeRoleId: "role-lead",
      edgeToStateTemplateId: "template-2",
    });
    const receipt = {
      key: "SUP-7",
      stateId: "state-2",
      assigneeId: null,
      resolvedAt: null,
      version: 4,
    };
    mocks.listWorkItemActorRoleIdsForReplay.mockResolvedValue(["role-lead"]);
    await expect(
      revalidateTransitionWorkItemReplay(
        workItemContext({ toStateTemplateId: "template-2" }),
        receipt,
      ),
    ).resolves.toBeUndefined();

    mocks.listWorkItemActorRoleIdsForReplay.mockResolvedValue([]);
    await expect(
      revalidateTransitionWorkItemReplay(
        workItemContext({ toStateTemplateId: "template-2" }),
        receipt,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("returns 404 for a missing work item before receipt predicates", async () => {
    mocks.findWorkItemReplayRow.mockResolvedValue(undefined);
    await expect(
      revalidateSetWorkItemParentReplay(
        workItemContext({ parentKey: "SUP-1" }),
        workItemReceipt({ parentId: "parent-id" }),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });

    mocks.resolveWorkItemProjectAuthority.mockResolvedValue({
      identity: { personId: "person-caller" },
      can: vi.fn(() => true),
    });
    await expect(
      revalidateAssignWorkItemReplay(
        workItemContext({ assigneeId: "person-target" }),
        {
          key: "SUP-7",
          assigneeId: "person-target",
          previousAssigneeId: null,
          version: 3,
        },
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });

    await expect(
      revalidateArchiveWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt({ archivedAt: at }),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
    await expect(
      revalidateRestoreWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
  });

  it("keeps restore-after-redelete as a replay conflict and returns 404 when the project is unavailable", async () => {
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ deletedAt: at }),
    );
    await expect409(
      revalidateRestoreWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt(),
      ),
      "work_item_restore_replay_result_unavailable",
    );

    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem());
    mocks.findWorkItemProjectReplayState.mockResolvedValue({
      archivedAt: at,
      deletedAt: null,
    });
    await expect(
      revalidateRestoreWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });

    mocks.findWorkItemProjectReplayState.mockResolvedValue({
      archivedAt: null,
      deletedAt: at,
    });
    await expect(
      revalidateRestoreWorkItemReplay(
        workItemContext({}, {}),
        workItemReceipt(),
      ),
    ).rejects.toMatchObject({ status: 404, message: "Work item not found" });
  });

  it("accepts exact archive and restore rows and rejects mutated outcomes", async () => {
    const archived = workItemReceipt({ archivedAt: at });
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ archivedAt: at }),
    );
    await expect(
      revalidateArchiveWorkItemReplay(workItemContext({}, {}), archived),
    ).resolves.toBeUndefined();

    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem());
    await expect409(
      revalidateArchiveWorkItemReplay(workItemContext({}, {}), archived),
      "work_item_archive_replay_result_unavailable",
    );

    const restored = workItemReceipt();
    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem());
    await expect(
      revalidateRestoreWorkItemReplay(workItemContext({}, {}), restored),
    ).resolves.toBeUndefined();

    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem({ version: 3 }));
    await expect409(
      revalidateRestoreWorkItemReplay(workItemContext({}, {}), restored),
      "work_item_restore_replay_result_unavailable",
    );
  });

  it("rejects malformed and extra-key nested work-item receipts", async () => {
    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem());
    await expect409(
      revalidateRestoreWorkItemReplay(workItemContext({}, {}), {
        ...workItemReceipt(),
        extra: true,
      }),
      "work_item_restore_replay_result_unavailable",
    );
    await expect409(
      revalidateRestoreWorkItemReplay(workItemContext({}, {}), {
        ...workItemReceipt(),
        description: { type: "doc", extra: null },
        unexpected: true,
      }),
      "work_item_restore_replay_result_unavailable",
    );
  });
});

function thenableQuery<T>(rows: T) {
  const query = Promise.resolve(rows) as Promise<T> & {
    where: () => unknown;
    limit: () => unknown;
  };
  query.where = () => thenableQuery(rows);
  query.limit = () => thenableQuery(rows);
  return query;
}

describe("transaction-bound feature write readback", () => {
  it("returns the projection captured inside the write transaction without a post-commit read", async () => {
    const { patchWorkspaceFeatures } = await vi.importActual<
      typeof import("../../../apps/api/src/feature-flag/repository")
    >("../../../apps/api/src/feature-flag/repository");
    const now = new Date("2026-01-01T00:00:00.000Z");
    const initialWorkspaceRow = {
      key: "feature.cycles",
      enabled: false,
      version: 1,
      updatedAt: now,
      updatedBy: null,
    };
    const workspaceRows = [initialWorkspaceRow];
    const events: string[] = [];
    let wrote = false;
    const tx = {
      execute: vi.fn(async () => undefined),
      select: vi.fn((selection: unknown) => ({
        from: vi.fn((table: unknown) => {
          const rows =
            table === schema.instanceFeatureFlagTable
              ? []
              : table === schema.workspaceFeatureFlagTable
                ? workspaceRows.map((row) => ({ ...row }))
                : [];
          if (
            wrote &&
            table === schema.workspaceFeatureFlagTable &&
            selection !== null
          ) {
            events.push("transaction-readback");
          }
          return thenableQuery(rows);
        }),
      })),
      insert: vi.fn(() => ({
        values: vi.fn((row: { enabled?: boolean }) => ({
          onConflictDoUpdate: vi.fn(() => {
            wrote = true;
            workspaceRows[0] = {
              ...initialWorkspaceRow,
              enabled: row.enabled === true,
              version: 2,
              updatedAt: now,
              updatedBy: null,
            };
            return thenableQuery(undefined);
          }),
        })),
      })),
      delete: vi.fn(() => ({ where: vi.fn(() => thenableQuery(undefined)) })),
    };
    mocks.dbTransaction.mockImplementation(
      async (callback: (executor: typeof tx) => Promise<unknown>) => {
        events.push("begin");
        const result = await callback(tx);
        events.push("commit");
        return result;
      },
    );

    const features = await patchWorkspaceFeatures(
      workspaceId,
      [{ key: "feature.cycles", enabled: true }],
      { userId: "user-1", personId: "person-1" },
    );

    expect(
      features.find((feature) => feature.key === "feature.cycles"),
    ).toMatchObject({ enabled: true, override: true, version: 2 });
    expect(events.slice(0, 4)).toEqual([
      "begin",
      "transaction-readback",
      "commit",
      "begin",
    ]);
    expect(mocks.dbSelect).not.toHaveBeenCalled();
  });
});

describe("routed parked replay integration", () => {
  const reachRow = {
    id: "wi-1",
    projectId,
    workspaceId,
    organisationId: "org-1",
    requesterId: "person-1",
    customerVisibility: "private",
  };

  function installPolicyDbSelect() {
    mocks.dbSelect.mockImplementation(() => ({
      from: vi.fn((table: unknown) => {
        const rows =
          table === schema.projectTable
            ? [{ id: projectId, workspaceId, organisationId: "org-1" }]
            : table === schema.workItemTable
              ? [reachRow]
              : (mocks.dbResults.shift() ?? []);
        const chain: Record<string, unknown> = {};
        chain.innerJoin = vi.fn(() => chain);
        chain.where = vi.fn(() => ({
          limit: vi.fn(async () => rows),
        }));
        chain.limit = vi.fn(async () => rows);
        return chain;
      }),
    }));
  }

  function workItemWriteApp(kind: "archive" | "restore", receipt: unknown) {
    installPolicyDbSelect();
    const store = createMemoryIdempotencyStore(() => 1_000_000);
    const router = installStrictPolicyRegistration(new Hono());
    router.use("*", async (c, next) => {
      (c as Context).set("userId", "user-1");
      const keyId = c.req.header("x-test-key-id");
      if (keyId) {
        (c as Context).set("apiKey", {
          id: keyId,
          userId: "user-1",
          enabled: true,
          permissions: c.req.header("x-test-key-unscoped")
            ? {}
            : { work_item: ["update"] },
        });
      }
      await next();
    });
    router.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
    let runs = 0;
    const terminal = async (c: Context) => {
      runs += 1;
      return c.json(receipt, 200);
    };
    if (kind === "archive") {
      router.post(
        "/api/v2/work-items/:key/archive",
        revalidateParked200Replay(revalidateArchiveWorkItemReplay),
        requireWorkItemReach("key", {
          deferApiKeyCapability: true,
          allowArchivedForParkedReplay: true,
        }),
        requireWorkspaceCapability("work_item:update"),
        terminal,
      );
    } else {
      router.post(
        "/api/v2/work-items/:key/restore",
        revalidateParked200Replay(revalidateRestoreWorkItemReplay),
        requireDeletedWorkItemReach("key", {
          allowRestoredForParkedReplay: true,
        }),
        requireWorkspaceCapability("work_item:update"),
        terminal,
      );
    }
    const path = `/api/v2/work-items/SUP-7/${kind}`;
    const send = (key: string, headers: Record<string, string> = {}) =>
      router.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": key,
          ...headers,
        },
        body: "{}",
      });
    return { send, runs: () => runs, store };
  }

  it("runs archive replay through production reach and strict terminal consumption", async () => {
    const receipt = workItemReceipt({ archivedAt: at });
    const routed = workItemWriteApp("archive", receipt);
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ archivedAt: at }),
    );

    mocks.dbResults.push([reachRow]);
    const first = await routed.send("archive-retry");
    expect(first.status).toBe(200);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(routed.runs()).toBe(1);

    mocks.dbResults.push([reachRow]);
    const retry = await routed.send("archive-retry");
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(receipt);
    expect(routed.runs()).toBe(1);

    mocks.dbResults.push([reachRow]);
    const fresh = await routed.send("archive-fresh-key");
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("idempotent-replayed")).toBeNull();
    expect(routed.runs()).toBe(2);

    mocks.projectReadDecision.mockResolvedValue({
      reachable: false,
      capable: true,
      ownerCapable: true,
    });
    mocks.dbResults.push([reachRow]);
    const lostReach = await routed.send("archive-retry");
    expect(lostReach.status).toBe(404);
    expect(lostReach.headers.get("idempotent-replayed")).toBeNull();
    expect(routed.runs()).toBe(2);
  });

  it("denies an archived replay when the authenticated key loses scope", async () => {
    const receipt = workItemReceipt({ archivedAt: at });
    const routed = workItemWriteApp("archive", receipt);
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ archivedAt: at }),
    );
    const keyHeaders = { "x-test-key-id": "key-1" };

    mocks.dbResults.push([reachRow]);
    const first = await routed.send("scoped-key-retry", keyHeaders);
    expect(first.status).toBe(200);
    expect(routed.runs()).toBe(1);

    mocks.dbResults.push([reachRow]);
    const denied = await routed.send("scoped-key-retry", {
      ...keyHeaders,
      "x-test-key-unscoped": "1",
    });
    expect(denied.status).toBe(403);
    await expect(denied.text()).resolves.toContain(
      "Insufficient API key scope",
    );
    expect(denied.headers.get("idempotent-replayed")).toBeNull();
    expect(routed.runs()).toBe(1);
  });

  it("runs restore replay through the production deleted-item reach branch", async () => {
    const receipt = workItemReceipt();
    const routed = workItemWriteApp("restore", receipt);
    mocks.findWorkItemReplayRow.mockResolvedValue(liveWorkItem());

    mocks.dbResults.push([reachRow]);
    const first = await routed.send("restore-retry");
    expect(first.status).toBe(200);
    expect(routed.runs()).toBe(1);

    mocks.dbResults.push([reachRow]);
    const retry = await routed.send("restore-retry");
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(receipt);
    expect(routed.runs()).toBe(1);
  });

  it("denies a parked archive replay through the real strict policy evaluator", async () => {
    const receipt = workItemReceipt({ archivedAt: at });
    const routed = workItemWriteApp("archive", receipt);
    mocks.findWorkItemReplayRow.mockResolvedValue(
      liveWorkItem({ archivedAt: at }),
    );

    const first = await routed.send("policy-denied-retry");
    expect(first.status).toBe(200);
    expect(routed.runs()).toBe(1);

    mocks.resolveRequestIdentity.mockResolvedValue({
      personId: "person-1",
      userId: "user-1",
      side: "staff",
      credential: "session",
      reach: { kind: "all" },
      authority: [
        {
          scope: "workspace",
          scopeId: workspaceId,
          roleKey: "viewer",
          rank: 1,
          capabilities: ["work_item:read"],
        },
      ],
    });
    const denied = await routed.send("policy-denied-retry");
    expect(denied.status).toBe(403);
    expect(denied.headers.get("idempotent-replayed")).toBeNull();
    expect(routed.runs()).toBe(1);
  });

  function rosterWriteApp(kind: "add" | "remove", receipt: unknown) {
    const store = createMemoryIdempotencyStore(() => 1_000_000);
    const router = installStrictPolicyRegistration(
      new Hono(),
      async (_c, next) => await next(),
    );
    router.use("*", async (c, next) => {
      (c as Context).set("workspaceId", workspaceId);
      (c as Context).set("userId", "user-1");
      await next();
    });
    router.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
    let runs = 0;
    const terminal = async (c: Context) => {
      const replay = takeIdempotentReplay(c);
      if (replay) return replay;
      runs += 1;
      return c.json(receipt, 200);
    };
    if (kind === "add") {
      router.post(
        "/api/projects/:projectId/members",
        revalidateAddProjectMemberReplay,
        terminal,
      );
    } else {
      router.delete(
        "/api/projects/:projectId/members/:personId",
        revalidateRemoveProjectMemberReplay,
        terminal,
      );
    }
    const path =
      kind === "add"
        ? `/api/projects/${projectId}/members`
        : `/api/projects/${projectId}/members/person-target`;
    const send = (key: string) =>
      router.request(path, {
        method: kind === "add" ? "POST" : "DELETE",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": key,
        },
        body:
          kind === "add"
            ? JSON.stringify({
                personId: "person-target",
                roleKey: "project-member",
              })
            : undefined,
      });
    return { send, runs: () => runs, store };
  }

  it("hydrates a stored bounded add-member receipt through the real replay middleware", async () => {
    const receipt = memberReceipt({ auditId: "audit-add" });
    const targetRow = rosterEntry();
    mocks.listProjectRoster.mockResolvedValue([targetRow]);
    mockMemberAuditEvidence([memberAuditEvidence({ id: "audit-add" })]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue({ id: "grant-1" });
    const routed = rosterWriteApp("add", receipt);

    const first = await routed.send("member-add-retry");
    expect(first.status).toBe(200);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(await first.json()).toEqual(receipt);
    expect(routed.runs()).toBe(1);

    const retry = await routed.send("member-add-retry");
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual([targetRow]);
    expect(routed.runs()).toBe(1);
    expect(mocks.findProjectMemberAuditReplayEvidenceById).toHaveBeenCalledWith(
      expect.objectContaining({ auditId: "audit-add" }),
    );
  });

  it("hydrates a stored bounded remove-member receipt through the real replay middleware", async () => {
    const receipt = memberReceipt({
      action: "removed",
      auditId: "audit-remove",
    });
    const idpRow = rosterEntry({ managedExternally: true, removable: false });
    mocks.listProjectRoster.mockResolvedValue([idpRow]);
    mockMemberAuditEvidence([
      memberAuditEvidence({
        id: "audit-remove",
        change: "removed",
        beforeRole: "project-member",
        afterRole: null,
        granted: "false",
      }),
    ]);
    mocks.findActiveDirectGrantForReplay.mockResolvedValue(undefined);
    const routed = rosterWriteApp("remove", receipt);

    const first = await routed.send("member-remove-retry");
    expect(first.status).toBe(200);
    expect(routed.runs()).toBe(1);

    const retry = await routed.send("member-remove-retry");
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(retry.headers.get("content-length")).not.toBe("1");
    expect(await retry.json()).toEqual([idpRow]);
    expect(routed.runs()).toBe(1);
  });

  it("serves a state-set replay on the unmocked production route", async () => {
    const receipt = inheritanceReceipt();
    mocks.readProjectSettingsInheritanceForReplay.mockResolvedValue(receipt);
    mocks.resolveRequestIdentity.mockResolvedValue({
      userId: "user-1",
      personId: "person-1",
      side: "staff",
      organisationId: "org-1",
      portal: "agent",
      credential: "session",
      memberships: [{ scope: "project", scopeId: projectId, seesAll: false }],
      teamIds: [],
      reach: { kind: "membership" },
      authority: [
        {
          roleKey: "project-lead",
          scope: "project",
          scopeId: projectId,
          rank: 30,
          capabilities: ["project:manage_settings"],
        },
      ],
    });
    const store = {
      reserve: vi.fn(async () => ({
        kind: "replay" as const,
        status: 200,
        body: JSON.stringify(receipt),
      })),
      complete: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const router = new Hono();
    router.use("*", async (c, next) => {
      (c as Context).set("userId", "user-1");
      await next();
    });
    router.use("*", idempotencyKeyMiddleware({ store, deferReplay: true }));
    router.route("/api/projects", projectSettingsInheritanceApi);

    mocks.dbResults.push([
      { id: projectId, workspaceId, organisationId: "org-1" },
    ]);
    const response = await router.request(
      `/api/projects/${projectId}/state-set`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "state-set-replay",
        },
        body: JSON.stringify({
          expectedProjectVersion: 2,
          expectedWorkspaceVersion: 3,
          mode: "inherit",
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(await response.json()).toEqual(receipt);
    expect(mocks.readProjectSettingsInheritanceForReplay).toHaveBeenCalledWith(
      projectId,
    );
  });
});
