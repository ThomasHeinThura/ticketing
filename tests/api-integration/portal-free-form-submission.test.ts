/**
 * Free-form portal tickets, slice 4 (decision 29 Nov 2026): `projectKey` on
 * `POST /api/portal/submissions` is validated against the caller's reach and the project is
 * persisted on the submission. A miss is the constant 404 and writes no row.
 */
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import { purgeSoftDeletedRows } from "../../apps/api/src/scheduler/soft-delete-purge";
import { portalRequest } from "./helpers/approval-fixtures";
import { resetTestDatabase } from "./helpers/database";
import {
  extraProject,
  freeBody,
  otherWorkspaceProject,
  seedFreeForm,
  submitFree,
} from "./helpers/free-form";
import { submissionRow, submitAs } from "./helpers/intake-http";

async function rowCount() {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.submissionTable);
  return row?.n ?? 0;
}

describe("portal free-form submission project", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("persists the validated project on the submission", async () => {
    const s = await seedFreeForm("persist");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const { ref } = (await response.json()) as { ref: string };
    expect((await submissionRow(ref)).projectId).toBe(project.id);
  });

  it("answers 404 and writes no row for a project outside the caller's reach", async () => {
    const s = await seedFreeForm("no-access");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, []);
    const before = await rowCount();
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(response.status).toBe(404);
    expect(await rowCount()).toBe(before);
  });

  it("rejects a project that is reachable but lives in another workspace", async () => {
    const s = await seedFreeForm("cross-workspace");
    const foreign = await otherWorkspaceProject(s, [s.customer]);
    const before = await rowCount();
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: foreign.slug }),
    );
    expect(response.status).toBe(404);
    expect(await rowCount()).toBe(before);
  });

  it("rejects an archived, deleted or portal-off project", async () => {
    const s = await seedFreeForm("not-live");
    const archived = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const deleted = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const off = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archived.id));
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, deleted.id));
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: off.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    invalidateFeatureFlagCache();
    const before = await rowCount();
    for (const project of [archived, deleted, off]) {
      const response = await submitFree(
        s,
        s.customer,
        freeBody(s.general.key, { projectKey: project.slug }),
      );
      expect(response.status).toBe(404);
    }
    expect(await rowCount()).toBe(before);
  });

  it("lets the type's default project win over projectKey", async () => {
    const s = await seedFreeForm("default-wins");
    const other = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const response = await submitFree(s, s.customer, {
      key: s.requestType.key,
      formData: { summary: "Cannot sign in" },
      projectKey: other.slug,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { ref } = (await response.json()) as { ref: string };
    expect((await submissionRow(ref)).projectId).toBe(s.t.project.id);
  });

  it("trims the key, is case-exact, and 404s another organisation's key", async () => {
    const s = await seedFreeForm("key-shape");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const trimmed = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: `  ${project.slug}  ` }),
    );
    expect(trimmed.status, await trimmed.clone().text()).toBe(200);
    const before = await rowCount();
    const wrongCase = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug.toUpperCase() }),
    );
    expect(wrongCase.status).toBe(404);
    expect(await rowCount()).toBe(before);
  });

  it("does not let a project of another organisation through", async () => {
    const s = await seedFreeForm("other-org");
    const foreignOrg = "foreign-org-for-free-form";
    await db
      .insert(schema.organisationTable)
      .values({
        id: foreignOrg,
        key: foreignOrg,
        name: "Foreign",
        isInternal: false,
        portalAccess: true,
      })
      .onConflictDoNothing();
    const project = await extraProject(s.t.workspaceId, foreignOrg, [
      s.customer,
    ]);
    const before = await rowCount();
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(response.status).toBe(404);
    expect(await rowCount()).toBe(before);
  });

  it("rejects a blank or oversized projectKey and unknown body fields", async () => {
    const s = await seedFreeForm("shape");
    for (const body of [
      freeBody(s.general.key, { projectKey: "   " }),
      freeBody(s.general.key, { projectKey: "x".repeat(121) }),
      freeBody(s.general.key, { requesterId: "someone" }),
      freeBody(s.general.key, { state: "accepted" }),
      freeBody(s.general.key, { assigneeId: "someone" }),
      freeBody(s.general.key, { labels: ["a"] }),
    ]) {
      const response = await submitFree(s, s.customer, body);
      expect(response.status).toBe(400);
    }
    expect(await rowCount()).toBe(0);
  });

  it("leaves rows from before the column with a null project and unchanged reach", async () => {
    const s = await seedFreeForm("legacy");
    const [column] = (
      await db.execute(
        sql`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'submission' AND column_name = 'project_id'`,
      )
    ).rows as Array<{ is_nullable: string }>;
    expect(column?.is_nullable).toBe("YES");
    const ref = await submitAs(s, s.customer);
    await db
      .update(schema.submissionTable)
      .set({ projectId: null })
      .where(
        and(eq(schema.submissionTable.number, Number(ref.replace("SUB-", "")))),
      );
    const list = await portalRequest(
      s.t,
      s.customer,
      "/api/portal/requests?scope=all&limit=100",
    );
    const body = (await list.json()) as {
      cases: Array<{ ref: string; project?: { key: string } | null }>;
    };
    // Reach still derives from the request type's default project.
    expect(body.cases.map((row) => row.ref)).toContain(ref);
    // Revoking that project's access hides it, exactly as before the column existed.
    await db
      .delete(schema.customerProjectAccessTable)
      .where(
        eq(schema.customerProjectAccessTable.personId, s.customer.person.id),
      );
    const after = await portalRequest(
      s.t,
      s.customer,
      "/api/portal/requests?scope=all&limit=100",
    );
    const hidden = (await after.json()) as { cases: Array<{ ref: string }> };
    expect(hidden.cases.map((row) => row.ref)).not.toContain(ref);
  });

  it("keeps a soft-deleted project past its window while a submission names it", async () => {
    const s = await seedFreeForm("purge-guard");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const day = 24 * 60 * 60 * 1000;
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(Date.now() - 31 * day),
        purgeAfter: new Date(Date.now() - day),
      })
      .where(eq(schema.projectTable.id, project.id));
    const outcome = await purgeSoftDeletedRows();
    // Not even attempted: the FK would also keep the row, but then `failed` would be 1.
    expect(outcome.failed).toBe(0);
    expect(outcome.projectsPurged).toBe(0);
    const rows = await db
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));
    expect(rows).toHaveLength(1);
  });
});
