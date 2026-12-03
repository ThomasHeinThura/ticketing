/** CP-16 regression: a submission that was marked a duplicate carries a link to an
 * EXISTING work item that may belong to another customer's private request. Only an
 * ACCEPTED submission owns its work item's attachments; a duplicate must not list them
 * (portal or staff). Also: audit rows for staff writes record the staff PERSON id. */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  findSubmissionAttachmentContent,
  findSubmissionCompletionAttachment,
  listPortalSubmissionAttachments,
  listStaffSubmissionAttachments,
} from "../../apps/api/src/attachment/repository";
import db, { schema } from "../../apps/api/src/database";
import { acceptSubmission } from "../../apps/api/src/intake/repository";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import {
  addCustomer,
  buildTenant,
  PORTAL_HOST,
  personOf,
  portalRequest,
  type Tenant,
} from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { requireRow } from "./helpers/fixtures";
import { seedIntake, submissionRow, submitAs } from "./helpers/intake-http";

async function seed(projectLimitedRequester = false) {
  const t = await buildTenant("dup-reach", { projectLimitedRequester });
  const owner = await addCustomer(t);
  const other = await addCustomer(t);
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({ featureKey: "feature.intake", enabled: true, locked: false })
    .onConflictDoUpdate({
      target: schema.instanceFeatureFlagTable.featureKey,
      set: { enabled: true, locked: false },
    });
  await db.insert(schema.workspaceFeatureFlagTable).values({
    workspaceId: t.workspaceId,
    featureKey: "feature.intake",
    enabled: true,
  });
  const requestType = requireRow(
    await db
      .insert(schema.requestTypeTable)
      .values({
        workspaceId: t.workspaceId,
        key: `req-${randomUUID()}`,
        name: "Help",
        group: "General",
        workItemTypeId: t.type.id,
        formSchema: { fields: [] },
      })
      .returning(),
    "request type",
  );
  const version = requireRow(
    await db
      .insert(schema.requestTypeVersionTable)
      .values({
        workspaceId: t.workspaceId,
        requestTypeId: requestType.id,
        number: 1,
        formSchema: { fields: [] },
        workItemTypeId: t.type.id,
      })
      .returning(),
    "version",
  );
  const submit = async (
    who: typeof owner,
    state: string,
    workItemId: string | null,
  ) =>
    requireRow(
      await db
        .insert(schema.submissionTable)
        .values({
          organisationId: who.orgId,
          requesterId: who.person.id,
          requestTypeId: requestType.id,
          requestTypeVersionId: version.id,
          formData: {},
          state,
          workItemId,
          submittedAt: new Date(),
        })
        .returning(),
      "submission",
    );
  // The OWNER's private work item carries a customer-visible, ready attachment.
  const privateAttachment = requireRow(
    await db
      .insert(schema.attachmentTable)
      .values({
        workspaceId: t.workspaceId,
        organisationId: owner.orgId,
        workItemId: t.workItem.id,
        objectKey: `workspace/${t.workspaceId}/work-item/${t.workItem.id}/attachment/a1/secret.pdf`,
        filename: "owner-private.pdf",
        mimeType: "application/pdf",
        size: 10,
        state: "ready",
        customerVisible: true,
        uploadedBy: owner.person.id,
      })
      .returning(),
    "private attachment",
  );
  const accepted = await submit(owner, "accepted", t.workItem.id);
  // Conversion names the submission's requester on the item (CP-16); the link holds only while
  // it does.
  await db
    .update(schema.workItemTable)
    .set({ requesterId: owner.person.id })
    .where(eq(schema.workItemTable.id, t.workItem.id));
  const duplicate = await submit(other, "duplicate", t.workItem.id);
  return {
    t,
    owner,
    other,
    requestType,
    version,
    accepted,
    duplicate,
    privateAttachment,
  };
}

const names = async (response: Response) =>
  ((await response.json()) as Array<{ filename: string }>).map(
    (row) => row.filename,
  );

