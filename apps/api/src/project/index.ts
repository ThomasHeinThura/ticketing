import type { ProjectReachFacts } from "@taskdesk/permissions";
import { workspaceRoleSeesAllProjects } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../audit/controllers/audit-read-common";
import { listServableCustomerOrganisations } from "../customer-organisation/reach.repository";
import db from "../database";
import {
  projectTable,
  serviceCalendarTable,
  workspaceTable,
} from "../database/schema";
import { appendAuditSavepoint } from "../events/audit-savepoint";
import {
  isCurrentInstanceAdmin,
  notifyCurrentInstanceAdminsOfAuditFailure,
} from "../instance/observability/audit-failure-notifier";
import { idempotentWriteReservation } from "../middleware/idempotency";
import { completeIdempotentWrite } from "../middleware/idempotency.repository";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import {
  registeredDeletionRequestSchema,
  requestRegisteredDeletion,
} from "../pending-action/deletion-targets";
import { ensurePolicyRequestId } from "../permissions/shadow-context";
import { callerReach } from "../utils/caller-reach";
import {
  evaluateProjectRead,
  resolveCallerIdentity,
} from "../utils/has-project-reach";
import {
  listReachOf,
  requireReachContext,
  requireReachFilteredList,
} from "../utils/reach-filtered-list";
import { apiKeyScopeSatisfies } from "../utils/require-api-key-permission-scope";
import { requireSessionOnly } from "../utils/require-session-only";
import { requireWorkspaceCapability } from "../utils/require-workspace-capability";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { compositionWarnings } from "./composition";
import addDocumentLinkCtrl from "./controllers/add-document-link";
import addStakeholderCtrl from "./controllers/add-stakeholder";
import archiveProjectCtrl from "./controllers/archive-project";
import createMilestoneCtrl from "./controllers/create-milestone";
import createPrerequisiteCtrl from "./controllers/create-prerequisite";
import createProjectCtrl, {
  InvalidProjectOrganisationError,
  ProjectSlugTakenError,
} from "./controllers/create-project";
import { documentLinkActorOf } from "./controllers/document-link-audit";
import getProjectCtrl from "./controllers/get-project";
import getProjectsCtrl from "./controllers/get-projects";
import listDocumentLinksCtrl from "./controllers/list-document-links";
import listMilestonesCtrl from "./controllers/list-milestones";
import listPrerequisitesCtrl from "./controllers/list-prerequisites";
import listProjectStatesCtrl from "./controllers/list-project-states";
import listStakeholdersCtrl from "./controllers/list-stakeholders";
import {
  archiveProjectState,
  createProjectState,
  listProjectStateTemplates,
  updateProjectState,
} from "./controllers/manage-project-states";
import reorderProjectsCtrl from "./controllers/reorder-projects";
import restoreProjectCtrl from "./controllers/restore-project";
import standDownStakeholderCtrl from "./controllers/stand-down-stakeholder";
import unarchiveProjectCtrl from "./controllers/unarchive-project";
import updateDocumentLinkCtrl from "./controllers/update-document-link";
import updateMilestoneCtrl from "./controllers/update-milestone";
import updatePrerequisiteCtrl from "./controllers/update-prerequisite";
import updateProjectCtrl, {
  updateProjectFields,
} from "./controllers/update-project";
import updateProjectOwnershipCtrl from "./controllers/update-project-ownership";
import updateStakeholderCtrl from "./controllers/update-stakeholder";
import {
  createdDocumentLinkReceiptMatches,
  replayedCreatedDocumentLink,
  unavailableCreatedDocumentLinkReplay,
} from "./document-link-replay";
import { resolveProjectServiceCalendarId } from "./effective-settings";
import {
  countProjectRosterRows,
  findLiveProject,
} from "./hierarchy.repository";
import { inheritedServiceCalendarId } from "./inherited-calendar";
import {
  assertCanManageProspectiveParent,
  resolveRosterActor,
} from "./members/actor";
import {
  changeProjectCustomerAccess,
  listProjectCustomers,
} from "./members/customer-access";
import {
  addProjectMemberBody,
  projectMemberCandidateSchema,
  projectMemberParam,
  projectMemberSchema,
  projectMembersResponseSchema,
  projectRosterPageQuery,
  reparentPreviewQuery,
  reparentPreviewSchema,
  updateProjectMemberBody,
} from "./members/schema";
import {
  addProjectMember,
  listProjectMemberCandidates,
  listProjectMemberCandidatesPage,
  listProjectMembers,
  listProjectMembersPage,
  previewReparent,
  removeProjectMember,
  updateProjectMemberRole,
} from "./members/service";
import { findMilestone } from "./milestone.repository";
import { findPrerequisiteByProjectAndId } from "./prerequisite-update.repository";
import {
  DOCUMENT_LINK_DELETION_ROUTE,
  MILESTONE_DELETION_ROUTE,
  PREREQUISITE_DELETION_ROUTE,
  PROJECT_DELETION_ROUTE,
} from "./project-deletion-target";
import { requireProjectReorderOnReplay } from "./reorder-replay";
import {
  revalidateAddProjectMemberReplay,
  revalidateAddStakeholderReplay,
  revalidateArchiveProjectReplay,
  revalidateArchiveProjectStateReplay,
  revalidateCreateProjectStateReplay,
  revalidateGrantProjectCustomerReplay,
  revalidateJoinProjectReplay,
  revalidateProjectOwnershipReplay,
  revalidateRemoveProjectMemberReplay,
  revalidateRestoreProjectReplay,
  revalidateRevokeProjectCustomerReplay,
  revalidateStandDownStakeholderReplay,
  revalidateUnarchiveProjectReplay,
  revalidateUpdateDocumentLinkReplay,
  revalidateUpdateProjectMemberReplay,
  revalidateUpdateProjectStateReplay,
  revalidateUpdateStakeholderReplay,
} from "./replay";
import {
  findCurrentSlugByClaim,
  findDocumentLinkByProjectAndId,
  findProjectHealth,
  findProjectWorkspace,
} from "./repository";
import { requireLiveProjectOnReplay } from "./require-active-project";
import {
  customerOrganisationListSchema,
  documentLinkSchema,
  milestoneSchema,
  prerequisiteSchema,
  projectDetailSchema,
  projectListSchema,
  projectSchema,
  projectStateSchema,
  projectStateTemplateSchema,
  stakeholderSchema,
} from "./response";
import {
  conditionalUpdatePrerequisiteQuery,
  createDocumentLinkBody,
  createMilestoneBody,
  createPrerequisiteBody,
  createProjectBody,
  createProjectStateBody,
  createStakeholderBody,
  documentLinkParam,
  listProjectsQuery,
  milestoneParam,
  prerequisiteParam,
  projectParam,
  projectStateParam,
  reorderProjectsBody,
  resolveProjectKeyQuery,
  resolveProjectKeySchema,
  stakeholderParam,
  updateDocumentLinkBody,
  updateMilestoneBody,
  updatePrerequisiteBody,
  updatePrerequisiteQuery,
  updateProjectBody,
  updateProjectFieldsBody,
  updateProjectHealthBody,
  updateProjectOwnershipBody,
  updateProjectStateBody,
  updateStakeholderBody,
  workspaceIdQuery,
} from "./schema";
import { projectSeenOnlyViaWorkspaceRole } from "./see-all-only";

async function assertProjectCalendar(
  workspaceId: string,
  calendarId: string | null | undefined,
) {
  if (calendarId == null) return;
  const [calendar] = await db
    .select({ id: serviceCalendarTable.id })
    .from(serviceCalendarTable)
    .where(
      and(
        eq(serviceCalendarTable.id, calendarId),
        eq(serviceCalendarTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!calendar)
    throw new HTTPException(422, {
      message: "service_calendar_must_belong_to_workspace",
    });
}

function assertManagedServiceConfiguration(value: {
  kind: "project" | "managed_service";
  supportLevel: "L1" | "L2" | "L3" | null | undefined;
  serviceCalendarId: string | null | undefined;
}) {
  if (
    value.kind === "managed_service" &&
    (!value.supportLevel || !value.serviceCalendarId)
  ) {
    throw new HTTPException(422, {
      message:
        "PR-9: managed services require a support level and service calendar",
    });
  }
}

const listProjectsRoute = createRoute({
  method: "get",
  operationId: "listProjects",
  path: "/",
  tags: ["Projects"],
  summary: "List projects",
  description:
    "List a workspace's projects in sidebar order, each with rollup task statistics. Archived projects are excluded unless includeArchived is set.",
  middleware: [
    workspaceAccess.fromQuery(),
    requireWorkspaceCapability("project:read"),
    requireReachFilteredList,
  ] as const,
  request: { query: listProjectsQuery },
  responses: {
    200: jsonResponse("List of projects", projectListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
  },
});

const createProjectRoute = createRoute({
  method: "post",
  operationId: "createProject",
  path: "/",
  tags: ["Projects"],
  summary: "Create project",
  description:
    "Create a project in a workspace. The slug becomes the prefix of its task identifiers.",
  middleware: [
    workspaceAccess.fromBody(),
    requireWorkspaceCapability("project:create"),
    async (c, next) => {
      await next();
      if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
        return;
      const { id } = z
        .object({ id: z.string() })
        .parse(await c.res.clone().json());
      const row = await findLiveProject(db, c.get("workspaceId"), id);
      const reach = await callerReach(c, c.get("userId"));
      if (!row || !(await reach.reaches({ ...row, projectId: row.id })))
        throw new HTTPException(404, { message: "Project not found" });
    },
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createProjectBody } },
    },
  },
  responses: {
    200: jsonResponse("The created project", projectSchema),
    400: errorResponse("Invalid body, or workspace ID could not be determined"),
    403: errorResponse(
      "No workspace access, missing project:create permission, or instance_admin_required_for_new_customer_organisation",
    ),
    404: errorResponse(
      "The previously created project is no longer accessible",
    ),
    422: errorResponse(
      "PR-9, same-workspace service calendar, or customer organisation validation failed",
    ),
    409: errorResponse("That project slug is already taken"),
  },
});

