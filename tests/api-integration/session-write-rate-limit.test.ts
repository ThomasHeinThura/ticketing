import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createPersonalApiKey } from "../../apps/api/src/api-key/service";
import {
  PORTAL_SESSION_WRITE_LIMIT,
  SESSION_WRITE_LIMIT,
} from "../../apps/api/src/auth/session-write-limit";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember } from "./helpers/fixtures";
import {
  mockSessionsByHeader,
  portalAs,
  seedIntake,
} from "./helpers/intake-http";

beforeEach(async () => {
  await resetTestDatabase();
});

const sessionRows = () =>
  db
    .select()
    .from(schema.requestRateLimitCounterTable)
    .where(eq(schema.requestRateLimitCounterTable.bucket, "session_write"));

describe("cookie-session write rate limit (#1323)", () => {
  it("refuses the write after the ceiling with 429 + Retry-After and leaves reads alone", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const write = () =>
      app.request("/api/work-items/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

    for (let i = 0; i < SESSION_WRITE_LIMIT.max; i += 1)
      expect((await write()).status).not.toBe(429);
    const denied = await write();
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await denied.text()).toContain("rate_limited:");

    const read = await app.request(
      `/api/project?workspaceId=${encodeURIComponent(owner.workspace.id)}`,
    );
    expect(read.status).toBe(200);
    const rows = await sessionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.keyHash).toMatch(/^[0-9a-f]{64}$/u);
  }, 120_000);

  it("holds a customer-portal session to 60 writes a minute", async () => {
    const { t, customer } = await seedIntake("portal-write-limit");
    mockSessionsByHeader([{ user: customer.user, portal: "customer" }]);
    const write = () =>
      portalAs(t, customer.user, "/api/portal/submissions", {
        method: "POST",
        body: {},
      });
    for (let i = 0; i < PORTAL_SESSION_WRITE_LIMIT.max; i += 1)
      expect((await write()).status).not.toBe(429);
    const denied = await write();
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain("60 write requests per minute");
  }, 120_000);

  it("does not charge API-key requests against the session limit", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const key = await createPersonalApiKey(
      { userId: owner.user.id },
      { name: "no double limit" },
    );
    const { app } = createApp();
    const response = await app.request("/api/work-items/search", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key.key },
      body: "{}",
    });
    expect(response.status).not.toBe(429);
    expect(await sessionRows()).toHaveLength(0);
  });
});
