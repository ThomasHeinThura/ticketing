/**
 * Free-form tickets (decision 29 Nov 2026, section 6.8 item 10): the project stored on the
 * submission is what list, detail, files, notifications and triage use, a General request never
 * auto-accepts, and the abuse guards hold.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import type { DomainEventEnvelope } from "../../apps/api/src/events/outbox";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import { hasPortalSubmissionProjectAccess } from "../../apps/api/src/intake/repository";
import { resolveSubmissionRepliedRecipients } from "../../apps/api/src/notification/submission-recipients";
import { addCustomer, portalRequest } from "./helpers/approval-fixtures";
import { resetTestDatabase } from "./helpers/database";
import {
  extraProject,
  freeBody,
  otherWorkspaceProject,
  seedFreeForm,
  submitFree,
} from "./helpers/free-form";
import { staffRequest, submissionRow, submitAs } from "./helpers/intake-http";

type Seed = Awaited<ReturnType<typeof seedFreeForm>>;
type Who = Seed["customer"];

async function submitGeneral(
  s: Seed,
  who: Who,
  projectKey: string,
  extra: Record<string, unknown> = {},
) {
  const response = await submitFree(
    s,
    who,
    freeBody(s.general.key, { projectKey, ...extra }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { ref: string }).ref;
}

async function listRefs(s: Seed, who: Who) {
  const response = await portalRequest(
    s.t,
    who,
    "/api/portal/requests?scope=all&limit=100",
  );
  expect(response.status).toBe(200);
  return (
    (await response.json()) as {
      cases: Array<{ ref: string; project: { key: string } | null }>;
    }
  ).cases;
}

const detailStatus = async (s: Seed, who: Who, ref: string) =>
  (await portalRequest(s.t, who, `/api/portal/submissions/${ref}`)).status;

describe("free-form submission reach", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("list, detail and files honour the persisted project", async () => {
    const s = await seedFreeForm("reach");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    // A colleague who reaches only the default project.
    const colleague = await addCustomer(s.t);
    const ref = await submitGeneral(s, s.customer, project.slug, {
      customerVisibility: "organisation",
    });
    const submission = await submissionRow(ref);
    const viewer = (who: Who) => ({
      personId: who.person.id,
      organisationId: who.orgId,
    });

    const own = (await listRefs(s, s.customer)).find((row) => row.ref === ref);
    expect(own?.project?.key).toBe(project.slug);
    expect(await detailStatus(s, s.customer, ref)).toBe(200);

    expect((await listRefs(s, colleague)).map((row) => row.ref)).not.toContain(
      ref,
    );
    expect(await detailStatus(s, colleague, ref)).toBe(404);
    expect(
      await hasPortalSubmissionProjectAccess(submission.id, viewer(colleague)),
    ).toBe(false);

    await db.insert(schema.customerProjectAccessTable).values({
      personId: colleague.person.id,
      projectId: project.id,
    });
    expect((await listRefs(s, colleague)).map((row) => row.ref)).toContain(ref);
    expect(await detailStatus(s, colleague, ref)).toBe(200);
    expect(
      await hasPortalSubmissionProjectAccess(submission.id, viewer(colleague)),
    ).toBe(true);
  });

  it("hides the pending request when project access is revoked after submit", async () => {
    const s = await seedFreeForm("revoked");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const ref = await submitGeneral(s, s.customer, project.slug);
    expect(await detailStatus(s, s.customer, ref)).toBe(200);
    await db
      .delete(schema.customerProjectAccessTable)
      .where(eq(schema.customerProjectAccessTable.projectId, project.id));
    expect((await listRefs(s, s.customer)).map((row) => row.ref)).not.toContain(
      ref,
    );
    expect(await detailStatus(s, s.customer, ref)).toBe(404);
    const upload = await portalRequest(
      s.t,
      s.customer,
      `/api/portal/submissions/${ref}/attachments/presign`,
      {
        method: "POST",
        body: { filename: "a.png", contentType: "image/png", size: 16 },
      },
    );
    expect(upload.status).toBe(404);
  });

  it("hides the request when the portal is turned off for its persisted project", async () => {
    const s = await seedFreeForm("portal-off-after");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const ref = await submitGeneral(s, s.customer, project.slug);
    expect(await detailStatus(s, s.customer, ref)).toBe(200);
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: project.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    invalidateFeatureFlagCache();
    expect((await listRefs(s, s.customer)).map((row) => row.ref)).not.toContain(
      ref,
    );
    expect(await detailStatus(s, s.customer, ref)).toBe(404);
  });

  it("hides a pending request from every portal list and detail when its project has the portal off", async () => {
    const s = await seedFreeForm("portal-off-submissions");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const ref = await submitGeneral(s, s.customer, project.slug);
    const ownRefs = async () => {
      const response = await portalRequest(
        s.t,
        s.customer,
        "/api/portal/submissions?limit=100",
      );
      expect(response.status).toBe(200);
      return (
        (await response.json()) as { submissions: Array<{ ref: string }> }
      ).submissions.map((row) => row.ref);
    };
    expect(await ownRefs()).toContain(ref);
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: project.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    invalidateFeatureFlagCache();
    expect(await ownRefs()).not.toContain(ref);
    expect(await detailStatus(s, s.customer, ref)).toBe(404);
  });

  it("falls back to the request type's default project when the portal is off there", async () => {
    const s = await seedFreeForm("portal-off-default");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const ref = await submitGeneral(s, s.customer, project.slug);
    const row = await submissionRow(ref);
    // A pre-0238 pending submission: no stored project, a project-bound request type.
    await db
      .update(schema.submissionTable)
      .set({ projectId: null })
      .where(eq(schema.submissionTable.id, row.id));
    await db
      .update(schema.requestTypeTable)
      .set({ defaultProjectId: project.id })
      .where(eq(schema.requestTypeTable.id, s.general.id));
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: project.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    invalidateFeatureFlagCache();
    expect(await detailStatus(s, s.customer, ref)).toBe(404);
    const list = await portalRequest(
      s.t,
      s.customer,
      "/api/portal/submissions?limit=100",
    );
    expect(
      (
        (await list.json()) as { submissions: Array<{ ref: string }> }
      ).submissions.map((r) => r.ref),
    ).not.toContain(ref);
  });

  it("rejects a project key with a NUL byte as a 400", async () => {
    const s = await seedFreeForm("nul-project");
    const response = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: "a\u0000b" }),
    );
    expect(response.status).toBe(400);
  });

  it("offers the catalogue only the projects the server will accept", async () => {
    const s = await seedFreeForm("catalogue-projects");
    const reachable = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    await extraProject(s.t.workspaceId, s.customer.orgId, []);
    const archived = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archived.id));
    const foreign = await otherWorkspaceProject(s, [s.customer]);
    const response = await portalRequest(
      s.t,
      s.customer,
      "/api/portal/catalogue",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      requestTypes: Array<{
        key: string;
        projectBound: boolean;
        projects: Array<{ key: string }>;
      }>;
    };
    const general = body.requestTypes.find((row) => row.key === s.general.key);
    expect(general?.projectBound).toBe(false);
    const keys = general?.projects.map((row) => row.key) ?? [];
    expect(keys).toContain(reachable.slug);
    expect(keys).toContain(s.t.project.slug);
    expect(keys).not.toContain(archived.slug);
    expect(keys).not.toContain(foreign.slug);
    expect(keys).toHaveLength(2);
    // A type with its own project offers none.
    const bound = body.requestTypes.find(
      (row) => row.key === s.requestType.key,
    );
    expect(bound).toMatchObject({ projectBound: true, projects: [] });
    const detail = await portalRequest(
      s.t,
      s.customer,
      `/api/portal/catalogue/${s.general.key}`,
    );
    expect(
      ((await detail.json()) as { projects: Array<{ key: string }> }).projects
        .map((row) => row.key)
        .sort(),
    ).toEqual([...keys].sort());
  });

  it("binds uploads to the requester of a project-bound submission", async () => {
    const s = await seedFreeForm("upload");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const colleague = await addCustomer(s.t);
    await db.insert(schema.customerProjectAccessTable).values({
      personId: colleague.person.id,
      projectId: project.id,
    });
    const ref = await submitGeneral(s, s.customer, project.slug, {
      customerVisibility: "organisation",
    });
    const presign = (who: Who) =>
      portalRequest(
        s.t,
        who,
        `/api/portal/submissions/${ref}/attachments/presign`,
        {
          method: "POST",
          body: { filename: "a.png", contentType: "image/png", size: 16 },
        },
      );
    expect((await presign(s.customer)).status).toBe(200);
    // A colleague with project reach still cannot upload to someone else's request.
    expect((await presign(colleague)).status).toBe(404);
  });

  it("never auto-accepts, lands in triage with the project, and ignores forged answers", async () => {
    const s = await seedFreeForm("triage");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const response = await submitFree(
      s,
      s.customer,
      freeBody(
        s.general.key,
        { projectKey: project.slug },
        {
          title: "Printer is on fire",
          requesterId: "someone-else",
          assigneeId: "someone-else",
          state: "accepted",
        },
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const created = (await response.json()) as { ref: string; state: string };
    expect(created.state).toBe("new");
    const row = await submissionRow(created.ref);
    expect(row.workItemId).toBeNull();
    expect(row.requesterId).toBe(s.customer.person.id);
    expect(Object.keys(row.formData as Record<string, unknown>)).toEqual([
      "title",
    ]);

    const detail = await staffRequest(
      s.t,
      s.t.requester,
      `/api/submissions/${created.ref}?workspaceId=${s.t.workspaceId}`,
    );
    expect(detail.status, await detail.clone().text()).toBe(200);
    const body = (await detail.json()) as {
      submission: { projectId: string | null; state: string };
    };
    expect(body.submission).toMatchObject({
      projectId: project.id,
      state: "new",
    });
    const queue = await staffRequest(
      s.t,
      s.t.requester,
      `/api/submissions?workspaceId=${s.t.workspaceId}`,
    );
    expect(
      (
        (await queue.json()) as { submissions: Array<{ ref: string }> }
      ).submissions.map((entry) => entry.ref),
    ).toContain(created.ref);
  });

  it("stores a pasted script tag as inert text and refuses an oversized title", async () => {
    const s = await seedFreeForm("abuse");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const script = "<script>alert(1)</script>";
    const ok = await submitFree(
      s,
      s.customer,
      freeBody(
        s.general.key,
        { projectKey: project.slug },
        { title: "Hello", description: script },
      ),
    );
    expect(ok.status).toBe(200);
    const stored = await submissionRow(
      ((await ok.json()) as { ref: string }).ref,
    );
    // Accepting turns the text into a document text node: it is never parsed as HTML.
    expect((stored.formData as Record<string, string>).description).toBe(
      script,
    );
    const before = await rows();
    const big = await submitFree(
      s,
      s.customer,
      freeBody(
        s.general.key,
        { projectKey: project.slug },
        { title: "x".repeat(10_001) },
      ),
    );
    expect(big.status).toBe(422);
    expect(await rows()).toBe(before);
  });

  it("trips the daily cap on the next submission and counts per person and day", async () => {
    const s = await seedFreeForm("cap");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const other = await addCustomer(s.t);
    await db
      .update(schema.instanceSettingTable)
      .set({ portalSubmissionDailyCap: 3 });
    for (let n = 0; n < 3; n += 1)
      await submitGeneral(s, s.customer, project.slug);
    const over = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(over.status).toBe(429);
    // Another person is unaffected.
    expect((await submitAs(s, other)).startsWith("SUB-")).toBe(true);
    // Yesterday's requests do not count.
    await db
      .update(schema.submissionTable)
      .set({ createdAt: sql`now() - interval '2 days'` })
      .where(eq(schema.submissionTable.requesterId, s.customer.person.id));
    expect((await submitAs(s, s.customer)).startsWith("SUB-")).toBe(true);
  });

  it("uses the default cap of 20", async () => {
    const s = await seedFreeForm("default-cap");
    const [setting] = await db.select().from(schema.instanceSettingTable);
    expect(setting?.portalSubmissionDailyCap).toBe(20);
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    for (let n = 0; n < 20; n += 1)
      await submitGeneral(s, s.customer, project.slug);
    const over = await submitFree(
      s,
      s.customer,
      freeBody(s.general.key, { projectKey: project.slug }),
    );
    expect(over.status).toBe(429);
  });

  it("writes an audit row on create that names the project", async () => {
    const s = await seedFreeForm("audit");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const ref = await submitGeneral(s, s.customer, project.slug);
    const submission = await submissionRow(ref);
    const audit = (await db.select().from(schema.auditLogTable)).find(
      (row) =>
        row.action === "submission.received" && row.entityId === submission.id,
    );
    expect(audit?.after).toMatchObject({ projectId: project.id });
  });

  it("keeps notification recipients to the requester and private delivery unchanged (NO-18)", async () => {
    const s = await seedFreeForm("recipients");
    const project = await extraProject(s.t.workspaceId, s.customer.orgId, [
      s.customer,
    ]);
    const colleague = await addCustomer(s.t);
    await db.insert(schema.customerProjectAccessTable).values({
      personId: colleague.person.id,
      projectId: project.id,
    });
    const shared = await submitGeneral(s, s.customer, project.slug, {
      customerVisibility: "organisation",
    });
    const privateRef = await submitAs(s, s.customer);
    const recipients = (ref: string) =>
      db.transaction((tx) =>
        resolveSubmissionRepliedRecipients(tx, {
          id: "evt_test",
          kind: "submission.replied",
          occurredAt: new Date().toISOString(),
          actor: { type: "person", id: null, name: "Staff" },
          scope: { workspaceId: s.t.workspaceId },
          payload: { ref, by: "staff" },
          causationId: null,
          depth: 0,
          originAutomationId: null,
        } satisfies DomainEventEnvelope<Record<string, unknown>>),
      );
    expect((await recipients(shared)).map((row) => row.personId)).toEqual([
      s.customer.person.id,
    ]);
    expect((await recipients(privateRef)).map((row) => row.personId)).toEqual([
      s.customer.person.id,
    ]);
    // The requester losing the project stops delivery on the persisted project.
    await db
      .delete(schema.customerProjectAccessTable)
      .where(eq(schema.customerProjectAccessTable.projectId, project.id));
    expect(await recipients(shared)).toEqual([]);
    expect((await recipients(privateRef)).length).toBe(1);
  });
});

async function rows() {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.submissionTable);
  return row?.n ?? 0;
}