const resolveProjectKeyRoute = createRoute({
  method: "get",
  operationId: "resolveProjectKey",
  path: "/by-key",
  tags: ["Projects"],
  summary: "Resolve a project key, including one it was renamed from",
  description:
    "Answers the project's current key for a key it holds or once held, so an old project link " +
    "can redirect after a rename. The caller's project reach applies exactly as for the project " +
    "list; an unknown key, a key of a project the caller cannot reach and a key of another " +
    "workspace all answer the same 404.",
  middleware: [
    workspaceAccess.fromQuery(),
    requireWorkspaceCapability("project:read"),
    requireReachFilteredList,
  ] as const,
  request: { query: resolveProjectKeyQuery },
  responses: {
    200: jsonResponse("The project's current key", resolveProjectKeySchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listCustomerOrganisationsRoute = createRoute({
  method: "get",
  operationId: "listProjectCustomerOrganisations",
  path: "/organisations",
  tags: ["Projects"],
  summary: "List customer organisations a new project may serve",
  description:
    "Active, live customer organisations (never the internal one), for the create-project " +
    "selector, each with the service calendar a new project for it inherits in this " +
    "workspace. Instance admins see all; other callers see only organisations served by a live or recoverable project in this workspace, or created by it. Requires project:create in the workspace.",
  middleware: [
    workspaceAccess.fromQuery(),
    // STRICT capability check, not the legacy `requireWorkspacePermission`: the legacy
    // statements give the default `member` role `project:create`, while the permission
    // matrix (rbac.md) grants it to owner/admin/manager only.
    requireWorkspaceCapability("project:create"),
  ] as const,
  request: { query: workspaceIdQuery },
  responses: {
    200: jsonResponse("Customer organisations", customerOrganisationListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse(
      "No workspace access, or missing project:create permission",
    ),
  },
});

const getProjectRoute = createRoute({
  method: "get",
  operationId: "getProject",
  path: "/{id}",
  tags: ["Projects"],
  summary: "Get project",
  description:
    "Get a single project by ID, with the warning-only composition rules it currently violates (PR-6, PR-7, PR-10).",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("Project details", projectDetailSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listProjectStatesRoute = createRoute({
  method: "get",
  operationId: "listProjectStates",
  path: "/{projectId}/states",
  tags: ["Projects"],
  summary: "List a project's active states",
  description:
    "Returns every active concrete project state, including empty board columns, in project order. " +
    "An archived state template remains represented while its concrete project state is active.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    // Strict canonical check, matching the declared `project:read` policy; never the
    // legacy better-auth statement map (#708).
    requireWorkspaceCapability("project:read"),
  ] as const,
  request: {
    params: z.object({ projectId: z.string() }),
    query: z.object({
      includeArchived: z.enum(["true", "false"]).optional(),
    }),
  },
  responses: {
    200: jsonResponse("The project's states", z.array(projectStateSchema)),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse("Missing project:read capability"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const reorderProjectsRoute = createRoute({
  method: "put",
  operationId: "reorderProjects",
  path: "/reorder",
  tags: ["Projects"],
  summary: "Reorder projects",
  description:
    "Set the sidebar order of reachable workspace projects. The given positions express relative order only; unreachable projects are unchanged.",
  middleware: [
    workspaceAccess.fromQuery(),
    requireWorkspacePermission({ project: ["update"] }),
    requireReachContext,
    requireProjectReorderOnReplay,
  ] as const,
  request: {
    query: workspaceIdQuery,
    body: {
      required: true,
      content: { "application/json": { schema: reorderProjectsBody } },
    },
  },
  responses: {
    // Reorder returns the plain project rows, without the list route's
    // rollup statistics.
    200: jsonResponse("The reordered projects", z.array(projectSchema)),
    400: errorResponse("Invalid body, or workspace ID could not be determined"),
    403: errorResponse(
      "No workspace access, or missing project:update permission",
    ),
    404: errorResponse("A project is missing or out of reach"),
    409: errorResponse("The saved project ordering result is unavailable"),
    422: errorResponse(
      "API and MCP keys can reorder at most 50 projects per call",
    ),
  },
});

// Sensitive fields need the live settings capability on fresh writes and on keyed replays.
async function assertProjectSettingsFieldAccess(
  c: Context,
  body: z.infer<typeof updateProjectBody>,
) {
  if (
    body.defaultCommentVisibility !== undefined ||
    body.kind !== undefined ||
    body.supportLevel !== undefined ||
    body.serviceCalendarId !== undefined ||
    body.managerId !== undefined ||
    body.startDate !== undefined ||
    body.endDate !== undefined ||
    body.defaultAssigneeId !== undefined
  ) {
    const userId = c.get("userId");
    if (!c.get("workspaceId") || !userId) {
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }
    const identity = await resolveCallerIdentity(c, userId);
    const projectReachFacts = c.get("projectReachFacts") as
      | ProjectReachFacts
      | undefined;
    const decision = projectReachFacts
      ? evaluateProjectRead(
          identity,
          "project:manage_settings",
          "project",
          projectReachFacts,
        )
      : null;
    if (!decision?.capable) {
      throw new HTTPException(403, {
        message:
          c.get("apiKey") && decision?.ownerCapable
            ? "Insufficient API key scope"
            : "Insufficient permissions",
      });
    }
  }
}

const updateProjectRoute = createRoute({
  method: "put",
  operationId: "updateProject",
  path: "/{id}",
  tags: ["Projects"],
  summary: "Update project",
  description:
    "Update a project. Only the supplied fields apply: an omitted field is unchanged, " +
    "and a body with no known field is invalid. name, icon, slug and description are " +
    "optional like the rest. There is no optimistic version: two writes to the same field " +
    "are last-writer-wins, and a client that sends all four base fields still overwrites " +
    "them. defaultCommentVisibility (CA-2), the engagement fields kind, supportLevel and " +
    "serviceCalendarId (#766), and managerId, startDate, endDate and defaultAssigneeId " +
    "(PR-6, PR-10, AS-11) are optional and each needs project:manage_settings. " +
    "parentId is never accepted here: re-parenting is PATCH /api/projects/{id}/ownership. " +
    "The generated request schema does not express the at-least-one-known-field rule: " +
    "the server returns 400 for an empty or unknown-only body.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    async (c, next) => {
      await next();
      if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
        return;
      const input = updateProjectBody.safeParse(await c.req.json());
      if (!input.success)
        throw new HTTPException(400, { message: "Invalid body" });
      await assertProjectSettingsFieldAccess(c, input.data);
    },
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated project", projectSchema),
    400: errorResponse("Invalid body, including a body with no known field"),
    403: errorResponse(
      "Missing project:update permission, or defaultCommentVisibility, kind, supportLevel or serviceCalendarId was sent without the project:manage_settings capability",
    ),
    404: errorResponse(
      "Project doesn't exist or doesn't belong to the specified workspace",
    ),
    422: errorResponse(
      "PR-9, same-workspace service calendar, manager or default assignee not an active roster member, end date before start date, or managed_service_has_no_end_date (a managed service takes no new end date)",
    ),
    409: errorResponse("That project slug is already taken"),
  },
});

const updateProjectFieldsRoute = createRoute({
  method: "patch",
  operationId: "updateProjectFields",
  path: "/{id}/fields",
  tags: ["Projects"],
  summary: "Edit project fields if they still match the expected values",
  description:
    "Send matching changes and expected objects. The server checks expected values under the project lock. Settings fields also need project:manage_settings.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
    requireLiveProjectOnReplay(),
    async (c, next) => {
      await next();
      if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed"))
        return;
      const input = updateProjectFieldsBody.safeParse(await c.req.json());
      if (!input.success)
        throw new HTTPException(400, { message: "Invalid body" });
      await assertProjectSettingsFieldAccess(c, input.data.changes);
    },
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectFieldsBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Applied project fields",
      z.object({
        projectId: z.string(),
        changedFields: z.array(z.string()),
      }),
    ),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project authority or API key scope"),
    404: errorResponse("Project not found"),
    409: errorResponse(
      "Project archived, slug taken or expected fields changed",
    ),
    422: errorResponse("Invalid project setting"),
  },
});

const projectHealthSchema = z.object({
  health: z.enum(["red", "amber", "green"]).nullable(),
});

const getProjectHealthRoute = createRoute({
  method: "get",
  operationId: "getProjectHealth",
  path: "/{id}/health",
  tags: ["Projects"],
  summary: "Get project health",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("Project health", projectHealthSchema),
    400: errorResponse("Unknown or unreachable project"),
    404: errorResponse("Project not found"),
  },
});

const updateProjectHealthRoute = createRoute({
  method: "patch",
  operationId: "updateProjectHealth",
  path: "/{id}/health",
  tags: ["Projects"],
  summary: "Set project health",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectHealthBody } },
    },
  },
  responses: {
    200: jsonResponse("Updated project health", projectHealthSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project not found"),
    409: errorResponse("Project archived or project health has changed"),
  },
});

const deleteProjectRoute = createRoute({
  method: "delete",
  operationId: "deleteProject",
  path: "/{id}",
  tags: ["Projects"],
  summary: "Delete project",
  description:
    "Soft-delete a project: it disappears from ordinary use immediately and, along " +
    "with its work items, comments, attachments and time entries, is eligible for " +
    "purge 30 days later, once the purge job (#198) exists. Archive it instead if " +
    "you just want it out of the way without starting that clock. Requests a durable " +
    "pending deletion (202); nothing changes until the requester approves it in a current " +
    "browser session by typing the exact project name and completing step-up.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["delete"] }),
  ] as const,
  request: { params: projectParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; project unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    401: errorResponse("No browser session"),
    403: errorResponse(
      "An API key or impersonation session (session_required), or missing project:delete permission",
    ),
    404: errorResponse("Project not found"),
    409: errorResponse("An equivalent deletion is already pending"),
  },
});

const archiveProjectRoute = createRoute({
  method: "put",
  operationId: "archiveProject",
  path: "/{id}/archive",
  tags: ["Projects"],
  summary:
    "Archive project (requires project reach, project:archive and workspace-level project:update)",
  description:
    "Hide a project from the default list without deleting it. Reversible with unarchive.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateArchiveProjectReplay,
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("The archived project", projectSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse(
      "Project reach, project:archive and workspace-level project:update are required; API keys also need the project:update scope",
    ),
    404: errorResponse(
      "Project doesn't exist or doesn't belong to the specified workspace",
    ),
    409: errorResponse("The saved project replay result is unavailable"),
  },
});

const unarchiveProjectRoute = createRoute({
  method: "put",
  operationId: "unarchiveProject",
  path: "/{id}/unarchive",
  tags: ["Projects"],
  summary:
    "Unarchive project (requires project reach, project:archive and workspace-level project:update)",
  description: "Return an archived project to the default list.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateUnarchiveProjectReplay,
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("The restored project", projectSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse(
      "Project reach, project:archive and workspace-level project:update are required; API keys also need the project:update scope",
    ),
    404: errorResponse(
      "Project doesn't exist or doesn't belong to the specified workspace",
    ),
    409: errorResponse("The saved project replay result is unavailable"),
  },
});

const restoreProjectRoute = createRoute({
  method: "put",
  operationId: "restoreProject",
  path: "/{id}/restore",
  tags: ["Projects"],
  summary:
    "Restore a soft-deleted project (requires project reach, project:archive and workspace-level project:update)",
  description:
    "Return a soft-deleted project to ordinary use during its 30-day recovery window. " +
    "A soft-deleted or archived parent must be restored first. The project's prior " +
    "archive state is preserved.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateRestoreProjectReplay,
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("The restored project", projectSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse(
      "Project reach, project:archive and workspace-level project:update are required; API keys also need the project:update scope",
    ),
    404: errorResponse("Project not found or out of reach"),
    409: errorResponse(
      "The 30-day restore window passed or the parent project must be restored first",
    ),
  },
});

// Project-scoped writes retain the workspace and API-key gates as well as project reach.

const listMilestonesRoute = createRoute({
  method: "get",
  operationId: "listMilestones",
  path: "/{id}/milestones",
  tags: ["Projects"],
  summary: "List a project's milestones",
  description: "Name, date, reached -- ordered by date.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("The project's milestones", z.array(milestoneSchema)),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const requireMilestoneOnReplay: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed")) return;
  const { id: projectId } = projectParam.parse(c.req.param());
  const { id } = z.object({ id: z.string() }).parse(await c.res.clone().json());
  if (!(await findMilestone(db, projectId, id)))
    throw new HTTPException(404, { message: "Milestone not found" });
};

const createMilestoneRoute = createRoute({
  method: "post",
  operationId: "createMilestone",
  path: "/{id}/milestones",
  tags: ["Projects"],
  summary: "Create a milestone",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    requireMilestoneOnReplay,
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: createMilestoneBody } },
    },
  },
  responses: {
    200: jsonResponse("The created milestone", milestoneSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project not found"),
  },
});

