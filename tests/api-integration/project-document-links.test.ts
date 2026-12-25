/**
 * Issue #25's bounded slice: `docs/03-features/projects-and-engagements.md`'s document
 * link routes ("Links to external systems ... Customer visibility is off by default").
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { idempotencyKeyTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectManageAccess,
  grantProjectRole,
} from "./helpers/fixtures";
import {
  approvePendingDeletion,
  ensureAgentSession,
  type PendingDeletionBody,
} from "./helpers/pending-deletion";

async function listDocumentLinks(projectId: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/document-links`);
}

async function addDocumentLink(projectId: string, body: unknown, key?: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/document-links`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function rewriteIdempotentResponseBody(
  idempotencyKey: string,
  responseBody: unknown,
) {
  const updated = await db
    .update(idempotencyKeyTable)
    .set({ responseBody })
    .where(eq(idempotencyKeyTable.key, idempotencyKey))
    .returning({ id: idempotencyKeyTable.id });
  if (updated.length !== 1) {
    throw new Error("rewriteIdempotentResponseBody: reservation missing");
  }
}

async function deleteDocumentLink(projectId: string, documentLinkId: string) {
  const { app } = createApp();
  return app.request(
    `/api/project/${projectId}/document-links/${documentLinkId}`,
    { method: "DELETE" },
  );
}

describe("API integration: project document links", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("rejects customer-visible staff Pages on add and update while allowing external links", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    const page = `${process.env.TASKDESK_AGENT_URL || "http://localhost:5173"}/agent/projects/help/pages/page`;
    expect(
      (
        await addDocumentLink(project.id, {
          title: "Page",
          url: page,
          customerVisible: true,
        })
      ).status,
    ).toBe(400);
    const created = await addDocumentLink(project.id, {
      title: "External",
      url: "https://external.example.test/doc",
      customerVisible: true,
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };
    const { app } = createApp();
    const updated = await app.request(
      `/api/project/${project.id}/document-links/${body.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: page }),
      },
    );
    expect(updated.status).toBe(400);
  });

  it("rejects a non-URL value", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const response = await addDocumentLink(project.id, {
      url: "not-a-url",
      title: "SOW",
    });

    expect(response.status).toBe(400);
  });

  it.each([
    "javascript:alert(document.cookie)",
    "data:text/html,<script>1</script>",
  ])(
    "rejects a %s URL (B2, Opus review of PR #438: stored-XSS via a non-http(s) scheme)",
    async (url) => {
      const member = await createWorkspaceMember({ role: "admin" });
      const { project } = await createProjectFixture({
        workspaceId: member.workspace.id,
      });
      await grantProjectManageAccess(member.user.id, project.id);
      await grantProjectRole(member.user.id, project.id, ["project:read"]);
      mockAuthenticatedSession(member.user);

      const response = await addDocumentLink(project.id, {
        url,
        title: "Malicious",
        customerVisible: true,
      });

      expect(response.status).toBe(400);

      const listResponse = await listDocumentLinks(project.id);
      const listed = (await listResponse.json()) as unknown[];
      expect(listed).toHaveLength(0);
    },
  );

  it("rejects a NUL byte in title", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const response = await addDocumentLink(project.id, {
      url: "https://example.com/sow.pdf",
      title: "Bad\u0000title",
    });

    expect(response.status).toBe(400);
  });

  it("rejects a title/url exceeding the length limit", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const response = await addDocumentLink(project.id, {
      url: `https://example.com/${"a".repeat(2048)}`,
      title: "SOW",
    });

    expect(response.status).toBe(400);
  });

  it("defaults customerVisible to false, adds, lists, and deletes a link", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    await ensureAgentSession(member.user.id);

    const addResponse = await addDocumentLink(project.id, {
      url: "https://example.com/sow.pdf",
      title: "Statement of work",
    });
    expect(addResponse.status).toBe(200);
    const added = (await addResponse.json()) as {
      id: string;
      customerVisible: boolean;
    };
    expect(added.customerVisible).toBe(false);

    const listResponse = await listDocumentLinks(project.id);
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as Array<{ id: string }>;
    expect(listed.map((l) => l.id)).toEqual([added.id]);

    // DELETE only requests: 202, and the link is still listed until the requester approves.
    const deleteResponse = await deleteDocumentLink(project.id, added.id);
    expect(deleteResponse.status).toBe(202);
    const pending = (await deleteResponse.json()) as PendingDeletionBody;
    const stillListed = (await (
      await listDocumentLinks(project.id)
    ).json()) as Array<{ id: string }>;
    expect(stillListed.map((l) => l.id)).toEqual([added.id]);

    const { app } = createApp();
    const approved = await approvePendingDeletion(app, member.user.id, pending);
    expect(approved.status, await approved.clone().text()).toBe(200);

    const secondDelete = await deleteDocumentLink(project.id, added.id);
    expect(secondDelete.status).toBe(404);

    const listAfterDelete = await listDocumentLinks(project.id);
    const listedAfterDelete = (await listAfterDelete.json()) as unknown[];
    expect(listedAfterDelete).toHaveLength(0);
  });

  it("404s deleting a document link that belongs to a different project", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: projectA } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "project-a",
    });
    await grantProjectManageAccess(member.user.id, projectA.id);
    const { project: projectB } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "project-b",
    });
    await grantProjectManageAccess(member.user.id, projectB.id);
    mockAuthenticatedSession(member.user);

    const addResponse = await addDocumentLink(projectA.id, {
      url: "https://example.com/sow.pdf",
      title: "Belongs to A",
    });
    const added = (await addResponse.json()) as { id: string };

    const response = await deleteDocumentLink(projectB.id, added.id);

    expect(response.status).toBe(404);
  });

  it("404s adding a link to a project belonging to another workspace", async () => {
    const memberA = await createWorkspaceMember({ role: "admin" });
    const memberB = await createWorkspaceMember({ role: "admin" });
    const { project: projectB } = await createProjectFixture({
      workspaceId: memberB.workspace.id,
    });
    await grantProjectManageAccess(memberB.user.id, projectB.id);
    mockAuthenticatedSession(memberA.user);

    const response = await addDocumentLink(projectB.id, {
      url: "https://example.com/sow.pdf",
      title: "Cross-tenant",
    });

    // Out of reach is the same 404 as a missing project (#720, `api-design.md`).
    expect(response.status).toBe(404);
  });

  it("rejects a NUL byte in the documentLinkId path param (F1, delta Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const response = await deleteDocumentLink(
      project.id,
      encodeURIComponent("\u0000x"),
    );

    expect(response.status).toBe(400);
  });

  it("replays keyed creation once only while authority, parent and target remain valid", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const { project: other } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "other",
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);
    const body = {
      url: "https://example.com/contract.pdf",
      title: "Signed contract",
      kind: "contract",
      description: "Board-approved copy",
      customerVisible: false,
    };
    const key = "document-link-create-replay-1";
    const write = () => addDocumentLink(project.id, body, key);
    const rows = () =>
      db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, project.id));
    const audits = () =>
      db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.entityType, "document_link"));

    const first = await write();
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown> & {
      id: string;
    };
    const createdAudits = await audits();
    expect(createdAudits).toHaveLength(1);
    expect(createdAudits[0]).toMatchObject({
      action: "document_link.created",
      entityType: "document_link",
      entityId: firstBody.id,
      before: null,
      after: { kind: "contract", customerVisible: false },
    });
    const auditedAfter = JSON.stringify(createdAudits[0]?.after);
    expect(auditedAfter).not.toContain(body.title);
    expect(auditedAfter).not.toContain(body.url);
    expect(auditedAfter).not.toContain(body.description);

    const replay = await write();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    expect(await rows()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    expect(
      (
        await addDocumentLink(
          project.id,
          { ...body, title: "A different document link" },
          key,
        )
      ).status,
    ).toBe(422);
    expect(await rows()).toHaveLength(1);

    for (const poisoned of [
      { ...firstBody, title: "Forged title" },
      { ...firstBody, url: "https://example.com/forged.pdf" },
      { ...firstBody, projectId: other.id },
      { ...firstBody, kind: "design" },
      { ...firstBody, description: null },
      { ...firstBody, customerVisible: true },
      { id: firstBody.id },
    ]) {
      await rewriteIdempotentResponseBody(key, poisoned);
      const response = await write();
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(
        "document_link_replay_result_unavailable",
      );
    }

    const [foreign] = await db
      .insert(schema.documentLinkTable)
      .values({
        projectId: other.id,
        url: "https://example.com/foreign.pdf",
        title: "Foreign document link",
      })
      .returning();
    if (!foreign) throw new Error("foreign document link missing");
    await rewriteIdempotentResponseBody(key, {
      ...firstBody,
      id: foreign.id,
    });
    expect((await write()).status).toBe(404);

    await rewriteIdempotentResponseBody(key, firstBody);
    const recovered = await write();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual(firstBody);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    expect((await write()).status).toBe(403);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "admin" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));

    await db
      .delete(schema.documentLinkTable)
      .where(eq(schema.documentLinkTable.id, firstBody.id));
    expect((await write()).status).toBe(404);
  });

  it("replays an accepted creation whose text PostgreSQL stored in UTF-8 form", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);
    const body = {
      url: "https://example.com/contract.pdf",
      title: "Signed \uD800 contract",
      description: "Note \uD800",
    };
    const key = "document-link-create-utf8-replay-1";
    const write = () => addDocumentLink(project.id, body, key);
    const rows = () =>
      db
        .select()
        .from(schema.documentLinkTable)
        .where(eq(schema.documentLinkTable.projectId, project.id));

    const first = await write();
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown> & {
      id: string;
    };
    expect(firstBody.title).toBe("Signed \uFFFD contract");
    expect(firstBody.description).toBe("Note \uFFFD");

    const replay = await write();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    expect(await rows()).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.entityType, "document_link")),
    ).toHaveLength(1);
  });

  it("rejects adding a link from a role without project:update", async () => {
    const member = await createWorkspaceMember({ role: "viewer" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const response = await addDocumentLink(project.id, {
      url: "https://example.com/sow.pdf",
      title: "Statement of work",
    });

    expect(response.status).toBe(403);
  });
});
