import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { staffNotificationAuditContext } from "../audit/notification-settings";
import {
  getCanonicalPreferences,
  saveCanonicalPreference,
} from "../notification/canonical-preferences";
import { PREFERENCE_HANDOFF_COOKIE } from "../notification/preference-handoff";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { requireSessionOnly } from "../utils/require-session-only";
import { getQuietHours, saveQuietHours } from "./quiet-hours";
import { notificationPreferenceSchema } from "./response";
import {
  updatePreferencesBody,
  upsertWorkspaceRuleBody,
  workspaceIdParam,
} from "./schema";
import {
  deleteWorkspaceRule,
  getNotificationPreferences,
  updateNotificationPreferences,
  upsertWorkspaceRule,
} from "./service";

const preferencesResponse = (description: string) =>
  jsonResponse(description, notificationPreferenceSchema);

const getPreferencesRoute = createRoute({
  method: "get",
  operationId: "getNotificationPreferences",
  path: "/",
  tags: ["Notification Preferences"],
  summary: "Get notification preferences",
  description:
    "Get how the current user is notified, globally and per workspace. Configured secrets are reported as booleans plus a masked preview, never in full.",
  responses: {
    200: preferencesResponse("Notification preferences"),
  },
});

const updatePreferencesRoute = createRoute({
  method: "put",
  operationId: "updateNotificationPreferences",
  path: "/",
  tags: ["Notification Preferences"],
  summary: "Update notification preferences",
  description:
    "Update the global delivery settings. Omitted fields are left unchanged; a nullable field sent as null is cleared.",
  middleware: [requireSessionOnly()] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: updatePreferencesBody } },
    },
  },
  responses: {
    200: preferencesResponse("The updated preferences"),
    400: errorResponse("Invalid request"),
    403: errorResponse("A browser session is required"),
  },
});

const upsertWorkspaceRuleRoute = createRoute({
  method: "put",
  operationId: "upsertNotificationPreferenceWorkspaceRule",
  path: "/workspaces/{workspaceId}",
  tags: ["Notification Preferences"],
  summary: "Upsert workspace rule",
  description:
    "Create or replace the notification rule for one workspace, overriding the global settings there.",
  middleware: [requireSessionOnly()] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: upsertWorkspaceRuleBody } },
    },
  },
  responses: {
    200: preferencesResponse("The updated preferences"),
    400: errorResponse("Invalid request"),
    403: errorResponse("No access to the workspace"),
  },
});

const deleteWorkspaceRuleRoute = createRoute({
  method: "delete",
  operationId: "deleteNotificationPreferenceWorkspaceRule",
  path: "/workspaces/{workspaceId}",
  tags: ["Notification Preferences"],
  summary: "Delete workspace rule",
  description:
    "Remove a workspace's rule so the workspace falls back to the global settings.",
  middleware: [requireSessionOnly()] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: preferencesResponse("The updated preferences"),
    403: errorResponse("No access to the workspace"),
    404: errorResponse("Workspace rule not found"),
  },
});

const notificationPreferences = apiRouter()
  .openapi(getPreferencesRoute, async (c) => {
    const preferences = await getNotificationPreferences(
      c.get("userId"),
      c.get("userEmail") || null,
    );
    // The service reads only rows keyed by the authenticated caller. Mark the
    // comparison after that read succeeds so handler failures remain unknown.
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(
      {
        ...preferences,
        canonicalPreferences: await getCanonicalPreferences(c.get("userId")),
        quietHours: await getQuietHours(c.get("userId")),
      },
      200,
    );
  })
  .openapi(updatePreferencesRoute, async (c) => {
    const audit = await staffNotificationAuditContext(c);
    const { canonicalPreference, quietHours, ...legacy } = c.req.valid("json");
    if (
      (canonicalPreference || quietHours !== undefined) &&
      (Object.keys(legacy).length ||
        (canonicalPreference && quietHours !== undefined))
    )
      throw new HTTPException(400, {
        message:
          "Save canonical preferences, quiet hours and legacy preferences separately",
      });
    if (canonicalPreference) {
      const handoffHandle =
        canonicalPreference.useHandoff === true
          ? getCookie(c, PREFERENCE_HANDOFF_COOKIE)
          : undefined;
      await saveCanonicalPreference(
        c.get("userId"),
        canonicalPreference,
        audit,
        handoffHandle
          ? { handle: handoffHandle, audience: "agent" as const }
          : undefined,
      );
    }
    if (quietHours !== undefined)
      await saveQuietHours(c.get("userId"), quietHours, audit);
    const preferences =
      canonicalPreference || quietHours !== undefined
        ? await getNotificationPreferences(
            c.get("userId"),
            c.get("userEmail") || null,
          )
        : await updateNotificationPreferences(
            c.get("userId"),
            c.get("userEmail") || null,
            legacy,
            audit,
          );
    return c.json(
      {
        ...preferences,
        canonicalPreferences: await getCanonicalPreferences(c.get("userId")),
        quietHours: await getQuietHours(c.get("userId")),
      },
      200,
    );
  })
  .openapi(upsertWorkspaceRuleRoute, async (c) => {
    const audit = await staffNotificationAuditContext(c);
    return c.json(
      await upsertWorkspaceRule(
        c.get("userId"),
        c.req.valid("param").workspaceId,
        c.get("userEmail") || null,
        c.req.valid("json"),
        audit,
      ),
      200,
    );
  })
  .openapi(deleteWorkspaceRuleRoute, async (c) => {
    const audit = await staffNotificationAuditContext(c);
    return c.json(
      await deleteWorkspaceRule(
        c.get("userId"),
        c.req.valid("param").workspaceId,
        c.get("userEmail") || null,
        audit,
      ),
      200,
    );
  });

export default notificationPreferences;