const updateMilestoneRoute = createRoute({
  method: "patch",
  operationId: "updateMilestone",
  path: "/{id}/milestones/{milestoneId}",
  tags: ["Projects"],
  summary: "Update a milestone",
  description:
    "Partial update. `reached: true` marks it reached now; `reached: false` clears it.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    requireMilestoneOnReplay,
  ] as const,
  request: {
    params: milestoneParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateMilestoneBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated milestone", milestoneSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or milestone not found"),
    409: errorResponse("Project archived or milestone has changed"),
  },
});

const deleteMilestoneRoute = createRoute({
  method: "delete",
  operationId: "deleteMilestone",
  path: "/{id}/milestones/{milestoneId}",
  tags: ["Projects"],
  summary: "Delete a milestone",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
  ] as const,
  request: { params: milestoneParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; milestone unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse(
      "Unknown project, or its workspace could not be determined",
    ),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or milestone not found"),
    409: errorResponse("An equivalent deletion is already pending"),
  },
});

const projectResourceKinds = [
  "prerequisites",
  "stakeholders",
  "document-links",
] as const;

function projectResourcePage<T extends { id: string }>(
  rows: T[],
  limit: number,
) {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

const projectResourcePageRoute = createRoute({
  method: "get",
  operationId: "listProjectResourcePage",
  path: "/{id}/resources/{kind}",
  tags: ["Projects"],
  summary:
    "Page through a project's prerequisites, stakeholders, or document links",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: {
    params: projectParam.extend({ kind: z.enum(projectResourceKinds) }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z
        .string()
        .min(1)
        .max(128)
        .refine((value) => !value.includes("\u0000"))
        .optional(),
    }),
  },
  responses: {
    200: jsonResponse(
      "Project resource page",
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("prerequisites"),
          items: z.array(prerequisiteSchema),
          nextCursor: z.string().nullable(),
        }),
        z.object({
          kind: z.literal("stakeholders"),
          items: z.array(
            stakeholderSchema
              .omit({ role: true })
              .extend({ stakeholderRole: z.string() }),
          ),
          nextCursor: z.string().nullable(),
        }),
        z.object({
          kind: z.literal("document-links"),
          items: z.array(documentLinkSchema),
          nextCursor: z.string().nullable(),
        }),
      ]),
    ),
    400: errorResponse("Invalid query or project ID"),
    403: errorResponse("Missing project:read capability"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listPrerequisitesRoute = createRoute({
  method: "get",
  operationId: "listPrerequisites",
  path: "/{id}/prerequisites",
  tags: ["Projects"],
  summary: "List a project's prerequisites",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse(
      "The project's prerequisites",
      z.array(prerequisiteSchema),
    ),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const replayTimestamp = z.string().datetime({ offset: true });
const replayedCreatedPrerequisite = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  ownerSide: z.enum(["us", "customer", "both"]),
  dueDate: replayTimestamp.nullable(),
  isBlocking: z.boolean(),
  completedAt: replayTimestamp.nullable(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

function sameInstant(left: string, right: Date): boolean {
  return Date.parse(left) === right.getTime();
}

function unavailableCreatedPrerequisiteReplay(): never {
  throw new HTTPException(409, {
    message: "prerequisite_replay_result_unavailable",
  });
}

const requireCreatedPrerequisiteOnReplay: MiddlewareHandler = async (
  c,
  next,
) => {
  await next();
  if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed")) return;
  const { id: projectId } = projectParam.parse(c.req.param());
  const input = createPrerequisiteBody.safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400, { message: "Invalid body" });
  let stored: unknown;
  try {
    stored = await c.res.clone().json();
  } catch {
    unavailableCreatedPrerequisiteReplay();
  }
  const receipt = replayedCreatedPrerequisite.safeParse(stored);
  if (!receipt.success) unavailableCreatedPrerequisiteReplay();
  const expectedDueDate = input.data.dueDate ?? null;
  if (
    receipt.data.projectId !== projectId ||
    receipt.data.title !== input.data.title ||
    receipt.data.ownerSide !== input.data.ownerSide ||
    receipt.data.isBlocking !== (input.data.isBlocking ?? false) ||
    receipt.data.completedAt !== null ||
    (receipt.data.dueDate === null) !== (expectedDueDate === null) ||
    (receipt.data.dueDate !== null &&
      expectedDueDate !== null &&
      !sameInstant(receipt.data.dueDate, expectedDueDate))
  )
    unavailableCreatedPrerequisiteReplay();
  const row = await findPrerequisiteByProjectAndId(
    db,
    projectId,
    receipt.data.id,
  );
  if (!row) throw new HTTPException(404, { message: "Prerequisite not found" });
};

const createPrerequisiteRoute = createRoute({
  method: "post",
  operationId: "createPrerequisite",
  path: "/{id}/prerequisites",
  tags: ["Projects"],
  summary: "Create a prerequisite",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    requireCreatedPrerequisiteOnReplay,
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: createPrerequisiteBody } },
    },
  },
  responses: {
    200: jsonResponse("The created prerequisite", prerequisiteSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project not found"),
    409: errorResponse("Stored prerequisite creation replay is unavailable"),
  },
});

