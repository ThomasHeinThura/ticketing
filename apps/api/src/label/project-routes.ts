import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../audit/controllers/audit-read-common";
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
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { requireWorkspaceCapability } from "../utils/require-workspace-capability";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { PROJECT_LABEL_DELETION_ROUTE } from "./label-deletion-target";
import {
  createProjectCatalogueLabel,
  editProjectCatalogueLabel,
  getProjectLabelCatalogue,
} from "./project-controller";
import { projectCatalogueLabelBody } from "./project-schema";
import {
  revalidateCreateProjectLabelReplay,
  revalidateUpdateProjectLabelReplay,
} from "./replay";
import { labelSchema } from "./response";

const projectParam = z.object({ projectId: z.string().min(1) });
const projectLabelParam = projectParam.extend({
  id: z
    .string()
    .min(1)
    .refine((value) => !value.includes("\0"), "Invalid label id"),
});
const response = labelSchema
  .extend({ projectId: z.string().nullable() })
  .openapi("ProjectLabel");
const readScope = () => [
  workspaceAccess.fromProject("projectId", {
    requireProjectReach: true,
    deferCapability: true,
  }),
  requireWorkspaceCapability("workspace:read"),
];
const writeScope = () => [
  workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
];
const errors = {
  400: errorResponse("Invalid request"),
  403: errorResponse("Insufficient permissions"),
  404: errorResponse("Project or label not found"),
};
const list = createRoute({
  method: "get",
  path: "/project/{projectId}/catalogue",
  operationId: "listProjectLabels",
  tags: ["Labels"],
  summary: "List the project label catalogue",
  middleware: readScope(),
  request: { params: projectParam },
  responses: {
    200: jsonResponse("Project labels", z.array(response)),
    ...errors,
  },
});
const create = createRoute({
  method: "post",
  path: "/project/{projectId}/catalogue",
  operationId: "createProjectLabel",
  tags: ["Labels"],
  summary: "Create a project catalogue label",
  middleware: [...writeScope(), revalidateCreateProjectLabelReplay] as const,
  request: {
    params: projectParam,
    body: {
      required: true,
      content: { "application/json": { schema: projectCatalogueLabelBody } },
    },
  },
  responses: {
    200: jsonResponse("Created or existing project label", response),
    ...errors,
  },
});
const update = createRoute({
  method: "patch",
  path: "/project/{projectId}/catalogue/{id}",
  operationId: "updateProjectLabel",
  tags: ["Labels"],
  summary: "Edit a project catalogue label",
  middleware: [...writeScope(), revalidateUpdateProjectLabelReplay] as const,
  request: {
    params: projectLabelParam,
    body: {
      required: true,
      content: { "application/json": { schema: projectCatalogueLabelBody } },
    },
  },
  responses: {
    200: jsonResponse("Updated project label", response),
    409: errorResponse("Label name already exists in this project"),
    ...errors,
  },
});
const remove = createRoute({
  method: "delete",
  path: "/project/{projectId}/catalogue/{id}",
  operationId: "deleteProjectLabel",
  tags: ["Labels"],
  summary: "Delete a project label and journal its removed assignments",
  description:
    "Requests a durable pending deletion (202). The label and its work-item assignments are unchanged until the requester approves; approval clears the assignments (journaled) and deletes the label.",
  middleware: writeScope(),
  request: { params: projectLabelParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; project label unchanged",
      registeredDeletionRequestSchema,
    ),
    409: errorResponse("An equivalent deletion is already pending"),
    ...errors,
  },
});

async function identity(
  c: Context<{ Variables: BaseVariables }>,
): Promise<ResolvedIdentity> {
  const session = c.get("session") as { impersonatedBy?: string | null } | null;
  const resolved = await resolveRequestIdentity({
    userId: c.get("userId"),
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!resolved) throw new HTTPException(403, { message: "Forbidden" });
  return resolved;
}

export const projectLabelRoutes = apiRouter()
  .openapi(list, async (c) =>
    c.json(
      await getProjectLabelCatalogue(
        await identity(c),
        c.req.valid("param").projectId,
      ),
      200,
    ),
  )
  .openapi(create, async (c) =>
    c.json(
      await createProjectCatalogueLabel(
        await identity(c),
        c.req.valid("param").projectId,
        c.req.valid("json"),
        requestAuditActor(c),
      ),
      200,
    ),
  )
  .openapi(update, async (c) => {
    const { projectId, id } = c.req.valid("param");
    return c.json(
      await editProjectCatalogueLabel(
        await identity(c),
        projectId,
        id,
        c.req.valid("json"),
        requestAuditActor(c),
      ),
      200,
    );
  })
  .openapi(remove, async (c) => {
    const { projectId, id } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: PROJECT_LABEL_DELETION_ROUTE,
      targetType: "project_label",
      id,
      projectId,
    });
    return c.json(pending, 202);
  });
