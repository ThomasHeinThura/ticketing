import { HTTPException } from "hono/http-exception";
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
import { resolveCallerIdentity } from "../utils/has-project-reach";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { COLUMN_DELETION_ROUTE } from "./column-deletion-target";
import createColumn from "./controllers/create-column";
import getColumns from "./controllers/get-columns";
import reorderColumns from "./controllers/reorder-columns";
import updateColumn from "./controllers/update-column";
import {
  revalidateCreateColumnReplay,
  revalidateReorderColumnsReplay,
  revalidateUpdateColumnReplay,
} from "./replay";
import { columnListSchema, columnSchema } from "./response";
import {
  columnParam,
  createColumnBody,
  projectIdParam,
  reorderColumnsBody,
  updateColumnBody,
} from "./schema";

const getColumnsRoute = createRoute({
  method: "get",
  operationId: "getColumns",
  path: "/{projectId}",
  tags: ["Columns"],
  summary: "Get columns",
  description: "Get a project's board columns, ordered by position.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
  ] as const,
  request: { params: projectIdParam },
  responses: {
    200: jsonResponse("List of columns ordered by position", columnListSchema),
    400: errorResponse("Malformed project ID (including a NUL byte)"),
    404: errorResponse("Project not found or out of reach"),
  },
});

const createColumnRoute = createRoute({
  method: "post",
  operationId: "createColumn",
  path: "/{projectId}",
  tags: ["Columns"],
  summary: "Create column",
  description:
    "Add a column to the end of a project's board. The slug is derived from the name.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateCreateColumnReplay,
  ] as const,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createColumnBody } },
    },
  },
  responses: {
    200: jsonResponse("The created column", columnSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:manage_settings capability"),
    // #202: `create-column.ts` rejects a soft-deleted project via
    // `getProjectWorkspaceId`, the same helper `getColumns`/`reorderColumns` use --
    // missed by this PR's own sweep, same reasoning as those two routes' 404.
    404: errorResponse("Project not found"),
    409: errorResponse("The slug is reserved, or already used in this project"),
  },
});

const reorderColumnsRoute = createRoute({
  method: "put",
  operationId: "reorderColumns",
  path: "/reorder/{projectId}",
  tags: ["Columns"],
  summary: "Reorder columns",
  description:
    "Set new positions for a project's columns and return the whole board in its new order.",
  middleware: [
    workspaceAccess.fromProject("projectId", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateReorderColumnsReplay,
  ] as const,
  request: {
    params: projectIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: reorderColumnsBody } },
    },
  },
  responses: {
    200: jsonResponse("The reordered columns", columnListSchema),
    400: errorResponse(
      "A column does not belong to this project, or the project id is unknown/unreachable",
    ),
    403: errorResponse("Missing project:manage_settings capability"),
    // #202: newly reachable -- a soft-deleted project's board is frozen.
    404: errorResponse("Project not found"),
  },
});

const updateColumnRoute = createRoute({
  method: "put",
  operationId: "updateColumn",
  path: "/{id}",
  tags: ["Columns"],
  summary: "Update column",
  description:
    "Update a column. Omitted fields are left unchanged; icon and color accept null to clear them.",
  middleware: [
    workspaceAccess.fromColumn("id", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
    revalidateUpdateColumnReplay,
  ] as const,
  request: {
    params: columnParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateColumnBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated column", columnSchema),
    400: errorResponse("Invalid body"),
    403: errorResponse("Missing project:manage_settings capability"),
    404: errorResponse("Column not found"),
  },
});

const deleteColumnRoute = createRoute({
  method: "delete",
  operationId: "deleteColumn",
  path: "/{id}",
  tags: ["Columns"],
  summary: "Delete column",
  description:
    "Request deletion of an empty column (202 pending action; executed on the requester's approval). A column holding tasks is refused, at request and again at approval, until they are moved or deleted.",
  middleware: [
    workspaceAccess.fromColumn("id", { requireProjectReach: true }),
    requireWorkspacePermission({ project: ["update"] }),
  ] as const,
  request: { params: columnParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; column unchanged",
      registeredDeletionRequestSchema,
    ),
    400: errorResponse("id must not contain a NUL (\\u0000) byte"),
    403: errorResponse("Missing project:manage_settings capability"),
    404: errorResponse("Column not found"),
    409: errorResponse(
      "The column still contains tasks, or an equivalent deletion is already pending",
    ),
  },
});

const column = apiRouter()
  .openapi(getColumnsRoute, async (c) => {
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (!identity)
      throw new HTTPException(404, { message: "Project not found" });
    return c.json(
      await getColumns(identity, c.req.valid("param").projectId),
      200,
    );
  })
  .openapi(createColumnRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { name, icon, color, isFinal } = c.req.valid("json");
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (!identity)
      throw new HTTPException(404, { message: "Project not found" });
    return c.json(
      await createColumn({ identity, projectId, name, icon, color, isFinal }),
      200,
    );
  })
  .openapi(reorderColumnsRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { columns } = c.req.valid("json");
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (!identity)
      throw new HTTPException(404, { message: "Project not found" });
    return c.json(await reorderColumns(identity, projectId, columns), 200);
  })
  .openapi(updateColumnRoute, async (c) => {
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (!identity)
      throw new HTTPException(404, { message: "Column not found" });
    return c.json(
      await updateColumn(
        identity,
        c.req.valid("param").id,
        c.req.valid("json"),
      ),
      200,
    );
  })
  .openapi(deleteColumnRoute, async (c) => {
    const pending = await requestRegisteredDeletion(c, {
      routeKey: COLUMN_DELETION_ROUTE,
      targetType: "column",
      id: c.req.valid("param").id,
    });
    return c.json(pending, 202);
  });

export default column;