const requirePrerequisiteOnReplay: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed")) return;
  const { id, prerequisiteId } = prerequisiteParam.parse(c.req.param());
  const row = await findPrerequisiteByProjectAndId(db, id, prerequisiteId);
  if (!row) throw new HTTPException(404, { message: "Prerequisite not found" });
};

const updatePrerequisiteRoute = createRoute({
  method: "patch",
  operationId: "updatePrerequisite",
  path: "/{id}/prerequisites/{prerequisiteId}",
  tags: ["Projects"],
  summary: "Update a prerequisite",
  description:
    "Partial update. `completed: true` ticks it off now; `completed: false` clears it. " +
    "`PR-11`: there is no portal route onto this table, so ticking off is staff-only " +
    "structurally, not by an application-level check here.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    requirePrerequisiteOnReplay,
  ] as const,
  request: {
    params: prerequisiteParam,
    query: updatePrerequisiteQuery,
    body: {
      required: true,
      content: { "application/json": { schema: updatePrerequisiteBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated prerequisite", prerequisiteSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or prerequisite not found"),
    409: errorResponse("Project archived or prerequisite has changed"),
  },
});

const conditionalUpdatePrerequisiteRoute = createRoute({
  method: "patch",
  operationId: "conditionalUpdatePrerequisite",
  path: "/{id}/prerequisites/{prerequisiteId}/conditional",
  tags: ["Projects"],
  summary: "Conditionally update a prerequisite",
  description:
    "Updates a prerequisite only when expectedUpdatedAt matches its current revision.",
  middleware: updatePrerequisiteRoute.middleware,
  request: {
    params: prerequisiteParam,
    query: conditionalUpdatePrerequisiteQuery,
    body: {
      required: true,
      content: { "application/json": { schema: updatePrerequisiteBody } },
    },
  },
  responses: updatePrerequisiteRoute.responses,
});

const deletePrerequisiteRoute = createRoute({
  method: "delete",
  operationId: "deletePrerequisite",
  path: "/{id}/prerequisites/{prerequisiteId}",
  tags: ["Projects"],
  summary: "Delete a prerequisite",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
  ] as const,
  request: { params: prerequisiteParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; prerequisite unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse(
      "Unknown project, or its workspace could not be determined",
    ),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or prerequisite not found"),
    409: errorResponse("An equivalent deletion is already pending"),
  },
});

const listStakeholdersRoute = createRoute({
  method: "get",
  operationId: "listStakeholders",
  path: "/{id}/stakeholders",
  tags: ["Projects"],
  summary: "List a project's stakeholders",
  description: "Ordered by escalation order.",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse("The project's stakeholders", z.array(stakeholderSchema)),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const addStakeholderRoute = createRoute({
  method: "post",
  operationId: "addStakeholder",
  path: "/{id}/stakeholders",
  tags: ["Projects"],
  summary: "Add a stakeholder",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateAddStakeholderReplay,
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: createStakeholderBody } },
    },
  },
  responses: {
    200: jsonResponse("The added stakeholder", stakeholderSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or person not found"),
    409: errorResponse(
      "The project is archived, or the saved stakeholder replay result is unavailable",
    ),
  },
});

const updateStakeholderRoute = createRoute({
  method: "patch",
  operationId: "updateStakeholder",
  path: "/{id}/stakeholders/{stakeholderId}",
  tags: ["Projects"],
  summary: "Update a stakeholder",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateUpdateStakeholderReplay,
  ] as const,
  request: {
    params: stakeholderParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateStakeholderBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated stakeholder", stakeholderSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or stakeholder not found"),
  },
});

const standDownStakeholderRoute = createRoute({
  method: "post",
  operationId: "standDownStakeholder",
  path: "/{id}/stakeholders/{stakeholderId}/stand-down",
  tags: ["Projects"],
  summary: "Stand down a stakeholder",
  description:
    "PR-12: stood down, never deleted -- removed from counts and pickers, keeps history.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateStandDownStakeholderReplay,
  ] as const,
  request: { params: stakeholderParam },
  responses: {
    200: jsonResponse("The stood-down stakeholder", stakeholderSchema),
    400: errorResponse(
      "Unknown project, or its workspace could not be determined",
    ),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or stakeholder not found"),
  },
});

const listDocumentLinksRoute = createRoute({
  method: "get",
  operationId: "listDocumentLinks",
  path: "/{id}/document-links",
  tags: ["Projects"],
  summary: "List a project's document links",
  middleware: [
    workspaceAccess.fromProject("id", { requireProjectReach: true }),
  ] as const,
  request: { params: projectParam },
  responses: {
    200: jsonResponse(
      "The project's document links",
      z.array(documentLinkSchema),
    ),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const requireCreatedDocumentLinkOnReplay: MiddlewareHandler = async (
  c,
  next,
) => {
  await next();
  if (c.res.status !== 200 || !c.res.headers.has("idempotent-replayed")) return;
  const { id: projectId } = projectParam.parse(c.req.param());
  const input = createDocumentLinkBody.safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400, { message: "Invalid body" });
  let stored: unknown;
  try {
    stored = await c.res.clone().json();
  } catch {
    unavailableCreatedDocumentLinkReplay();
  }
  const receipt = replayedCreatedDocumentLink.safeParse(stored);
  if (!receipt.success) unavailableCreatedDocumentLinkReplay();
  if (!createdDocumentLinkReceiptMatches(input.data, receipt.data, projectId))
    unavailableCreatedDocumentLinkReplay();
  const row = await findDocumentLinkByProjectAndId(
    db,
    projectId,
    receipt.data.id,
  );
  if (!row)
    throw new HTTPException(404, { message: "Document link not found" });
};

const addDocumentLinkRoute = createRoute({
  method: "post",
  operationId: "addDocumentLink",
  path: "/{id}/document-links",
  tags: ["Projects"],
  summary: "Add a document link",
  description:
    "Adds an entry to the project's Documents register: a link, never a copy, with a type " +
    "(contract, sow, design, handover or other) and an optional description. Customer " +
    "visibility is off by default. Audited as document_link.created.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    requireLiveProjectOnReplay(),
    requireCreatedDocumentLinkOnReplay,
  ] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: createDocumentLinkBody } },
    },
  },
  responses: {
    200: jsonResponse("The added document link", documentLinkSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project not found"),
    409: errorResponse("Stored document link creation replay is unavailable"),
  },
});

const updateDocumentLinkRoute = createRoute({
  method: "patch",
  operationId: "updateDocumentLink",
  path: "/{id}/document-links/{documentLinkId}",
  tags: ["Projects"],
  summary: "Edit a document link",
  description:
    "Edits the title, address, type, description or customer visibility of one Documents " +
    "entry of this project. Audited as document_link.updated.",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateUpdateDocumentLinkReplay,
  ] as const,
  request: {
    params: documentLinkParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateDocumentLinkBody } },
    },
  },
  responses: {
    200: jsonResponse("The edited document link", documentLinkSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or document link not found"),
    409: errorResponse("Replayed document link receipt is unavailable"),
  },
});

const deleteDocumentLinkRoute = createRoute({
  method: "delete",
  operationId: "deleteDocumentLink",
  path: "/{id}/document-links/{documentLinkId}",
  tags: ["Projects"],
  summary: "Delete a document link",
  middleware: [
    workspaceAccess.fromProject("id", {
      requireProjectReach: true,
      deferApiKeyCapability: true,
    }),
    requireWorkspacePermission({ project: ["update"] }),
  ] as const,
  request: { params: documentLinkParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; document link unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse(
      "Unknown project, or its workspace could not be determined",
    ),
    403: errorResponse("Missing project:update permission"),
    404: errorResponse("Project or document link not found"),
    409: errorResponse("An equivalent deletion is already pending"),
  },
});

const project = apiRouter<
  BaseVariables & {
    workspaceId: string;
    projectReachFacts?: ProjectReachFacts;
  }
