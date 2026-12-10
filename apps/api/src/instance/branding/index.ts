import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { requestAuditActor } from "../../audit/controllers/audit-read-common";
import db, { schema } from "../../database";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../../openapi";
import { setShadowLegacyAuthorization } from "../../permissions/shadow-context";
import { decodeAvatarUpload, MAX_AVATAR_BYTES } from "../../user/avatar";
import { uploadAvatarBody } from "../../user/schema";
import { requireSessionOnly } from "../../utils/require-session-only";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../observability/audit-failure-notifier";
import { requireCurrentInstanceAdmin } from "../require-instance-admin";
import {
  buildBrandingLogoUrl,
  deleteInstanceBrandingLogo,
  upsertInstanceBrandingLogo,
} from "./repository";

const BRANDING_AUDIT_ACTION = "instance.settings_changed";

const brandingLogoResponseSchema = z
  .object({
    logoUrl: z.string().nullable(),
    size: z.number().int().positive().optional(),
  })
  .openapi("InstanceBrandingLogo");

const uploadBrandingLogoRoute = createRoute({
  method: "put",
  operationId: "uploadInstanceBrandingLogo",
  path: "/branding/logo",
  tags: ["Instance"],
  summary: "Upload custom instance logo",
  description: `Store a base64 encoded PNG, JPEG, or WebP logo (up to ${Math.floor(
    MAX_AVATAR_BYTES / 1024,
  )}KB) for agent and portal sign-in and shell headers.`,
  middleware: [requireSessionOnly()] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: uploadAvatarBody } },
    },
  },
  responses: {
    200: jsonResponse("Custom logo saved", brandingLogoResponseSchema),
    400: errorResponse(
      "Unsupported content type, malformed base64, or too large",
    ),
    403: errorResponse("Forbidden"),
  },
});

const deleteBrandingLogoRoute = createRoute({
  method: "delete",
  operationId: "deleteInstanceBrandingLogo",
  path: "/branding/logo",
  tags: ["Instance"],
  summary: "Reset custom instance logo to default",
  description:
    "Remove the custom instance logo and restore the default TaskDesk logo.",
  middleware: [requireSessionOnly()] as const,
  responses: {
    200: jsonResponse("Custom logo removed", brandingLogoResponseSchema),
    403: errorResponse("Forbidden"),
  },
});

const routes = apiRouter()
  .openapi(uploadBrandingLogoRoute, async (c) => {
    await requireCurrentInstanceAdmin(c, "PUT", "/api/instance/branding/logo");
    c.header("Cache-Control", "no-store");
    const { contentType, data } = c.req.valid("json");
    let decoded: ReturnType<typeof decodeAvatarUpload>;
    try {
      decoded = decodeAvatarUpload({ contentType, data });
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : "Invalid logo upload",
      });
    }
    const actor = requestAuditActor(c);
    const userId = c.get("userId") as string | undefined;
    const result = await db.transaction(async (tx) => {
      const [person] = userId
        ? await tx
            .select({ id: schema.personTable.id })
            .from(schema.personTable)
            .where(eq(schema.personTable.userId, userId))
            .limit(1)
        : [];
      const saved = await upsertInstanceBrandingLogo(
        {
          mimeType: decoded.mimeType,
          size: decoded.bytes.length,
          data: decoded.bytes,
          updatedBy: person?.id ?? null,
        },
        tx,
      );
      if (!saved) {
        throw new HTTPException(500, { message: "Failed to save custom logo" });
      }
      const auditFailed = await appendAuditSavepoint(tx, {
        ...actor,
        action: BRANDING_AUDIT_ACTION,
        workspaceId: null,
        entityType: "instance",
        entityId: "singleton",
        after: {
          changedKeys: ["brandingLogo"],
          action: "updated",
          mimeType: decoded.mimeType,
          size: decoded.bytes.length,
        },
      });
      return { saved, auditFailed };
    });
    if (result.auditFailed) {
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    }
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(
      {
        logoUrl: buildBrandingLogoUrl(result.saved.id),
        size: result.saved.size,
      },
      200,
    );
  })
  .openapi(deleteBrandingLogoRoute, async (c) => {
    await requireCurrentInstanceAdmin(
      c,
      "DELETE",
      "/api/instance/branding/logo",
    );
    c.header("Cache-Control", "no-store");
    const actor = requestAuditActor(c);
    const result = await db.transaction(async (tx) => {
      const removed = await deleteInstanceBrandingLogo(tx);
      const auditFailed = removed
        ? await appendAuditSavepoint(tx, {
            ...actor,
            action: BRANDING_AUDIT_ACTION,
            workspaceId: null,
            entityType: "instance",
            entityId: "singleton",
            after: { changedKeys: ["brandingLogo"], action: "reset" },
          })
        : false;
      return { auditFailed };
    });
    if (result.auditFailed) {
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    }
    setShadowLegacyAuthorization(c, "allowed");
    return c.json({ logoUrl: null }, 200);
  });

export default routes;
