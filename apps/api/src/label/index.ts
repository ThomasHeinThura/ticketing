import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../audit/controllers/audit-read-common";
import type { BaseVariables } from "../openapi";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import {
  registeredDeletionRequestSchema,
  requestRegisteredDeletion,
} from "../pending-action/deletion-targets";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { requireReachFilteredList } from "../utils/reach-filtered-list";
import { requireWorkspaceCapability } from "../utils/require-workspace-capability";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import {
  requireBodyTaskReach,
  requireLabelRowTaskReach,
} from "../utils/task-target-reach";
import { workspaceAccess } from "../utils/workspace-access-middleware";

async function requestIdentity(
  c: Context<{ Variables: BaseVariables }>,
): Promise<ResolvedIdentity> {
  const session = c.get("session") as { impersonatedBy?: string | null } | null;
  const identity = await resolveRequestIdentity({
    userId: c.get("userId"),
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });
  return identity;
}

import assignLabelToTask from "./controllers/assign-label-to-task";
import createLabel from "./controllers/create-label";
import getLabel from "./controllers/get-label";
import getLabelsByTaskId from "./controllers/get-labels-by-task-id";
import getLabelsByWorkspaceId from "./controllers/get-labels-by-workspace-id";
import unassignLabelFromTask from "./controllers/unassign-label-from-task";
import updateLabel from "./controllers/update-label";
import { LABEL_DELETION_ROUTE } from "./label-deletion-target";
import { projectLabelRoutes } from "./project-routes";
import {
  revalidateAttachLabelReplay,
  revalidateCreateLabelReplay,
  revalidateUpdateLabelReplay,
} from "./replay";
import { labelListSchema, labelSchema } from "./response";
import {
  attachLabelBody,
  createLabelBody,
  labelParam,
  taskIdParam,
  updateLabelBody,
  workspaceIdParam,
} from "./schema";

const getTaskLabelsRoute = createRoute({
  method: "get",
  operationId: "getTaskLabels",
  path: "/task/{taskId}",
  tags: ["Labels"],
  summary: "Get task labels",
  description: "Get all labels assigned to a specific task",
  middleware: [
    workspaceAccess.fromTaskId("taskId", {
      requireProjectReach: true,
      deferCapability: true,
    }),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: taskIdParam },
  responses: {
    200: jsonResponse("List of labels for the task", labelListSchema),
    // #290: a task that doesn't exist and a task in a workspace the caller can't
    // reach both answer this same 404 now, via `workspaceAccess.fromTaskId()` -- see
    // `workspace-access-middleware.ts`. Only a NUL byte in `taskId` reaches 400.
    400: errorResponse("taskId must not contain a NUL (\\u0000) byte"),
    404: errorResponse("Task not found"),
  },
});

const getWorkspaceLabelsRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceLabels",
  path: "/workspace/{workspaceId}",
  tags: ["Labels"],
  summary: "Get workspace labels",
  description: "Get all labels for a specific workspace",
  middleware: [
    workspaceAccess.fromParam(),
    requireWorkspaceCapability("workspace:read"),
    requireReachFilteredList,
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("List of labels in the workspace", labelListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
  },
});

const createLabelRoute = createRoute({
  method: "post",
  operationId: "createLabel",
  path: "/",
  tags: ["Labels"],
  summary: "Create label",
  description: "Create a new label in a workspace",
  middleware: [
    workspaceAccess.fromBody(),
    requireBodyTaskReach(),
    requireWorkspacePermission({ label: ["create"] }),
    revalidateCreateLabelReplay,
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createLabelBody } },
    },
  },
  responses: {
    200: jsonResponse("Label created successfully", labelSchema),
    400: errorResponse("Invalid body, or workspace ID could not be determined"),
    403: errorResponse(
      "No workspace access, or missing label:create permission",
    ),
    404: errorResponse("Task not found"),
    409: errorResponse("A label with this key or name already exists"),
    422: errorResponse("A catalogue key could not be derived"),
  },
});

const getLabelRoute = createRoute({
  method: "get",
  operationId: "getLabel",
  path: "/{id}",
  tags: ["Labels"],
  summary: "Get label",
  description: "Get a specific label by ID",
  middleware: [
    workspaceAccess.fromLabel(),
    requireLabelRowTaskReach(),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: labelParam },
  responses: {
    200: jsonResponse("Label details", labelSchema),
    // #290: a nonexistent label and a label in a workspace the caller can't reach
    // both answer this same 404 now, via `workspaceAccess.fromLabel()`. Only a NUL
    // byte in `id` reaches 400.
    400: errorResponse("id must not contain a NUL (\\u0000) byte"),
    404: errorResponse("Label not found"),
  },
});