>()
  .openapi(listCustomerOrganisationsRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const session = c.get("session") as {
      impersonatedBy?: string | null;
    } | null;
    const instanceAdmin =
      !!session &&
      !c.get("apiKey") &&
      !session.impersonatedBy &&
      (await isCurrentInstanceAdmin(c.get("userId")));
    const [workspace] = await db
      .select({
        defaultServiceCalendarId: workspaceTable.defaultServiceCalendarId,
      })
      .from(workspaceTable)
      .where(eq(workspaceTable.id, workspaceId))
      .limit(1);
    const rows = await listServableCustomerOrganisations(
      db,
      workspaceId,
      instanceAdmin,
    );
    return c.json(
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        inheritedServiceCalendarId: inheritedServiceCalendarId({
          organisationDefault:
            row.defaultWorkspaceId === null
              ? undefined
              : { serviceCalendarId: row.defaultServiceCalendarId },
          workspaceDefaultCalendarId:
            workspace?.defaultServiceCalendarId ?? null,
        }),
      })),
      200,
    );
  })
  .openapi(resolveProjectKeyRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const { key } = c.req.valid("query");
    // One answer for every failure (unknown, renamed-away but out of reach, another workspace's,
    // deleted), so the route cannot be used to enumerate keys.
    const notFound = () =>
      new HTTPException(404, { message: "Project not found" });
    // Reach is computed before the key is looked up, so every path does the same work.
    const reachable = await listReachOf(c).reachableProjectIds([workspaceId]);
    if (key.includes("\u0000")) throw notFound();
    const found = await findCurrentSlugByClaim(db, workspaceId, key);
    if (!found || !reachable.includes(found.id)) throw notFound();
    return c.json({ slug: found.slug }, 200);
  })
  .openapi(listProjectsRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const { includeArchived, includeDeleted } = c.req.valid("query");
    const reach = listReachOf(c);
    const reachableProjectIds = await reach.reachableProjectIds([workspaceId], {
      includeDeleted: includeDeleted === "true",
    });
    const reachable = new Set(reachableProjectIds);
    const readableProjectIds = apiKeyScopeSatisfies(c.get("apiKey"), {
      work_item: ["read"],
    })
      ? (
          await Promise.all(
            (
              await reach.projectFactsFor([workspaceId])
            )
              .filter(
                (project) =>
                  reachable.has(project.id) &&
                  !project.deleted &&
                  !project.archived,
              )
              .map(async (project) =>
                (await reach.can("work_item:read", {
                  projectId: project.id,
                  workspaceId,
                  organisationId: project.organisationId,
                }))
                  ? project.id
                  : null,
              ),
          )
        ).filter((id): id is string => id !== null)
      : [];
    const projects = await getProjectsCtrl(
      workspaceId,
      includeArchived === "true",
      reachableProjectIds,
      includeDeleted === "true",
      readableProjectIds,
    );
    const facts = new Map(
      (await reach.projectFactsFor([workspaceId])).map((fact) => [
        fact.id,
        fact,
      ]),
    );
    return c.json(
      projects.map((project) => {
        const fact = facts.get(project.id);
        return {
          ...project,
          canJoin:
            reach.identity?.credential === "session" &&
            Boolean(
              fact && projectSeenOnlyViaWorkspaceRole(reach.identity, fact),
            ),
          seenOnlyViaWorkspaceRole: fact
            ? projectSeenOnlyViaWorkspaceRole(reach.identity, fact)
            : false,
        };
      }),
      200,
    );
  })
  .openapi(createProjectRoute, async (c) => {
    const {
      name,
      icon,
      slug,
      kind,
      supportLevel,
      serviceCalendarId,
      organisationId,
    } = c.req.valid("json");
    const workspaceId = c.get("workspaceId");
    await assertProjectCalendar(workspaceId, serviceCalendarId);
    try {
      const newProject = await createProjectCtrl(
        workspaceId,
        name,
        icon,
        slug,
        {
          kind,
          supportLevel: supportLevel ?? null,
          serviceCalendarId,
          organisationId: organisationId ?? null,
        },
        c.get("userId"),
        c.get("apiKey")?.id,
        Boolean(c.get("session")) &&
          !c.get("apiKey") &&
          !(c.get("session") as { impersonatedBy?: string | null } | null)
            ?.impersonatedBy,
        idempotentWriteReservation(c),
      );
      return c.json(newProject, 200);
    } catch (error) {
      if (error instanceof InvalidProjectOrganisationError) {
        throw new HTTPException(422, { message: error.message });
      }
      if (error instanceof ProjectSlugTakenError) {
        throw new HTTPException(409, {
          message: "That project slug is already taken",
        });
      }
      throw error;
    }
  })
  .openapi(getProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const projectData = await getProjectCtrl(id, workspaceId);
    return c.json(
      {
        ...projectData,
        compositionWarnings: compositionWarnings({
          managerId: projectData.managerId,
          startDate: projectData.startDate,
          memberCount: await countProjectRosterRows(db, id),
        }),
      },
      200,
    );
  })
  .openapi(getProjectHealthRoute, async (c) => {
    const { id } = c.req.valid("param");
    const row = await findProjectHealth(db, c.get("workspaceId"), id);
    if (!row) throw new HTTPException(404, { message: "Project not found" });
    return c.json(projectHealthSchema.parse(row), 200);
  })
  .openapi(updateProjectHealthRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const health = body.changes ? body.changes.health : body.health;
    if (health === undefined)
      throw new HTTPException(400, { message: "Project health is required" });
    const workspaceId = c.get("workspaceId");
    const reservation = idempotentWriteReservation(c);
    const result = await db.transaction(async (tx) => {
      const [before] = await tx
        .select({
          health: projectTable.health,
          organisationId: projectTable.organisationId,
          archivedAt: projectTable.archivedAt,
        })
        .from(projectTable)
        .where(
          and(
            eq(projectTable.id, id),
            eq(projectTable.workspaceId, workspaceId),
            isNull(projectTable.deletedAt),
          ),
        )
        .for("update")
        .limit(1);
      if (!before)
        throw new HTTPException(404, { message: "Project not found" });
      if (before.archivedAt != null)
        throw new HTTPException(409, { message: "Project is archived" });
      if (body.expected && body.expected.health !== before.health)
        throw new HTTPException(409, {
          message:
            "Project health changed. Read current health before retrying.",
        });
      if (before.health === health) {
        await completeIdempotentWrite(tx, reservation, { health });
        return { health, auditFailed: false };
      }
      const [updated] = await tx
        .update(projectTable)
        .set({ health })
        .where(
          and(
            eq(projectTable.id, id),
            eq(projectTable.workspaceId, workspaceId),
            isNull(projectTable.deletedAt),
          ),
        )
        .returning({ health: projectTable.health });
      if (!updated)
        throw new HTTPException(404, { message: "Project not found" });
      const auditFailed = await appendAuditSavepoint(tx, {
        ...requestAuditActor(c),
        workspaceId,
        projectId: id,
        organisationId: before.organisationId,
        action: "project.general_settings_updated",
        entityType: "project",
        entityId: id,
        after: { changedFields: ["health"] },
      });
      await completeIdempotentWrite(tx, reservation, {
        health: updated.health,
      });
      return { health: updated.health, auditFailed };
    });
    if (result.auditFailed)
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    return c.json(projectHealthSchema.parse({ health: result.health }), 200);
  })
  .openapi(reorderProjectsRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const { projects } = c.req.valid("json");
    const reachable = await listReachOf(c).reachableProjectIds([workspaceId]);
    const reordered = await reorderProjectsCtrl(
      workspaceId,
      projects,
      reachable,
      idempotentWriteReservation(c),
      { enforceKeyBulkLimit: Boolean(c.get("apiKey")) },
    );
    return c.json(reordered, 200);
  })
  .openapi(updateProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const { name, icon, slug, description } = body;
    const workspaceId = c.get("workspaceId");
    // CA-2: `defaultCommentVisibility` is a project setting, so sending it needs the
    // STRICT canonical `project:manage_settings` capability -- never the legacy
    // better-auth map this route's `project:update` middleware reads (#708: that map
    // grants more than rbac.md's matrix). The check runs after body validation (route
    // middleware runs before the validators) and BEFORE any read or write, so a caller
    // without it changes nothing. An API key must also carry the `project:manage_settings`
    // scope; `assertCallerHasCapability` intersects the role with the key. A caller who
    // omits the field is not asked for the capability, so today's update behaviour stands.
    // #766: `kind`, `supportLevel` and `serviceCalendarId` drive SLA computation and are
    // "SLA and calendar assignment" in rbac.md, so they take the same strict check.
    await assertProjectSettingsFieldAccess(c, body);
    const [current] = await db
      .select({
        kind: projectTable.kind,
        supportLevel: projectTable.supportLevel,
        serviceCalendarId: projectTable.serviceCalendarId,
        serviceCalendarMode: projectTable.serviceCalendarMode,
      })
      .from(projectTable)
      .where(
        and(
          eq(projectTable.id, id),
          eq(projectTable.workspaceId, workspaceId),
          isNull(projectTable.deletedAt),
        ),
      )
      .limit(1);
    if (!current)
      throw new HTTPException(404, { message: "Project not found" });
    const [workspaceDefaults] = await db
      .select({
        defaultServiceCalendarId: workspaceTable.defaultServiceCalendarId,
      })
      .from(workspaceTable)
      .where(eq(workspaceTable.id, workspaceId))
      .limit(1);
    if (!workspaceDefaults)
      throw new HTTPException(404, { message: "Workspace not found" });
    const configuration = {
      kind: body.kind ?? (current.kind as "project" | "managed_service"),
      supportLevel:
        body.supportLevel === undefined
          ? (current.supportLevel as "L1" | "L2" | "L3" | null)
          : body.supportLevel,
      serviceCalendarId:
        body.serviceCalendarId === undefined
          ? current.serviceCalendarId
          : body.serviceCalendarId,
      serviceCalendarMode:
        body.serviceCalendarId === undefined
          ? current.serviceCalendarMode
          : ("override" as const),
      defaultCommentVisibility: body.defaultCommentVisibility,
    };
    const effectiveServiceCalendarId = resolveProjectServiceCalendarId({
      mode: configuration.serviceCalendarMode as "inherit" | "override",
      overrideId: configuration.serviceCalendarId,
      workspaceDefaultId: workspaceDefaults.defaultServiceCalendarId,
    });
    assertManagedServiceConfiguration({
      ...configuration,
      serviceCalendarId: effectiveServiceCalendarId,
    });
    await assertProjectCalendar(workspaceId, configuration.serviceCalendarId);
    try {
      const updatedProject = await updateProjectCtrl(
        id,
        name,
        icon,
        slug,
        description,
        workspaceId,
        // Write only the engagement fields the caller SENT. `configuration` above merges
        // the stored values for PR-9 validation; writing that merge back would let a
        // plain `project:update` rename revert a concurrent `project:manage_settings`
        // change it read before (#767 security review, finding 2).
        {
          kind: body.kind,
          supportLevel: body.supportLevel,
          serviceCalendarId: body.serviceCalendarId,
          serviceCalendarMode:
            body.serviceCalendarId === undefined ? undefined : "override",
          defaultCommentVisibility: body.defaultCommentVisibility,
          managerId: body.managerId,
          startDate: body.startDate,
          endDate: body.endDate,
          defaultAssigneeId: body.defaultAssigneeId,
        },
        requestAuditActor(c),
      );
      return c.json(updatedProject, 200);
    } catch (error) {
      if (error instanceof ProjectSlugTakenError) {
        throw new HTTPException(409, {
          message: "That project slug is already taken",
        });
      }
      throw error;
    }
  })
  .openapi(updateProjectFieldsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    await assertProjectSettingsFieldAccess(c, input.changes);
    try {
      const result = await updateProjectFields(
        id,
        c.get("workspaceId"),
        input,
        requestAuditActor(c),
        idempotentWriteReservation(c),
      );
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof ProjectSlugTakenError)
        throw new HTTPException(409, {
          message: "That project slug is already taken",
        });
      throw error;
    }
  })
  .openapi(deleteProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: PROJECT_DELETION_ROUTE,
      targetType: "project",
      id,
      workspaceId: c.get("workspaceId"),
      projectId: id,
    });
    return c.json(pending, 202);
  })
  .openapi(archiveProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const archivedProject = await archiveProjectCtrl(id, workspaceId, {
      userId: c.get("userId"),
      apiKeyId: c.get("apiKey")?.id,
    });
    return c.json(archivedProject, 200);
  })
  .openapi(unarchiveProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const unarchivedProject = await unarchiveProjectCtrl(id, workspaceId);
    return c.json(unarchivedProject, 200);
  })
  .openapi(restoreProjectRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const restoredProject = await restoreProjectCtrl(
      id,
      workspaceId,
      c.get("userId"),
      c.get("apiKey") ? "api_key" : "person",
    );
    return c.json(restoredProject, 200);
  })
  .openapi(listMilestonesRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const milestones = await listMilestonesCtrl(id, workspaceId);
    return c.json(milestones, 200);
  })
  .openapi(createMilestoneRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const created = await createMilestoneCtrl(
      id,
      workspaceId,
      body,
      documentLinkActorOf(c),
      idempotentWriteReservation(c),
    );
    return c.json(created, 200);
  })
  .openapi(updateMilestoneRoute, async (c) => {
    const { id, milestoneId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const updated = await updateMilestoneCtrl(
      id,
      milestoneId,
      workspaceId,
      body.changes && body.expected
        ? { changes: body.changes, expected: body.expected }
        : {
            name: body.name,
            date: body.date,
            reached: body.reached,
            customerVisible: body.customerVisible,
          },
      documentLinkActorOf(c),
      idempotentWriteReservation(c),
    );
    return c.json(updated, 200);
  })
  .openapi(deleteMilestoneRoute, async (c) => {
    const { id, milestoneId } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: MILESTONE_DELETION_ROUTE,
      targetType: "milestone",
      id: milestoneId,
      workspaceId: c.get("workspaceId"),
      projectId: id,
    });
    return c.json(pending, 202);
  })
  .openapi(projectResourcePageRoute, async (c) => {
    const { id, kind } = c.req.valid("param");
    const { limit, cursor } = c.req.valid("query");
    const workspaceId = c.get("workspaceId");
    const page = { cursor, limit: limit + 1 };
    switch (kind) {
      case "prerequisites":
        return c.json(
          {
            kind,
            ...projectResourcePage(
              await listPrerequisitesCtrl(id, workspaceId, page),
              limit,
            ),
          },
          200,
        );
      case "stakeholders": {
        const rows = await listStakeholdersCtrl(id, workspaceId, page);
        const { items, nextCursor } = projectResourcePage(rows, limit);
        // The role is an authored label, not a workspace or project permission role.
        return c.json(
          {
            kind,
            items: items.map(({ role, ...row }) => ({
              ...row,
              stakeholderRole: role,
            })),
            nextCursor,
          },
          200,
        );
      }
      case "document-links":
        return c.json(
          {
            kind,
            ...projectResourcePage(
              await listDocumentLinksCtrl(id, workspaceId, page),
              limit,
            ),
          },
          200,
        );
    }
  })
  .openapi(listPrerequisitesRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const prerequisites = await listPrerequisitesCtrl(id, workspaceId);
    return c.json(prerequisites, 200);
  })
  .openapi(createPrerequisiteRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const created = await createPrerequisiteCtrl(
      id,
      workspaceId,
      body,
      idempotentWriteReservation(c),
    );
    return c.json(created, 200);
  })
  .openapi(updatePrerequisiteRoute, async (c) => {
    const { id, prerequisiteId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const query = c.req.valid("query");
    const result = await updatePrerequisiteCtrl(
      id,
      prerequisiteId,
      workspaceId,
      body,
      query.expectedUpdatedAt,
      idempotentWriteReservation(c),
      { ...requestAuditActor(c), traceId: ensurePolicyRequestId(c) },
    );
    if (result.auditFailed)
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    return c.json(result.updated, 200);
  })
  .openapi(conditionalUpdatePrerequisiteRoute, async (c) => {
    const { id, prerequisiteId } = c.req.valid("param");
    const body = c.req.valid("json");
    const query = c.req.valid("query");
    const result = await updatePrerequisiteCtrl(
      id,
      prerequisiteId,
      c.get("workspaceId"),
      body,
      query.expectedUpdatedAt,
      idempotentWriteReservation(c),
      { ...requestAuditActor(c), traceId: ensurePolicyRequestId(c) },
    );
    if (result.auditFailed)
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    return c.json(result.updated, 200);
  })
  .openapi(deletePrerequisiteRoute, async (c) => {
    const { id, prerequisiteId } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: PREREQUISITE_DELETION_ROUTE,
      targetType: "prerequisite",
      id: prerequisiteId,
      workspaceId: c.get("workspaceId"),
      projectId: id,
    });
    return c.json(pending, 202);
  })
  .openapi(listStakeholdersRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const stakeholders = await listStakeholdersCtrl(id, workspaceId);
    return c.json(stakeholders, 200);
  })
  .openapi(addStakeholderRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const created = await addStakeholderCtrl(
      id,
      workspaceId,
      body,
      idempotentWriteReservation(c),
    );
    return c.json(created, 200);
  })
  .openapi(updateStakeholderRoute, async (c) => {
    const { id, stakeholderId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const updated = await updateStakeholderCtrl(
      id,
      stakeholderId,
      workspaceId,
      body,
      idempotentWriteReservation(c),
    );
    return c.json(updated, 200);
  })
  .openapi(standDownStakeholderRoute, async (c) => {
    const { id, stakeholderId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const updated = await standDownStakeholderCtrl(
      id,
      stakeholderId,
      workspaceId,
      idempotentWriteReservation(c),
    );
    return c.json(updated, 200);
  })
  .openapi(listDocumentLinksRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const documentLinks = await listDocumentLinksCtrl(id, workspaceId);
    return c.json(documentLinks, 200);
  })
  .openapi(addDocumentLinkRoute, async (c) => {
    const { id } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const body = c.req.valid("json");
    const created = await addDocumentLinkCtrl(
      id,
      workspaceId,
      body,
      documentLinkActorOf(c),
      idempotentWriteReservation(c),
    );
    return c.json(created, 200);
  })
  .openapi(updateDocumentLinkRoute, async (c) => {
    const { id, documentLinkId } = c.req.valid("param");
    const updated = await updateDocumentLinkCtrl(
      id,
      documentLinkId,
      c.get("workspaceId"),
      c.req.valid("json"),
      documentLinkActorOf(c),
      idempotentWriteReservation(c),
    );
    return c.json(updated, 200);
  })
  .openapi(deleteDocumentLinkRoute, async (c) => {
    const { id, documentLinkId } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: DOCUMENT_LINK_DELETION_ROUTE,
      targetType: "document_link",
      id: documentLinkId,
      workspaceId: c.get("workspaceId"),
      projectId: id,
    });
    return c.json(pending, 202);
  });

