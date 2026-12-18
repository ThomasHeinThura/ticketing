import {
  authorityFor,
  capabilityTier,
  expandCapabilities,
  type Scope,
  type ScopeTarget,
} from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "../database";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { loadProjectAncestorIdsFor } from "../project/hierarchy.repository";
import { resolveCallerIdentity } from "../utils/has-project-reach";
import { requireSessionOnly } from "../utils/require-session-only";
import { callerMembershipResolution } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import getCapabilitiesCtrl from "./controllers/get-capabilities";
import { scopeWorkCapabilitiesToProject } from "./project-scope";
import { findCapabilityProject } from "./repository";
import { capabilitiesResponseSchema } from "./response";
import { workspaceIdQuery } from "./schema";

const effectiveCapabilitiesResponseSchema = z.object({
  capabilities: z.array(z.string()),
});

const getCapabilitiesRoute = createRoute({
  method: "get",
  operationId: "getCapabilities",
  path: "/",
  tags: ["Capabilities"],
  summary: "Get the caller's capabilities in a workspace",
  description:
    "One call replacing the 16-way has-permission fan-out. A session member may inspect their own map, including an all-false map for an unknown or malformed role; this endpoint grants no capability by doing so.",
  middleware: [requireSessionOnly(), workspaceAccess.fromQuery()] as const,
  request: { query: workspaceIdQuery },
  responses: {
    200: jsonResponse(
      "The caller's capability map for this workspace",
      capabilitiesResponseSchema,
    ),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
    404: errorResponse("Project not found or outside reach"),
  },
});

const getEffectiveCapabilitiesRoute = createRoute({
  method: "get",
  operationId: "getEffectiveCapabilities",
  path: "/effective",
  tags: ["Capabilities"],
  summary: "Get the caller's effective capabilities in a workspace",
  description:
    "Returns the sorted canonical capability names a staff MCP key holder effectively holds in this workspace, or in the given project when projectId is supplied, including capabilities reached by implication. This is target authority for canonical writes such as PATCH /api/project/{id}/fields (the update_project tool), PUT /api/project/{id}/contract (update_project_contract) and PATCH /api/projects/{projectId}/settings/inheritance (update_project_settings_inheritance). It does not by itself mean the legacy project update endpoints (PATCH /api/project/{id}/summary, PATCH /api/project/{id}/health, POST/PATCH /api/project/{id}/milestones or PUT /api/project/{id}) are available: those retained routes additionally require workspace-role project:update authority and literal project:update API key scope. Instance-scoped capabilities are not included.",
  middleware: [workspaceAccess.fromQuery()] as const,
  request: { query: workspaceIdQuery },
  responses: {
    200: jsonResponse(
      "The caller's effective capabilities for this workspace or project",
      effectiveCapabilitiesResponseSchema,
    ),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
    404: errorResponse("Project not found or outside reach"),
  },
});

const capabilities = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(getCapabilitiesRoute, async (c) => {
    // Resolve the same exact membership shape as the sixteen capability checks. A single
    // malformed role still receives its own introspection response: each capability check
    // returns false, and no authority is granted. Missing and duplicate rows are denied.
    const membership = await callerMembershipResolution(c);
    if (
      !membership ||
      (!membership.ok && membership.reason !== "malformed-role")
    ) {
      setShadowLegacyAuthorization(c, "denied");
      throw new HTTPException(403, { message: "No access to the workspace" });
    }
    setShadowLegacyAuthorization(c, "allowed");
    const flags = await getCapabilitiesCtrl(c);
    const { projectId } = c.req.valid("query");
    return c.json(
      projectId
        ? await scopeWorkCapabilitiesToProject(c, flags, projectId)
        : flags,
      200,
    );
  })
  .openapi(getEffectiveCapabilitiesRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    setShadowLegacyAuthorization(c, "denied");
    const membership = await callerMembershipResolution(c);
    if (!membership?.ok)
      throw new HTTPException(403, { message: "No access to the workspace" });
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (
      identity?.side !== "staff" ||
      identity.credential !== "mcp_key" ||
      !identity.keyCapabilities
    ) {
      throw new HTTPException(403, { message: "No access to the workspace" });
    }

    const { projectId } = c.req.valid("query");
    const workspaceId = c.get("workspaceId");
    let scope: Scope = "workspace";
    let target: ScopeTarget = { workspaceId };

    if (projectId) {
      const project = await findCapabilityProject(
        identity,
        workspaceId,
        projectId,
      );
      if (!project) {
        throw new HTTPException(404, { message: "Project not found" });
      }
      scope = "project";
      target = {
        projectId: project.projectId,
        organisationId: project.organisationId ?? undefined,
        workspaceId: project.workspaceId,
        ancestorProjectIds: await loadProjectAncestorIdsFor(
          c,
          db,
          identity,
          project.workspaceId,
          project.projectId,
        ),
      };
    }

    const heldCapabilities = authorityFor(identity, scope, target);
    const ceiling = expandCapabilities(identity.keyCapabilities);
    const effectiveCapabilities = [...heldCapabilities]
      .filter(
        (name) => capabilityTier(name) === "workspace" && ceiling.has(name),
      )
      .sort();
    setShadowLegacyAuthorization(c, "allowed");
    return c.json({ capabilities: effectiveCapabilities }, 200);
  });

export default capabilities;