describe("submission attachment lists respect the duplicate link (CP-16)", () => {
  let t: Tenant;
  beforeEach(async () => resetTestDatabase());

  it("IQ-9: withdraws a hidden upload from portal access on acceptance while retaining staff access", async () => {
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: isolated filesystem fixture.
    const originalRoot = process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: isolated filesystem fixture.
    const originalDriver = process.env.TASKDESK_STORAGE_DRIVER;
    const root = await mkdtemp(path.join(tmpdir(), "taskdesk-hidden-upload-"));
    process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = root;
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: isolated filesystem fixture.
    delete process.env.TASKDESK_STORAGE_DRIVER;
    try {
      const s = await seedIntake("hidden-retention");
      const formSchema = {
        fields: [
          {
            key: "summary",
            type: "text",
            label: "Summary",
            required: true,
            mapsTo: { field: "title" },
          },
          { key: "gate", type: "text", label: "Gate" },
          {
            key: "hidden",
            type: "file",
            label: "Hidden",
            showIf: { field_key: "gate", op: "eq", value: "on" },
          },
        ],
      };
      await db
        .update(schema.requestTypeVersionTable)
        .set({ formSchema })
        .where(eq(schema.requestTypeVersionTable.id, s.version.id));
      const ref = await submitAs(s, s.customer);
      const submission = await submissionRow(ref);
      await db
        .update(schema.submissionTable)
        .set({ formData: { summary: "Cannot sign in", gate: "on" } })
        .where(eq(schema.submissionTable.id, submission.id));
      const bytes = Buffer.from("%PDF-1.4\n%retained file\n%%EOF\n");
      const objectKey = `workspace/${s.t.workspaceId}/submission/${submission.id}/attachment/${randomUUID()}/final/token-retained.pdf`;
      await mkdir(path.dirname(path.join(root, objectKey)), {
        recursive: true,
      });
      await writeFile(path.join(root, objectKey), bytes);
      const [ready, pending] = await db
        .insert(schema.attachmentTable)
        .values([
          {
            workspaceId: s.t.workspaceId,
            organisationId: s.customer.orgId,
            submissionId: submission.id,
            submissionFieldKey: "hidden",
            objectKey,
            filename: "retained.pdf",
            mimeType: "application/pdf",
            size: bytes.length,
            state: "ready",
            customerVisible: true,
            uploadedBy: s.customer.person.id,
          },
          {
            workspaceId: s.t.workspaceId,
            organisationId: s.customer.orgId,
            submissionId: submission.id,
            submissionFieldKey: "hidden",
            objectKey: `pending/${randomUUID()}`,
            filename: "pending.pdf",
            mimeType: "application/pdf",
            size: bytes.length,
            state: "pending",
            customerVisible: true,
            uploadedBy: s.customer.person.id,
          },
        ])
        .returning();
      if (!ready || !pending) throw new Error("missing upload fixture");
      const base = `/api/portal/submissions/${ref}/attachments`;
      const issued = await portalRequest(
        s.t,
        s.customer,
        `${base}/${ready.id}`,
      );
      expect(issued.status).toBe(302);
      const location = issued.headers.get("location");
      if (!location) throw new Error("missing portal download location");
      const target = new URL(location);
      mockAuthenticatedSession(s.customer.user, { portal: "customer" });
      const initialBytes = await s.t.app.request(
        `http://${PORTAL_HOST}${target.pathname}${target.search}`,
        { headers: { host: PORTAL_HOST } },
      );
      expect(initialBytes.status).toBe(200);
      expect(Buffer.from(await initialBytes.arrayBuffer())).toEqual(bytes);
      await db
        .update(schema.submissionTable)
        .set({ formData: { summary: "Cannot sign in", gate: "off" } })
        .where(eq(schema.submissionTable.id, submission.id));
      const beforeAcceptance = await portalRequest(s.t, s.customer, base);
      expect(beforeAcceptance.status).toBe(200);
      expect(await names(beforeAcceptance)).not.toContain("retained.pdf");
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}`)).status,
      ).toBe(404);
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}/preview`))
          .status,
      ).toBe(404);
      mockAuthenticatedSession(s.customer.user, { portal: "customer" });
      const revoked = await s.t.app.request(
        `http://${PORTAL_HOST}${target.pathname}${target.search}`,
        { headers: { host: PORTAL_HOST } },
      );
      expect(revoked.status).toBe(404);
      await db
        .update(schema.attachmentTable)
        .set({ submissionFieldKey: "undeclared" })
        .where(eq(schema.attachmentTable.id, ready.id));
      expect(
        await names(await portalRequest(s.t, s.customer, base)),
      ).not.toContain("retained.pdf");
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}/preview`))
          .status,
      ).toBe(404);
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}`)).status,
      ).toBe(404);
      await db
        .update(schema.attachmentTable)
        .set({ submissionFieldKey: "hidden" })
        .where(eq(schema.attachmentTable.id, ready.id));
      const converted = await acceptSubmission(
        ref,
        s.t.workspaceId,
        s.t.requesterPerson.id,
        s.t.project.id,
        s.t.type.id,
        async () => true,
      );
      const list = await portalRequest(s.t, s.customer, base);
      expect(list.status).toBe(200);
      expect(await names(list)).not.toContain("retained.pdf");
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}`)).status,
      ).toBe(404);
      expect(
        (await portalRequest(s.t, s.customer, `${base}/${ready.id}/preview`))
          .status,
      ).toBe(404);
      expect(
        (
          await portalRequest(
            s.t,
            s.customer,
            `${base}/${pending.id}/complete`,
            { method: "POST" },
          )
        ).status,
      ).toBe(404);
      mockAuthenticatedSession(s.customer.user, { portal: "customer" });
      for (const [method, range] of [
        ["GET", undefined],
        ["HEAD", undefined],
        ["GET", "bytes=0-2"],
      ] as const) {
        const response = await s.t.app.request(
          `http://${PORTAL_HOST}${target.pathname}${target.search}`,
          {
            method,
            headers: { host: PORTAL_HOST, ...(range ? { Range: range } : {}) },
          },
        );
        expect(response.status).toBe(404);
      }
      mockAuthenticatedSession(s.t.requester.user);
      const staffList = await s.t.app.request(
        `/api/submissions/${ref}/attachments`,
      );
      expect(staffList.status).toBe(200);
      expect(await names(staffList)).toContain("retained.pdf");
      const staffPreview = await s.t.app.request(
        `/api/submissions/${ref}/attachments/${ready.id}/preview`,
      );
      expect(staffPreview.status).toBe(200);
      expect(Buffer.from(await staffPreview.arrayBuffer())).toEqual(bytes);
      const [retained] = await db
        .select()
        .from(schema.attachmentTable)
        .where(eq(schema.attachmentTable.id, ready.id));
      expect(retained).toMatchObject({
        submissionId: submission.id,
        workItemId: null,
        customerVisible: false,
        state: "ready",
      });
      expect(converted.workItem.id).toBeTruthy();
    } finally {
      if (originalRoot === undefined)
        // biome-ignore lint/suspicious/noUndeclaredEnvVars: restore isolated fixture setting.
        delete process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
      else process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = originalRoot;
      if (originalDriver === undefined)
        // biome-ignore lint/suspicious/noUndeclaredEnvVars: restore isolated fixture setting.
        delete process.env.TASKDESK_STORAGE_DRIVER;
      else process.env.TASKDESK_STORAGE_DRIVER = originalDriver;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("streams authorized portal/staff PDFs and hides duplicate, foreign, and deleted attachments", async () => {
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
    const originalRoot = process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
    const originalDriver = process.env.TASKDESK_STORAGE_DRIVER;
    const root = await mkdtemp(path.join(tmpdir(), "taskdesk-submission-pdf-"));
    process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = root;
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
    delete process.env.TASKDESK_STORAGE_DRIVER;
    try {
      const s = await seed();
      t = s.t;
      const pdfBytes = Buffer.from(
        "%PDF-1.4\n%Submission preview fixture\n%%EOF\n",
      );
      const objectKey = `submission-preview/${randomUUID()}.pdf`;
      await mkdir(path.join(root, "submission-preview"), { recursive: true });
      await writeFile(path.join(root, objectKey), pdfBytes);
      await db
        .update(schema.attachmentTable)
        .set({ objectKey, size: pdfBytes.byteLength })
        .where(eq(schema.attachmentTable.id, s.privateAttachment.id));

      const base = `/api/portal/submissions/SUB-${s.accepted.number}/attachments/${s.privateAttachment.id}/preview`;
      const portal = await portalRequest(t, s.owner, base);
      expect(portal.status).toBe(200);
      expect(Buffer.from(await portal.arrayBuffer())).toEqual(pdfBytes);

      const foreignRequester = await portalRequest(t, s.other, base);
      expect(foreignRequester.status).toBe(404);
      const duplicate = await portalRequest(
        t,
        s.other,
        `/api/portal/submissions/SUB-${s.duplicate.number}/attachments/${s.privateAttachment.id}/preview`,
      );
      expect(duplicate.status).toBe(404);

      mockAuthenticatedSession(s.t.requester.user);
      const staff = await t.app.request(
        `/api/submissions/SUB-${s.accepted.number}/attachments/${s.privateAttachment.id}/preview`,
      );
      expect(staff.status).toBe(200);
      expect(Buffer.from(await staff.arrayBuffer())).toEqual(pdfBytes);

      await db
        .update(schema.attachmentTable)
        .set({ state: "pending", deletedAt: null })
        .where(eq(schema.attachmentTable.id, s.privateAttachment.id));
      const pending = await portalRequest(t, s.owner, base);
      expect(pending.status).toBe(404);

      await db
        .update(schema.attachmentTable)
        .set({ state: "deleted", deletedAt: new Date() })
        .where(eq(schema.attachmentTable.id, s.privateAttachment.id));
      const deleted = await portalRequest(t, s.owner, base);
      expect(deleted.status).toBe(404);
    } finally {
      if (originalRoot === undefined)
        // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
        delete process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
      else process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = originalRoot;
      if (originalDriver === undefined)
        // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test sets this environment value for itself.
        delete process.env.TASKDESK_STORAGE_DRIVER;
      else process.env.TASKDESK_STORAGE_DRIVER = originalDriver;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a duplicate does not expose the linked work item's attachments on the portal", async () => {
    const s = await seed();
    t = s.t;
    const dup = await portalRequest(
      t,
      s.other,
      `/api/portal/submissions/SUB-${s.duplicate.number}/attachments`,
    );
    expect(dup.status).toBe(200);
    expect(await names(dup)).toEqual([]);
    // Control: the ACCEPTED submission of the owner still lists it.
    const ok = await portalRequest(
      t,
      s.owner,
      `/api/portal/submissions/SUB-${s.accepted.number}/attachments`,
    );
    expect(ok.status).toBe(200);
    expect(await names(ok)).toEqual(["owner-private.pdf"]);
  });

  it("direct repository reads bind both parent arms to the actual requester and acceptance state", async () => {
    const s = await seed(true);
    const visibleOwn = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: s.t.workspaceId,
          organisationId: s.owner.orgId,
          submissionId: s.accepted.id,
          objectKey: `own/${randomUUID()}`,
          filename: "own-submission.txt",
          mimeType: "text/plain",
          size: 1,
          state: "ready",
          customerVisible: true,
          uploadedBy: s.owner.person.id,
        })
        .returning(),
      "own submission attachment",
    );
    const hidden = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: s.t.workspaceId,
          organisationId: s.owner.orgId,
          submissionId: s.accepted.id,
          objectKey: `hidden/${randomUUID()}`,
          filename: "hidden-submission.txt",
          mimeType: "text/plain",
          size: 1,
          state: "ready",
          customerVisible: false,
          uploadedBy: s.owner.person.id,
        })
        .returning(),
      "hidden submission attachment",
    );
    const ownerIdentity = await resolveIdentity({
      userId: s.owner.user.id,
      credential: "session",
    });
    const otherIdentity = await resolveIdentity({
      userId: s.other.user.id,
      credential: "session",
    });
    const ownerRows = await listPortalSubmissionAttachments(db, ownerIdentity, {
      submissionId: s.accepted.id,
      workItemId: s.t.workItem.id,
    });
    expect(ownerRows.map(({ id }) => id)).toEqual(
      expect.arrayContaining([visibleOwn.id, s.privateAttachment.id]),
    );
    expect(ownerRows.map(({ filename }) => filename)).not.toContain(
      "hidden-submission.txt",
    );
    expect(
      await listPortalSubmissionAttachments(db, otherIdentity, {
        submissionId: s.accepted.id,
        workItemId: s.t.workItem.id,
      }),
    ).toEqual([]);
    expect(
      await listPortalSubmissionAttachments(db, ownerIdentity, {
        submissionId: s.duplicate.id,
        workItemId: s.t.workItem.id,
      }),
    ).toEqual([]);
    const staffIdentityBeforeRevocation = await resolveIdentity({
      userId: s.t.requester.user.id,
      credential: "session",
    });
    const staffVisible = await listStaffSubmissionAttachments(
      db,
      staffIdentityBeforeRevocation,
      {
        submissionId: s.accepted.id,
        workItemId: s.t.workItem.id,
      },
    );
    expect(staffIdentityBeforeRevocation).toMatchObject({
      side: "staff",
      personId: expect.any(String),
    });
    expect(staffVisible.map(({ id }) => id)).toContain(s.privateAttachment.id);
    expect(staffVisible.map(({ id }) => id)).toEqual(
      expect.arrayContaining([
        visibleOwn.id,
        hidden.id,
        s.privateAttachment.id,
      ]),
    );
    const staffPerson = requireRow(
      await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, s.t.requester.user.id)),
      "staff person for reach revocation",
    );
    const removedProjectMemberships = await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, staffPerson.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, s.t.workItem.projectId),
        ),
      )
      .returning({ id: schema.membershipTable.personId });
    expect(removedProjectMemberships).not.toHaveLength(0);
    const workspaceReachRows = await listStaffSubmissionAttachments(
      db,
      staffIdentityBeforeRevocation,
      {
        submissionId: s.accepted.id,
        workItemId: s.t.workItem.id,
      },
    );
    expect(workspaceReachRows.map(({ id }) => id)).toEqual(
      expect.arrayContaining([visibleOwn.id, hidden.id]),
    );
    expect(workspaceReachRows).toHaveLength(2);
    expect(workspaceReachRows.map(({ filename }) => filename)).toEqual(
      expect.arrayContaining(["own-submission.txt", "hidden-submission.txt"]),
    );
    expect(workspaceReachRows.map(({ id }) => id)).not.toContain(
      s.privateAttachment.id,
    );
    expect(
      await listStaffSubmissionAttachments(db, staffIdentityBeforeRevocation, {
        submissionId: s.duplicate.id,
        workItemId: s.t.workItem.id,
      }),
    ).toEqual([]);
    const workspaceMembership = await db
      .select({ userId: schema.workspaceUserTable.userId })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, s.t.workspaceId),
          eq(schema.workspaceUserTable.userId, s.t.requester.user.id),
        ),
      );
    expect(workspaceMembership).toHaveLength(1);
    const removedWorkspaceMemberships = await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, s.t.workspaceId),
          eq(schema.workspaceUserTable.userId, s.t.requester.user.id),
        ),
      )
      .returning({ userId: schema.workspaceUserTable.userId });
    expect(removedWorkspaceMemberships).toHaveLength(1);
    expect(
      await listStaffSubmissionAttachments(db, staffIdentityBeforeRevocation, {
        submissionId: s.accepted.id,
        workItemId: s.t.workItem.id,
      }),
    ).toEqual([]);
    expect(
      await listPortalSubmissionAttachments(db, null, {
        submissionId: s.accepted.id,
        workItemId: s.t.workItem.id,
      }),
    ).toEqual([]);
  });

  it("completion and content lookups require the persisted own submission or its accepted link", async () => {
    const s = await seed();
    // The seed's "private" adjective describes its owning work item's reach;
    // this attachment itself is customer-visible and is the accepted-transfer control.
    const acceptedTransferredAttachment = s.privateAttachment;
    const own = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: s.t.workspaceId,
          organisationId: s.owner.orgId,
          submissionId: s.accepted.id,
          objectKey: `own/${randomUUID()}`,
          filename: "completion-own.txt",
          mimeType: "text/plain",
          size: 1,
          state: "ready",
          customerVisible: true,
          uploadedBy: s.owner.person.id,
        })
        .returning(),
      "completion attachment",
    );
    const hiddenOwn = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: s.t.workspaceId,
          organisationId: s.owner.orgId,
          submissionId: s.accepted.id,
          objectKey: `hidden/${randomUUID()}`,
          filename: "completion-hidden.txt",
          mimeType: "text/plain",
          size: 1,
          state: "ready",
          customerVisible: false,
          uploadedBy: s.owner.person.id,
        })
        .returning(),
      "hidden completion attachment",
    );
    const identity = await resolveIdentity({
      userId: s.owner.user.id,
      credential: "session",
    });
    const otherIdentity = await resolveIdentity({
      userId: s.other.user.id,
      credential: "session",
    });
    expect(identity).toMatchObject({
      side: "customer",
      personId: s.owner.person.id,
    });
    expect(otherIdentity).toMatchObject({
      side: "customer",
      personId: s.other.person.id,
    });
    const sameRequesterNonaccepted = requireRow(
      await db
        .insert(schema.submissionTable)
        .values({
          organisationId: s.owner.orgId,
          requesterId: s.owner.person.id,
          requestTypeId: s.requestType.id,
          requestTypeVersionId: s.version.id,
          formData: {},
          state: "duplicate",
          workItemId: s.t.workItem.id,
          submittedAt: new Date(),
        })
        .returning(),
      "same requester nonaccepted submission",
    );
    const completionInput = {
      id: own.id,
      workspaceId: s.t.workspaceId,
      submissionId: s.accepted.id,
      acceptedParentId: s.t.workItem.id,
      requesterId: s.owner.person.id,
    };
    expect(
      await findSubmissionCompletionAttachment(db, identity, completionInput),
    ).toHaveLength(1);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        id: own.id,
        workspaceId: s.t.workspaceId,
        submissionId: s.accepted.id,
        linkedWorkItemId: null,
        portal: true,
      }),
    ).toHaveLength(1);
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        id: acceptedTransferredAttachment.id,
      }),
    ).toMatchObject([{ id: acceptedTransferredAttachment.id }]);
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        id: hiddenOwn.id,
      }),
    ).toEqual([]);
    const transferredInput = {
      id: acceptedTransferredAttachment.id,
      workspaceId: s.t.workspaceId,
      submissionId: s.accepted.id,
      linkedWorkItemId: s.t.workItem.id,
      portal: true,
    };
    expect(
      await findSubmissionAttachmentContent(db, identity, transferredInput),
    ).toMatchObject([{ id: acceptedTransferredAttachment.id }]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        id: hiddenOwn.id,
        workspaceId: s.t.workspaceId,
        submissionId: s.accepted.id,
        linkedWorkItemId: null,
        portal: true,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        submissionId: `missing-${randomUUID()}`,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        workspaceId: `foreign-${randomUUID()}`,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(
        db,
        otherIdentity,
        transferredInput,
      ),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        submissionId: s.duplicate.id,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        submissionId: sameRequesterNonaccepted.id,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        linkedWorkItemId: null,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, identity, {
        ...transferredInput,
        linkedWorkItemId: `forged-${randomUUID()}`,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionAttachmentContent(db, null, transferredInput),
    ).toEqual([]);
    expect(
      await findSubmissionCompletionAttachment(db, null, completionInput),
    ).toEqual([]);
    for (const submissionId of [`missing-${randomUUID()}`, s.duplicate.id]) {
      expect(
        await findSubmissionCompletionAttachment(db, identity, {
          ...completionInput,
          id: acceptedTransferredAttachment.id,
          submissionId,
        }),
      ).toEqual([]);
    }
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        id: acceptedTransferredAttachment.id,
        submissionId: sameRequesterNonaccepted.id,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        id: acceptedTransferredAttachment.id,
        submissionId: s.accepted.id,
        acceptedParentId: `forged-${randomUUID()}`,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        workspaceId: `foreign-${randomUUID()}`,
      }),
    ).toEqual([]);
    expect(
      await findSubmissionCompletionAttachment(db, identity, {
        ...completionInput,
        requesterId: s.other.person.id,
      }),
    ).toEqual([]);
  });

  it("a duplicate does not list the linked work item's attachments to staff either", async () => {
    const s = await seed();
    mockAuthenticatedSession(s.t.requester.user);
    const dup = await s.t.app.request(
      `/api/submissions/SUB-${s.duplicate.number}/attachments`,
    );
    expect(dup.status, await dup.clone().text()).toBe(200);
    expect(await names(dup)).toEqual([]);
    const ok = await s.t.app.request(
      `/api/submissions/SUB-${s.accepted.number}/attachments`,
    );
    expect(ok.status).toBe(200);
    expect(await names(ok)).toEqual(["owner-private.pdf"]);
  });

  it("keeps linked attachment reads on archived projects and closes them on reach revocation", async () => {
    const s = await seed(true);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, s.t.project.id));

    mockAuthenticatedSession(s.t.requester.user);
    const path = `/api/submissions/SUB-${s.accepted.number}/attachments`;
    const listed = await s.t.app.request(path);
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await names(listed)).toEqual(["owner-private.pdf"]);

    const identity = await resolveIdentity({
      userId: s.t.requester.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("staff caller identity did not resolve");
    const contentInput = {
      id: s.privateAttachment.id,
      workspaceId: s.t.workspaceId,
      submissionId: s.accepted.id,
      linkedWorkItemId: s.t.workItem.id,
      portal: false,
    };
    expect(
      await findSubmissionAttachmentContent(db, identity, contentInput),
    ).toHaveLength(1);

    const staffPerson = await personOf(s.t.requester.user.id);
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, staffPerson.id),
          eq(schema.membershipTable.scope, "project"),
          eq(schema.membershipTable.scopeId, s.t.project.id),
        ),
      );

    expect(
      await findSubmissionAttachmentContent(db, identity, contentInput),
    ).toEqual([]);
    const afterRevocation = await s.t.app.request(path);
    expect(afterRevocation.status, await afterRevocation.clone().text()).toBe(
      200,
    );
    expect(await names(afterRevocation)).toEqual([]);
  });

  it("staff attachment download and request-type writes audit the staff person, not the user", async () => {
    const s = await seed();
    const staff = await personOf(s.t.requester.user.id);
    expect(staff.id).not.toBe(s.t.requester.user.id);
    const own = requireRow(
      await db
        .insert(schema.attachmentTable)
        .values({
          workspaceId: s.t.workspaceId,
          organisationId: s.other.orgId,
          submissionId: s.duplicate.id,
          objectKey: `workspace/${s.t.workspaceId}/submission/${s.duplicate.id}/attachment/a2/own.pdf`,
          filename: "own.pdf",
          mimeType: "application/pdf",
          size: 5,
          state: "ready",
          customerVisible: true,
          uploadedBy: s.other.person.id,
        })
        .returning(),
      "own attachment",
    );
    mockAuthenticatedSession(s.t.requester.user);
    const download = await s.t.app.request(
      `/api/submissions/SUB-${s.duplicate.number}/attachments/${own.id}`,
    );
    expect(download.status, await download.clone().text()).toBe(302);
    const created = await s.t.app.request(
      `/api/request-types?workspaceId=${s.t.workspaceId}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Audited",
          group: "General",
          workItemTypeId: s.t.type.id,
          formSchema: { fields: [] },
        }),
      },
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const rows = await db
      .select({
        action: schema.auditLogTable.action,
        actorId: schema.auditLogTable.actorId,
        actorType: schema.auditLogTable.actorType,
      })
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.workspaceId, s.t.workspaceId),
          eq(schema.auditLogTable.actorType, "person"),
        ),
      );
    for (const action of ["attachment.downloaded", "request_type.created"]) {
      const row = rows.find((candidate) => candidate.action === action);
      expect(row, action).toBeDefined();
      expect(row?.actorId, action).toBe(staff.id);
    }
  });

  it("P1R2-4: portal list, download and preview stop once staff delete the converted work item or its project", async () => {
    const s = await seed();
    t = s.t;
    const base = `/api/portal/submissions/SUB-${s.accepted.number}/attachments`;
    const ownerIdentity = await resolveIdentity({
      userId: s.owner.user.id,
      credential: "session",
    });
    const contentInput = {
      id: s.privateAttachment.id,
      workspaceId: s.t.workspaceId,
      submissionId: s.accepted.id,
      linkedWorkItemId: s.t.workItem.id,
      portal: true,
    };

    // A file the requester sent after acceptance: on the work item, keyed under the submission,
    // so the portal host can serve it (CP-19) and the download baseline below is a real 302.
    await db
      .update(schema.attachmentTable)
      .set({
        objectKey: `workspace/${s.t.workspaceId}/submission/${s.accepted.id}/attachment/a1/secret.pdf`,
      })
      .where(eq(schema.attachmentTable.id, s.privateAttachment.id));
    const listed = await portalRequest(t, s.owner, base);
    expect(await names(listed)).toEqual(["owner-private.pdf"]);
    const download = await portalRequest(
      t,
      s.owner,
      `${base}/${s.privateAttachment.id}`,
    );
    expect(download.status).toBe(302);

    for (const [label, apply, undo] of [
      [
        "work item soft-deleted",
        () =>
          db
            .update(schema.workItemTable)
            .set({ deletedAt: new Date() })
            .where(eq(schema.workItemTable.id, s.t.workItem.id)),
        () =>
          db
            .update(schema.workItemTable)
            .set({ deletedAt: null })
            .where(eq(schema.workItemTable.id, s.t.workItem.id)),
      ],
      [
        "project deleted",
        () =>
          db
            .update(schema.projectTable)
            .set({ deletedAt: new Date() })
            .where(eq(schema.projectTable.id, s.t.project.id)),
        () =>
          db
            .update(schema.projectTable)
            .set({ deletedAt: null })
            .where(eq(schema.projectTable.id, s.t.project.id)),
      ],
    ] as const) {
      await apply();
      const list = await portalRequest(t, s.owner, base);
      expect(list.status, label).toBe(label === "project deleted" ? 404 : 200);
      if (label !== "project deleted")
        expect(await names(list), label).toEqual([]);
      for (const suffix of ["", "/preview"]) {
        const read = await portalRequest(
          t,
          s.owner,
          `${base}/${s.privateAttachment.id}${suffix}`,
        );
        expect(read.status, `${label} ${suffix || "download"}`).toBe(404);
      }
      // Defence in depth: the repository reads refuse it even with a stale link id.
      expect(
        await listPortalSubmissionAttachments(db, ownerIdentity, {
          submissionId: s.accepted.id,
          workItemId: s.t.workItem.id,
        }),
        label,
      ).toEqual([]);
      expect(
        await findSubmissionAttachmentContent(db, ownerIdentity, contentInput),
        label,
      ).toEqual([]);
      await undo();
    }

    const restored = await portalRequest(t, s.owner, base);
    expect(await names(restored)).toEqual(["owner-private.pdf"]);
  });

  it("P1R2-5: a portal presign beyond the organisation storage limit is refused with 429", async () => {
    const s = await seed();
    t = s.t;
    const open = requireRow(
      await db
        .insert(schema.submissionTable)
        .values({
          organisationId: s.owner.orgId,
          requesterId: s.owner.person.id,
          requestTypeId: s.requestType.id,
          requestTypeVersionId: s.version.id,
          formData: {},
          state: "new",
          submittedAt: new Date(),
        })
        .returning(),
      "open submission",
    );
    const [workspace] = await db
      .select({ organisationId: schema.workspaceTable.organisationId })
      .from(schema.workspaceTable)
      .where(eq(schema.workspaceTable.id, s.t.workspaceId));
    // The seeded 10-byte ready file already counts toward the limit.
    await db
      .insert(schema.organisationQuotaTable)
      .values({
        organisationId: workspace?.organisationId as string,
        maxStorageBytes: 15,
      })
      .onConflictDoUpdate({
        target: schema.organisationQuotaTable.organisationId,
        set: { maxStorageBytes: 15 },
      });
    const presign = (size: number) =>
      portalRequest(
        t,
        s.owner,
        `/api/portal/submissions/SUB-${open.number}/attachments/presign`,
        {
          method: "POST",
          body: { filename: "log.txt", contentType: "text/plain", size },
        },
      );
    const refused = await presign(10);
    expect(refused.status, await refused.clone().text()).toBe(429);
    expect(await refused.text()).toContain("storage limit");
    const fits = await presign(5);
    expect(fits.status, await fits.clone().text()).toBe(200);
  });
});