export default project;

const listProjectStateTemplatesRoute = createRoute({
  method: "get",
  operationId: "listProjectStateTemplates",
  path: "/{projectId}/state-templates",
  tags: ["Projects"],
  summary: "List the workspace state templates a project can adopt",
  description:
    "PR-17: the workspace's active state templates, each flagged with whether this project " +
    "already has a state for it and whether a workflow gives it an outbound transition.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: jsonResponse("State templates", z.array(projectStateTemplateSchema)),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse("Missing project:read capability"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const createProjectStateRoute = createRoute({
  method: "post",
  operationId: "createProjectState",
  path: "/{projectId}/states",
  tags: ["Projects"],
  summary: "Create a project state from a workspace template",
  description:
    "PR-17: add a concrete state mapped to a workspace state template, appended last. " +
    "Refused (422) when no workflow used by the workspace's work item types has a " +
    "transition out of the template (WF-2); 409 when the project already has one. " +
    "Returns the project's active states. Needs project:manage_settings.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateCreateProjectStateReplay,
  ] as const,
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      required: true,
      content: { "application/json": { schema: createProjectStateBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The project's active states",
      z.array(projectStateSchema),
    ),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:manage_settings capability"),
    404: errorResponse("Project not found or out of reach"),
    409: errorResponse("The project already has a state for that template"),
    422: errorResponse("Template unknown, or no workflow transition out of it"),
  },
});

