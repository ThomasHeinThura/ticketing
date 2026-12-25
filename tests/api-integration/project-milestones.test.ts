/**
 * Issue #25's bounded slice: `docs/03-features/projects-and-engagements.md`'s milestone
 * routes ("Milestones -- name, date, reached. The current milestone is derived as the
 * first not yet reached").
 */
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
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

async function listMilestones(projectId: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/milestones`);
}

async function createMilestone(projectId: string, body: unknown) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/milestones`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function updateMilestone(
  projectId: string,
  milestoneId: string,
  body: unknown,
) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/milestones/${milestoneId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function deleteMilestone(projectId: string, milestoneId: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/milestones/${milestoneId}`, {
    method: "DELETE",
  });
}

describe("API integration: project milestones", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("rejects unauthenticated requests", async () => {
    mockAnonymousSession();
    const response = await listMilestones("project-missing");
    expect(response.status).toBe(401);
  });

  it("rejects creation from a role without project:update", async () => {
    const member = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createMilestone(project.id, {
      name: "Kick-off",
      date: "2026-01-01T00:00:00.000Z",
    });

    expect(response.status).toBe(403);
  });

  it("creates, lists, marks reached, and deletes a milestone", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    await ensureAgentSession(member.user.id);

    const createResponse = await createMilestone(project.id, {
      name: "Kick-off",
      date: "2026-01-01T00:00:00.000Z",
    });
    expect(createResponse.status).toBe(200);
    const created = (await createResponse.json()) as {
      id: string;
      name: string;
      reachedAt: string | null;
    };
    expect(created.name).toBe("Kick-off");
    expect(created.reachedAt).toBeNull();

    const listResponse = await listMilestones(project.id);
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as Array<{ id: string }>;
    expect(listed.map((m) => m.id)).toEqual([created.id]);

    const markReachedResponse = await updateMilestone(project.id, created.id, {
      reached: true,
    });
    expect(markReachedResponse.status).toBe(200);
    const markedReached = (await markReachedResponse.json()) as {
      reachedAt: string | null;
    };
    expect(markedReached.reachedAt).not.toBeNull();

    const clearReachedResponse = await updateMilestone(project.id, created.id, {
      reached: false,
    });
    expect(clearReachedResponse.status).toBe(200);
    const clearedReached = (await clearReachedResponse.json()) as {
      reachedAt: string | null;
    };
    expect(clearedReached.reachedAt).toBeNull();

    // DELETE only requests: 202 and the milestone survives until the requester approves.
    const deleteResponse = await deleteMilestone(project.id, created.id);
    expect(deleteResponse.status).toBe(202);
    const pending = (await deleteResponse.json()) as PendingDeletionBody;
    const stillListed = (await (
      await listMilestones(project.id)
    ).json()) as Array<{
      id: string;
    }>;
    expect(stillListed.map((row) => row.id)).toEqual([created.id]);
    const { app } = createApp();
    const approved = await approvePendingDeletion(app, member.user.id, pending);
    expect(approved.status, await approved.clone().text()).toBe(200);

    const secondDelete = await deleteMilestone(project.id, created.id);
    expect(secondDelete.status).toBe(404);
  });

  it("keeps new milestones private by default and audits visible creations", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);

    const created = (await (
      await createMilestone(project.id, {
        name: "Kick-off",
        date: "2026-01-01T00:00:00.000Z",
      })
    ).json()) as { id: string; customerVisible: boolean };
    expect(created.customerVisible).toBe(false);

    const audit = () =>
      db
        .select()
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.entityType, "milestone"),
            eq(schema.auditLogTable.entityId, created.id),
          ),
        );
    expect(await audit()).toHaveLength(0);

    await updateMilestone(project.id, created.id, { name: "Start" });
    expect(await audit()).toHaveLength(0);

    const visibleResponse = await createMilestone(project.id, {
      name: "Customer launch",
      date: "2026-02-01T00:00:00.000Z",
      customerVisible: true,
    });
    expect(visibleResponse.status).toBe(200);
    const visible = (await visibleResponse.json()) as {
      id: string;
      customerVisible: boolean;
    };
    expect(visible.customerVisible).toBe(true);
    const visibleAudit = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, visible.id));
    expect(visibleAudit).toHaveLength(1);
    expect(visibleAudit[0]).toMatchObject({
      action: "milestone.visibility_changed",
      projectId: project.id,
    });

    // A rename alone does not touch visibility or the audit log.
    await updateMilestone(project.id, visible.id, { name: "Launch" });
    expect(await audit()).toHaveLength(0);

    const shared = await updateMilestone(project.id, created.id, {
      customerVisible: true,
    });
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({ customerVisible: true });
    const toggled = await audit();
    expect(toggled).toHaveLength(1);
    expect(toggled[0]).toMatchObject({
      action: "milestone.visibility_changed",
      projectId: project.id,
      before: { customerVisible: false },
      after: { customerVisible: true },
    });

    // Setting the same value again is not a change; hiding it again is.
    await updateMilestone(project.id, created.id, { customerVisible: true });
    expect(await audit()).toHaveLength(1);
    await updateMilestone(project.id, created.id, { customerVisible: false });
    expect(await audit()).toHaveLength(2);

    const listed = (await (await listMilestones(project.id)).json()) as Array<{
      id: string;
      customerVisible: boolean;
    }>;
    expect(listed).toEqual([
      expect.objectContaining({ id: created.id, customerVisible: false }),
      expect.objectContaining({ id: visible.id, customerVisible: true }),
    ]);
  });

  it("does not audit a private milestone creation and refuses a visibility update without project:update", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    await grantProjectManageAccess(admin.user.id, project.id);
    mockAuthenticatedSession(admin.user);
    const response = await createMilestone(project.id, {
      name: "Internal",
      date: "2026-02-01T00:00:00.000Z",
      customerVisible: false,
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as {
      id: string;
      customerVisible: boolean;
    };
    expect(created.customerVisible).toBe(false);
    const rows = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, created.id));
    expect(rows).toHaveLength(0);

    const member = await createWorkspaceMember({ role: "member" });
    const other = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, other.project.id);
    mockAuthenticatedSession(member.user);
    const denied = await updateMilestone(other.project.id, created.id, {
      customerVisible: true,
    });
    expect(denied.status).toBe(403);
  });

  it("rejects a malformed body (missing date)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createMilestone(project.id, { name: "No date" });
    expect(response.status).toBe(400);
  });

  it("404s for a project belonging to another workspace", async () => {
    const memberA = await createWorkspaceMember({ role: "admin" });
    const memberB = await createWorkspaceMember({ role: "admin" });
    const { project: projectB } = await createProjectFixture({
      workspaceId: memberB.workspace.id,
    });
    await grantProjectManageAccess(memberB.user.id, projectB.id);
    mockAuthenticatedSession(memberA.user);

    const response = await createMilestone(projectB.id, {
      name: "Cross-tenant",
      date: "2026-01-01T00:00:00.000Z",
    });

    // Out of reach is the same 404 as a missing project (#720, `api-design.md`).
    expect(response.status).toBe(404);
  });

  it("rejects a NUL byte in name (S1, Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createMilestone(project.id, {
      name: "Bad\u0000name",
      date: "2026-01-01T00:00:00.000Z",
    });

    expect(response.status).toBe(400);
  });

  it("rejects a name exceeding the length limit (S3, Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createMilestone(project.id, {
      name: "a".repeat(201),
      date: "2026-01-01T00:00:00.000Z",
    });

    expect(response.status).toBe(400);
  });

  it("rejects a NUL byte in the milestoneId path param (F1, delta Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await updateMilestone(
      project.id,
      encodeURIComponent("\u0000x"),
      { reached: true },
    );

    expect(response.status).toBe(400);
  });
});
