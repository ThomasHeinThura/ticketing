import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { auditRequestContext } from "../audit/request-context";
import { revalidateParked200Replay } from "../middleware/replay-revalidation";
import type { BaseVariables } from "../openapi";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { requireSessionOnly } from "../utils/require-session-only";
import { privateNoStoreCacheControl } from "./cache-control";
import { revalidatePatchWorkspaceProjectListReplay } from "./replay";
import { settingsSchema, workspaceProjectListSettingsSchema } from "./response";
import {
  patchSettingsBody,
  patchWorkspaceProjectListBody,
  workspaceProjectListParams,
} from "./schema";
import {
  getOwnSettings,
  getWorkspaceProjectListSettings,
  patchOwnSettings,
  patchWorkspaceProjectListSettings,
} from "./service";
import {
  SETTINGS_BODY_MAX_BYTES,
  WORKSPACE_PROJECT_LIST_BODY_MAX_BYTES,
} from "./whitelist";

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

const getSettingsRoute = createRoute({
  method: "get",
  operationId: "getOwnSettings",
  path: "/settings",
  tags: ["User settings"],
  summary: "Get the caller's profile settings",
  description:
    "Returns the caller's own stored settings (whitelisted keys only). A layout for a project the caller can no longer reach is omitted.",
  middleware: [privateNoStoreCacheControl] as const,
  responses: {
    200: jsonResponse("The caller's settings", settingsSchema),
  },
});

const patchSettingsRoute = createRoute({
  method: "patch",
  operationId: "patchOwnSettings",
  path: "/settings",
  tags: ["User settings"],
  summary: "Update the caller's profile settings",
  description:
    "Apply a partial object of whitelisted keys (`density`, `layout.<projectId>`); `null` clears a key. All keys are validated before any is written. Browser session only; API keys are refused.",
  middleware: [
    privateNoStoreCacheControl,
    requireSessionOnly(),
    bodyLimit({
      maxSize: SETTINGS_BODY_MAX_BYTES,
      onError: () => {
        throw new HTTPException(413, { message: "Payload too large" });
      },
    }),
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: patchSettingsBody } },
    },
  },
  responses: {
    200: jsonResponse("The caller's updated settings", settingsSchema),
    400: errorResponse("Invalid request"),
    403: errorResponse("A browser session is required"),
    404: errorResponse("Project not found"),
    413: errorResponse("Payload too large"),
    422: errorResponse("Key or value not allowed"),
  },
});

const getWorkspaceProjectListRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceProjectListSettings",
  path: "/settings/workspaces/{workspaceId}/project-list",
  tags: ["User settings"],
  summary: "Get the caller's project-list preference in one workspace",
  description:
    "Returns the caller's projected project-list preference for a workspace where they are a current staff member. Browser session only; API keys, MCP keys and impersonation are refused.",
  middleware: [privateNoStoreCacheControl, requireSessionOnly()] as const,
  request: { params: workspaceProjectListParams },
  responses: {
    200: jsonResponse(
      "The caller's projected project-list preference and revision",
      workspaceProjectListSettingsSchema,
    ),
    403: errorResponse("A browser session is required"),
    404: errorResponse("Workspace not found"),
    422: errorResponse("Invalid workspace id syntax"),
  },
});

const patchWorkspaceProjectListRoute = createRoute({
  method: "patch",
  operationId: "patchWorkspaceProjectListSettings",
  path: "/settings/workspaces/{workspaceId}/project-list",
  tags: ["User settings"],
  summary: "Set or clear the caller's project-list preference in one workspace",
  description:
    "Atomically replaces the caller's project-list preference for a workspace where they are a current staff member. `{value: null}` clears only the caller's own row, including after workspace access is lost; without a reachable workspace the empty state (`PROJECT_LIST_NULL_REVISION`) is the basis for revision comparison. A supplied stale revision is 409. Browser session only; API keys, MCP keys and impersonation are refused.",
  middleware: [
    revalidateParked200Replay(revalidatePatchWorkspaceProjectListReplay),
    privateNoStoreCacheControl,
    requireSessionOnly(),
    bodyLimit({
      maxSize: WORKSPACE_PROJECT_LIST_BODY_MAX_BYTES,
      onError: () => {
        throw new HTTPException(413, { message: "Payload too large" });
      },
    }),
  ] as const,
  request: {
    params: workspaceProjectListParams,
    body: {
      required: true,
      content: {
        "application/json": { schema: patchWorkspaceProjectListBody },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "The caller's projected project-list preference and revision",
      workspaceProjectListSettingsSchema,
    ),
    400: errorResponse("Invalid JSON body"),
    403: errorResponse("A browser session is required"),
    404: errorResponse("Workspace or project not found"),
    409: errorResponse("Settings revision conflict"),
    413: errorResponse("Payload too large"),
    422: errorResponse("Invalid preference or workspace id syntax"),
  },
});

const userPreference = apiRouter()
  .openapi(getSettingsRoute, async (c) => {
    const result = await getOwnSettings(await requestIdentity(c));
    // Only the caller's own rows were read; mark after the read succeeds so a failure
    // leaves the shadow comparison unknown.
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(result, 200);
  })
  .openapi(patchSettingsRoute, async (c) =>
    c.json(
      await patchOwnSettings(
        await requestIdentity(c),
        c.req.valid("json"),
        auditRequestContext(c),
      ),
      200,
    ),
  )
  .openapi(getWorkspaceProjectListRoute, async (c) => {
    const result = await getWorkspaceProjectListSettings(
      await requestIdentity(c),
      c.req.valid("param").workspaceId,
    );
    // Only the caller's own projected row was read; mark after the read succeeds so a failure
    // leaves the shadow comparison unknown.
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(result, 200);
  })
  .openapi(patchWorkspaceProjectListRoute, async (c) => {
    const result = await patchWorkspaceProjectListSettings(
      await requestIdentity(c),
      c.req.valid("param").workspaceId,
      c.req.valid("json"),
      auditRequestContext(c),
    );
    return c.json(result, 200);
  });

export default userPreference;