const updateProjectStateRoute = createRoute({
  method: "patch",
  operationId: "updateProjectState",
  path: "/{projectId}/states/{stateId}",
  tags: ["Projects"],
  summary: "Reorder or re-default a project state",
  description:
    "PR-17: move a state to a new position and/or make it the project's default state. " +
    "Returns the project's active states. Needs project:manage_settings.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateUpdateProjectStateReplay,
  ] as const,
  request: {
    params: projectStateParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectStateBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The project's active states",
      z.array(projectStateSchema),
    ),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:manage_settings capability"),
    404: errorResponse("Project or state not found, or project out of reach"),
  },
});

const archiveProjectStateRoute = createRoute({
  method: "put",
  operationId: "archiveProjectState",
  path: "/{projectId}/states/{stateId}/archive",
  tags: ["Projects"],
  summary: "Archive (remove) a project state",
  description:
    "PR-17 / ADR 0011: archive one of a project's concrete states so it is removed from " +
    "this project without affecting other projects in the workspace. Refused (409) when it " +
    "is the project's default state, the last active state, or still referenced by work items. " +
    "Returns the project's remaining active states. Needs project:manage_settings.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateArchiveProjectStateReplay,
  ] as const,
  request: {
    params: projectStateParam,
  },
  responses: {
    200: jsonResponse(
      "The project's remaining active states",
      z.array(projectStateSchema),
    ),
    400: errorResponse("Malformed project or state ID"),
    403: errorResponse("Missing project:manage_settings capability"),
    404: errorResponse("Project or state not found, or project out of reach"),
    409: errorResponse(
      "State is the project default, the last active state, or still referenced by work items",
    ),
  },
});

const updateProjectOwnershipRoute = createRoute({
  method: "patch",
  operationId: "updateProjectOwnership",
  path: "/{projectId}/ownership",
  tags: ["Projects"],
  summary: "Set or clear a project's parent or owning team",
  description:
    "PR-1: re-parent a project (or make it a root with parentId null). Depth is capped at 4 " +
    "counting the moved subtree, cycles are refused, an archived project cannot take " +
    "children. Needs project:manage_members on the project AND on the prospective parent. " +
    "TM-4: ownerTeamId names the team whose active members reach the project (reach only, " +
    "never a capability); the team must be in the project's workspace. " +
    "A reach change: audited as project.reach_changed.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateProjectOwnershipReplay,
  ] as const,
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectOwnershipBody } },
    },
  },
  responses: {
    200: jsonResponse("The project with its new parent", projectSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Missing project:manage_members on the project or on the prospective parent",
    ),
    404: errorResponse("Project not found or out of reach"),
    422: errorResponse(
      "PR-1: parent not found, archived, itself, a descendant, or the move would exceed depth 4",
    ),
  },
});

const listProjectCustomersRoute = createRoute({
  method: "get",
  operationId: "listProjectCustomers",
  path: "/{projectId}/customers",
  tags: ["Projects"],
  summary: "List customer project access",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: jsonResponse(
      "Customers",
      z.array(
        z.object({
          personId: z.string(),
          name: z.string().nullable(),
          hasAccess: z.boolean(),
        }),
      ),
    ),
    403: errorResponse("Forbidden"),
    404: errorResponse("Project not found"),
  },
});

const grantProjectCustomerRoute = createRoute({
  method: "put",
  operationId: "grantProjectCustomerAccess",
  path: "/{projectId}/customers/{personId}",
  tags: ["Projects"],
  summary: "Grant customer project access",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateGrantProjectCustomerReplay,
  ] as const,
  request: { params: projectMemberParam },
  responses: {
    200: jsonResponse("Access", z.object({ granted: z.boolean() })),
    403: errorResponse("Forbidden"),
    404: errorResponse("Project or customer not found"),
  },
});

const revokeProjectCustomerRoute = createRoute({
  ...grantProjectCustomerRoute,
  method: "delete",
  operationId: "revokeProjectCustomerAccess",
  summary: "Revoke customer project access",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateRevokeProjectCustomerReplay,
  ] as const,
});