const attachLabelToTaskRoute = createRoute({
  method: "put",
  operationId: "attachLabelToTask",
  path: "/{id}/task",
  tags: ["Labels"],
  summary: "Attach label to task",
  description: "Attach an existing label to a task",
  middleware: [
    workspaceAccess.fromLabel(),
    requireLabelRowTaskReach(),
    requireBodyTaskReach(),
    requireWorkspacePermission({ label: ["update"] }),
    revalidateAttachLabelReplay,
  ] as const,
  request: {
    params: labelParam,
    body: {
      required: true,
      content: { "application/json": { schema: attachLabelBody } },
    },
  },
  responses: {
    200: jsonResponse("Label attached to task successfully", labelSchema),
    // S2 (Opus review of PR #307, delta round): an out-of-reach OR nonexistent
    // taskId now both 404 `Task not found` -- `assign-label-to-task.ts` scopes its
    // task lookup to the label's own already-reach-checked workspace, so a foreign
    // task simply doesn't match. This 400 remains only for a NUL byte in `taskId`
    // and an internal same-transaction race guard, never a distinguishing signal.
    400: errorResponse("taskId must not contain a NUL (\\u0000) byte"),
    403: errorResponse("Missing label:update permission"),
    404: errorResponse("Label or task not found"),
  },
});

const detachLabelFromTaskRoute = createRoute({
  method: "delete",
  operationId: "detachLabelFromTask",
  path: "/{id}/task",
  tags: ["Labels"],
  summary: "Detach label from task",
  description:
    "Detach a label from its current task. This is an unlink (P0 decision F24, like unassign/unwatch/unparent): it removes only the per-task link row; a workspace or project catalogue label (no task) is refused with 400 and is never deleted. Deleting a label itself goes through DELETE /api/label/{id}, a pending action.",
  middleware: [
    workspaceAccess.fromLabel(),
    requireLabelRowTaskReach(),
    requireWorkspacePermission({ label: ["update"] }),
  ] as const,
  request: { params: labelParam },
  responses: {
    200: jsonResponse("Label detached from task successfully", labelSchema),
    400: errorResponse("Label is not assigned to a task"),
    403: errorResponse("Missing label:update permission"),
    404: errorResponse("Label or task not found"),
  },
});

const updateLabelRoute = createRoute({
  method: "put",
  operationId: "updateLabel",
  path: "/{id}",
  tags: ["Labels"],
  summary: "Update label",
  description: "Update an existing label",
  middleware: [
    workspaceAccess.fromLabel(),
    requireLabelRowTaskReach(),
    requireWorkspacePermission({ label: ["update"] }),
    revalidateUpdateLabelReplay,
  ] as const,
  request: {
    params: labelParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateLabelBody } },
    },
  },
  responses: {
    200: jsonResponse("Label updated successfully", labelSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing label:update permission"),
    404: errorResponse("Label not found"),
  },
});

const deleteLabelRoute = createRoute({
  method: "delete",
  operationId: "deleteLabel",
  path: "/{id}",
  tags: ["Labels"],
  summary: "Delete label",
  description:
    "Request deletion of a label by ID. Returns a durable pending action (202); the label and its task-level copies are unchanged until the requester approves the deletion.",
  middleware: [
    workspaceAccess.fromLabel(),
    requireLabelRowTaskReach(),
    requireWorkspacePermission({ label: ["delete"] }),
  ] as const,
  request: { params: labelParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; label unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse("id must not contain a NUL (\\u0000) byte"),
    403: errorResponse("Missing label:delete permission"),
    404: errorResponse("Label not found, or its task no longer exists"),
    409: errorResponse("An equivalent deletion is already pending"),
  },
});

const label = apiRouter()
  .route("/", projectLabelRoutes)
  .openapi(getTaskLabelsRoute, async (c) => {
    const { taskId } = c.req.valid("param");
    return c.json(
      await getLabelsByTaskId(await requestIdentity(c), taskId),
      200,
    );
  })
  .openapi(getWorkspaceLabelsRoute, async (c) => {
    const { workspaceId } = c.req.valid("param");
    return c.json(
      await getLabelsByWorkspaceId(await requestIdentity(c), workspaceId),
      200,
    );
  })
  .openapi(createLabelRoute, async (c) => {
    const { name, color, workspaceId, taskId, key } = c.req.valid("json");
    const userId = c.get("userId");
    return c.json(
      await createLabel(
        await requestIdentity(c),
        name,
        color,
        taskId,
        workspaceId,
        userId,
        requestAuditActor(c),
        key,
        c.get("apiKey")?.id,
      ),
      200,
    );
  })
  .openapi(getLabelRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await getLabel(await requestIdentity(c), id), 200);
  })
  .openapi(attachLabelToTaskRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { taskId } = c.req.valid("json");
    const userId = c.get("userId");
    return c.json(
      await assignLabelToTask(
        await requestIdentity(c),
        id,
        taskId,
        userId,
        c.get("apiKey")?.id,
      ),
      200,
    );
  })
  .openapi(detachLabelFromTaskRoute, async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId");
    return c.json(
      await unassignLabelFromTask(
        await requestIdentity(c),
        id,
        userId,
        c.get("apiKey")?.id,
      ),
      200,
    );
  })
  .openapi(updateLabelRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { name, color } = c.req.valid("json");
    return c.json(
      await updateLabel(
        await requestIdentity(c),
        id,
        name,
        color,
        requestAuditActor(c),
      ),
      200,
    );
  })
  .openapi(deleteLabelRoute, async (c) => {
    const { id } = c.req.valid("param");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: LABEL_DELETION_ROUTE,
      targetType: "label",
      id,
    });
    return c.json(pending, 202);
  });

export default label;
