import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);
const VALID_PNG_BASE64 = VALID_PNG_BYTES.toString("base64");

async function createStaffUser(role: "admin" | null) {
  const id = `branding-${randomUUID()}`;
  await db
    .insert(schema.instanceSettingTable)
    .values({ id: "singleton", setupCompletedAt: new Date() })
    .onConflictDoNothing();
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id,
      name: role === "admin" ? "Branding Admin" : "Branding Member",
      email: `${id}@example.test`,
      emailVerified: true,
      role,
    })
    .returning();
  if (!user) throw new Error("Failed to create staff fixture");
  await ensureStaffPersonForUser(id);
  await db.insert(schema.sessionTable).values({
    id: `session-${id}`,
    token: `token-${id}`,
    userId: id,
    portal: "agent",
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  return {
    user,
    cookie: `__Host-tdk_agent_session=token-${id}`,
  };
}

describe("Instance branding logo", () => {
  let app: ReturnType<typeof createApp>["app"];

  beforeEach(async () => {
    await resetTestDatabase();
    ({ app } = createApp());
  });

  it("uploads, serves publicly with security headers & ETag on agent and portal hosts, audits, and resets", async () => {
    const admin = await createStaffUser("admin");
    const member = await createStaffUser(null);
    const adminCookie = admin.cookie;
    const memberCookie = member.cookie;

    const emptyPublic = await app.request("/api/public/branding");
    expect(emptyPublic.status).toBe(200);
    expect(await emptyPublic.json()).toEqual({ logoUrl: null });

    const restoreMember = mockAuthenticatedSession(member.user);
    const forbiddenPut = await csrfRequest(
      app,
      "/api/instance/branding/logo",
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie: memberCookie,
        },
        body: JSON.stringify({
          contentType: "image/png",
          data: VALID_PNG_BASE64,
        }),
      },
      memberCookie,
    );
    restoreMember();
    expect(forbiddenPut.status).toBe(403);

    const restoreAdmin = mockAuthenticatedSession(admin.user);
    try {
      const svgRejected = await csrfRequest(
        app,
        "/api/instance/branding/logo",
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            cookie: adminCookie,
          },
          body: JSON.stringify({
            contentType: "image/svg+xml",
            data: Buffer.from("<svg></svg>", "utf8").toString("base64"),
          }),
        },
        adminCookie,
      );
      expect(svgRejected.status).toBe(400);

      const badMagic = await csrfRequest(
        app,
        "/api/instance/branding/logo",
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            cookie: adminCookie,
          },
          body: JSON.stringify({
            contentType: "image/png",
            data: Buffer.from("not-a-png", "utf8").toString("base64"),
          }),
        },
        adminCookie,
      );
      expect(badMagic.status).toBe(400);

      const upload = await csrfRequest(
        app,
        "/api/instance/branding/logo",
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            cookie: adminCookie,
          },
          body: JSON.stringify({
            contentType: "image/png",
            data: VALID_PNG_BASE64,
          }),
        },
        adminCookie,
      );
      expect(upload.status).toBe(200);
      const uploaded = (await upload.json()) as {
        logoUrl: string | null;
        size: number;
      };
      expect(uploaded.logoUrl).toMatch(/^\/api\/public\/branding\/logo\/.+$/);
      expect(uploaded.size).toBe(VALID_PNG_BYTES.length);

      const configResponse = await app.request("/api/config");
      expect(configResponse.status).toBe(200);
      const configBody = (await configResponse.json()) as {
        brandingLogoUrl: string | null;
      };
      expect(configBody.brandingLogoUrl).toBe(uploaded.logoUrl);

      const portalHost = new URL(
        process.env.TASKDESK_PORTAL_URL || "http://localhost:5174",
      ).host;
      const portalBranding = await app.request("/api/public/branding", {
        headers: { host: portalHost },
      });
      expect(portalBranding.status).toBe(200);
      expect(await portalBranding.json()).toEqual({
        logoUrl: uploaded.logoUrl,
      });

      const logoFetch = await app.request(uploaded.logoUrl as string, {
        headers: { host: portalHost },
      });
      expect(logoFetch.status).toBe(200);
      expect(logoFetch.headers.get("content-type")).toBe("image/png");
      expect(logoFetch.headers.get("x-content-type-options")).toBe("nosniff");
      expect(logoFetch.headers.get("content-security-policy")).toBe("sandbox");
      const etag = logoFetch.headers.get("etag");
      expect(etag).toBeTruthy();

      const notModified = await app.request(uploaded.logoUrl as string, {
        headers: { "if-none-match": etag as string },
      });
      expect(notModified.status).toBe(304);

      const reset = await csrfRequest(
        app,
        "/api/instance/branding/logo",
        {
          method: "DELETE",
          headers: { cookie: adminCookie },
        },
        adminCookie,
      );
      expect(reset.status).toBe(200);
      expect(await reset.json()).toEqual({ logoUrl: null });

      const afterReset = await app.request(uploaded.logoUrl as string);
      expect(afterReset.status).toBe(404);

      const audits = await db
        .select({
          action: schema.auditLogTable.action,
          after: schema.auditLogTable.after,
        })
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.action, "instance.settings_changed"))
        .orderBy(desc(schema.auditLogTable.createdAt));
      expect(audits).toHaveLength(2);
    } finally {
      restoreAdmin();
    }
  });
});