const listProjectMembersRoute = createRoute({
  method: "get",
  operationId: "listProjectMembers",
  path: "/{projectId}/members",
  tags: ["Projects"],
  summary: "List the project roster",
  description:
    "PR-2: the project's direct roster rows plus the rows inherited from ancestor projects " +
    "(read-only here, naming the ancestor they come from), and the roles a row can be given. " +
    "Needs project:read.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: jsonResponse("The roster", projectMembersResponseSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    403: errorResponse("Missing project:read capability"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listProjectMemberCandidatesRoute = createRoute({
  method: "get",
  operationId: "listProjectMemberCandidates",
  path: "/{projectId}/members/candidates",
  tags: ["Projects"],
  summary: "List people who can be added to the project roster",
  description:
    "Active staff members of the workspace with no direct roster row on this project. " +
    "Needs project:manage_members.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: jsonResponse("Candidates", z.array(projectMemberCandidateSchema)),
    403: errorResponse("Missing project:manage_members capability"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const listProjectMembersPageRoute = createRoute({
  ...listProjectMembersRoute,
  path: "/{projectId}/members/page",
  operationId: "listProjectMembersPage",
  summary: "Page through direct and inherited project members",
  description: "Ordered by person ID. Requires project:read.",
  request: {
    ...listProjectMembersRoute.request,
    query: projectRosterPageQuery,
  },
  responses: {
    ...listProjectMembersRoute.responses,
    200: jsonResponse(
      "Project member page",
      z.object({
        items: z.array(projectMemberSchema),
        nextCursor: z.string().nullable(),
      }),
    ),
  },
});

const listProjectMemberCandidatesPageRoute = createRoute({
  ...listProjectMemberCandidatesRoute,
  path: "/{projectId}/members/candidates/page",
  operationId: "listProjectMemberCandidatesPage",
  summary: "Page through staff candidates for the project roster",
  description:
    "Ordered by person ID. Requires project:manage_members. Omits email addresses and the caller.",
  request: {
    ...listProjectMemberCandidatesRoute.request,
    query: projectRosterPageQuery,
  },
  responses: {
    ...listProjectMemberCandidatesRoute.responses,
    200: jsonResponse(
      "Project member candidate page",
      z.object({
        items: z.array(projectMemberCandidateSchema.omit({ email: true })),
        nextCursor: z.string().nullable(),
      }),
    ),
    400: errorResponse("Invalid paging query"),
  },
});

const joinProjectRoute = createRoute({
  method: "post",
  operationId: "joinProject",
  path: "/{projectId}/join",
  tags: ["Projects"],
  summary: "Join a project as the current workspace owner, admin or manager",
  description:
    "Session only. Adds the default project-member direct grant without changing workspace authority. Idempotent; audited as membership.changed only on insertion.",
  middleware: [
    requireSessionOnly(),
    async (c, next) => {
      if (c.req.param("projectId")?.includes("\u0000"))
        throw new HTTPException(400, { message: "Invalid project ID" });
      const project = await findProjectWorkspace(
        db,
        c.req.param("projectId") ?? "",
      );
      const identity = await resolveCallerIdentity(c, c.get("userId"));
      if (
        !project ||
        identity?.credential !== "session" ||
        identity.side !== "staff" ||
        !identity.authority.some(
          (grant) =>
            grant.scope === "workspace" &&
            grant.scopeId === project.workspaceId &&
            workspaceRoleSeesAllProjects(grant.roleKey),
        )
      )
        throw new HTTPException(403, { message: "Forbidden" });
      await next();
    },
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateJoinProjectReplay,
  ] as const,
  request: { params: z.object({ projectId: z.string() }) },
  responses: {
    200: jsonResponse("The updated roster", z.array(projectMemberSchema)),
    400: errorResponse("Malformed project ID"),
    403: errorResponse(
      "Only workspace owner, admin or manager sessions may join",
    ),
    404: errorResponse("Project not found or out of reach"),
    409: errorResponse("The saved roster replay result is unavailable"),
    422: errorResponse("Person or default role not eligible"),
  },
});

const addProjectMemberRoute = createRoute({
  method: "post",
  operationId: "addProjectMember",
  path: "/{projectId}/members",
  tags: ["Projects"],
  summary: "Add a person to the project roster",
  description:
    "Writes a direct project-scope grant (the same grant model as the project creator lead) " +
    "and projects it onto the roster. Only active staff members of the workspace; the role " +
    "may not exceed the caller's own rank. Audited as membership.changed. Needs " +
    "project:manage_members.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateAddProjectMemberReplay,
  ] as const,
  request: {
    params: z.object({ projectId: z.string() }),
    body: {
      required: true,
      content: { "application/json": { schema: addProjectMemberBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated roster", z.array(projectMemberSchema)),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Missing project:manage_members, or the role exceeds the caller's rank",
    ),
    404: errorResponse("Project or person not found, or project out of reach"),
    409: errorResponse(
      "The person already holds a direct roster row, the project is archived, or the saved roster replay result is unavailable",
    ),
    422: errorResponse("Person not eligible, or role not found"),
  },
});

const updateProjectMemberRoute = createRoute({
  method: "patch",
  operationId: "updateProjectMemberRole",
  path: "/{projectId}/members/{personId}",
  tags: ["Projects"],
  summary: "Change a roster member's role",
  description:
    "PR-3: changes the direct row's role. On an inherited member this writes the explicit " +
    "child row that overrides the inherited role. Needs project:manage_members.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateUpdateProjectMemberReplay,
  ] as const,
  request: {
    params: projectMemberParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateProjectMemberBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated roster", z.array(projectMemberSchema)),
    400: errorResponse("Invalid body"),
    403: errorResponse(
      "Missing project:manage_members, or a role above the caller's rank",
    ),
    404: errorResponse("Project or member not found, or project out of reach"),
    409: errorResponse(
      "The project is archived, or the saved roster replay result is unavailable",
    ),
    422: errorResponse("Person not eligible, or role not found"),
  },
});

const removeProjectMemberRoute = createRoute({
  method: "delete",
  operationId: "removeProjectMember",
  path: "/{projectId}/members/{personId}",
  tags: ["Projects"],
  summary: "Remove a person's direct roster row",
  description:
    "PR-4: removes a direct row only. An inherited membership answers 409 " +
    "inherited_membership naming the ancestor project it is removed at; a row held by an " +
    "identity-provider mapping answers 409 managed_membership. Removing an explicit override " +
    "brings the inherited role back. Needs project:manage_members.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    revalidateRemoveProjectMemberReplay,
  ] as const,
  request: { params: projectMemberParam },
  responses: {
    200: jsonResponse("The updated roster", z.array(projectMemberSchema)),
    403: errorResponse(
      "Missing project:manage_members, or a role above the caller's rank",
    ),
    404: errorResponse("Project or member not found, or project out of reach"),
    409: errorResponse(
      "inherited_membership (remove at the parent), managed_membership, or the saved roster replay result is unavailable",
    ),
  },
});

const previewProjectOwnershipRoute = createRoute({
  method: "get",
  operationId: "previewProjectOwnership",
  path: "/{projectId}/ownership/preview",
  tags: ["Projects"],
  summary: "Preview who gains and loses access if the project is re-parented",
  description:
    "Edge-case table: 'a preview shows who gains and loses access'. Computed from the " +
    "ancestor reach rules without writing anything; a move PR-1 would refuse is reported in " +
    "refusal. Needs project:manage_members on the project and on the prospective parent.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: {
    params: z.object({ projectId: z.string() }),
    query: reparentPreviewQuery,
  },
  responses: {
    200: jsonResponse("The access preview", reparentPreviewSchema),
    403: errorResponse(
      "Missing project:manage_members on the project or the prospective parent",
    ),
    404: errorResponse("Project not found or out of reach"),
    422: errorResponse("Prospective parent not found or out of reach"),
  },
});

export const projectStates = apiRouter<
  BaseVariables & { workspaceId: string }
>()
  .openapi(listProjectStatesRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { includeArchived } = c.req.valid("query");
    const states = await listProjectStatesCtrl(
      projectId,
      c.get("workspaceId"),
      {
        includeArchived: includeArchived === "true",
      },
    );
    return c.json(states, 200);
  })
  .openapi(listProjectStateTemplatesRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(
      await listProjectStateTemplates(projectId, c.get("workspaceId")),
      200,
    );
  })
  .openapi(createProjectStateRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { stateTemplateId } = c.req.valid("json");
    const workspaceId = c.get("workspaceId");
    const created = await createProjectState(
      projectId,
      workspaceId,
      stateTemplateId,
      requestAuditActor(c),
    );
    return c.json(created.states, 200);
  })
  .openapi(updateProjectStateRoute, async (c) => {
    const { projectId, stateId } = c.req.valid("param");
    const body = c.req.valid("json");
    const workspaceId = c.get("workspaceId");
    const updated = await updateProjectState(
      projectId,
      workspaceId,
      stateId,
      body,
      requestAuditActor(c),
    );
    return c.json(updated.states, 200);
  })
  .openapi(archiveProjectStateRoute, async (c) => {
    const { projectId, stateId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const archived = await archiveProjectState(
      projectId,
      workspaceId,
      stateId,
      requestAuditActor(c),
    );
    return c.json(archived.states, 200);
  })
  .openapi(listProjectMembersRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const actor = await resolveRosterActor(c, { workspaceId, projectId });
    return c.json(
      await listProjectMembers({ projectId, workspaceId }, actor),
      200,
    );
  })
  .openapi(listProjectMemberCandidatesRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(
      await listProjectMemberCandidates({
        projectId,
        workspaceId: c.get("workspaceId"),
      }),
      200,
    );
  })
  .openapi(listProjectMembersPageRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { limit, cursor } = c.req.valid("query");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    return c.json(await listProjectMembersPage(scope, limit, cursor), 200);
  })
  .openapi(listProjectMemberCandidatesPageRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { limit, cursor } = c.req.valid("query");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    return c.json(
      await listProjectMemberCandidatesPage(
        scope,
        c.get("userId"),
        limit,
        cursor,
      ),
      200,
    );
  })
  .openapi(joinProjectRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (
      identity?.credential !== "session" ||
      identity.side !== "staff" ||
      !identity.authority.some(
        (grant) =>
          grant.scope === "workspace" &&
          grant.scopeId === scope.workspaceId &&
          workspaceRoleSeesAllProjects(grant.roleKey),
      )
    ) {
      throw new HTTPException(403, { message: "Forbidden" });
    }
    const actor = await resolveRosterActor(c, scope);
    return c.json(
      await addProjectMember(
        scope,
        { personId: identity.personId, roleKey: "project-member" },
        actor,
        { selfJoin: true },
        idempotentWriteReservation(c),
      ),
      200,
    );
  })
  .openapi(addProjectMemberRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const body = c.req.valid("json");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    const actor = await resolveRosterActor(c, scope);
    return c.json(
      await addProjectMember(
        scope,
        body,
        actor,
        {},
        idempotentWriteReservation(c),
      ),
      200,
    );
  })
  .openapi(listProjectCustomersRoute, async (c) =>
    c.json(await listProjectCustomers(c.req.valid("param").projectId), 200),
  )
  .openapi(grantProjectCustomerRoute, async (c) => {
    const { projectId, personId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const actor = await resolveRosterActor(c, { projectId, workspaceId });
    return c.json(
      await changeProjectCustomerAccess({
        projectId,
        personId,
        workspaceId,
        actorId: actor.actorId,
        actorPersonId: actor.personId,
        granted: true,
      }),
      200,
    );
  })
  .openapi(revokeProjectCustomerRoute, async (c) => {
    const { projectId, personId } = c.req.valid("param");
    const workspaceId = c.get("workspaceId");
    const actor = await resolveRosterActor(c, { projectId, workspaceId });
    return c.json(
      await changeProjectCustomerAccess({
        projectId,
        personId,
        workspaceId,
        actorId: actor.actorId,
        actorPersonId: actor.personId,
        granted: false,
      }),
      200,
    );
  })
  .openapi(updateProjectMemberRoute, async (c) => {
    const { projectId, personId } = c.req.valid("param");
    const { roleKey } = c.req.valid("json");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    const actor = await resolveRosterActor(c, scope);
    return c.json(
      await updateProjectMemberRole(
        scope,
        { personId, roleKey },
        actor,
        idempotentWriteReservation(c),
      ),
      200,
    );
  })
  .openapi(removeProjectMemberRoute, async (c) => {
    const { projectId, personId } = c.req.valid("param");
    const scope = { projectId, workspaceId: c.get("workspaceId") };
    const actor = await resolveRosterActor(c, scope);
    return c.json(
      await removeProjectMember(
        scope,
        { personId },
        actor,
        idempotentWriteReservation(c),
      ),
      200,
    );
  })
  .openapi(previewProjectOwnershipRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { parentId } = c.req.valid("query");
    const workspaceId = c.get("workspaceId");
    const newParentId =
      parentId === undefined || parentId === "" ? null : parentId;
    if (newParentId !== null) {
      await assertCanManageProspectiveParent(c, {
        workspaceId,
        parentId: newParentId,
      });
    }
    return c.json(
      await previewReparent({ projectId, workspaceId }, newParentId),
      200,
    );
  })
  .openapi(updateProjectOwnershipRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { parentId, ownerTeamId } = c.req.valid("json");
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");

    // The route middleware already required project:manage_members on the CHILD (the
    // registered policy). Re-parenting also needs it on the prospective parent: otherwise a
    // lead of one project could hang it under, and so extend reach into, one they do not
    // manage. An unreachable parent answers exactly like a missing one.
    if (parentId !== undefined && parentId !== null) {
      await assertCanManageProspectiveParent(c, { workspaceId, parentId });
    }

    const updated = await updateProjectOwnershipCtrl({
      projectId,
      workspaceId,
      ...(parentId === undefined ? {} : { parentId }),
      ...(ownerTeamId === undefined ? {} : { ownerTeamId }),
      actorId: userId,
      actorType: c.get("apiKey") ? "api_key" : "person",
      reservation: idempotentWriteReservation(c),
    });
    return c.json(updated, 200);
  });
