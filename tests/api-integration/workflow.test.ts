/**
 * Issue #31's bounded slice: persistence + minimal admin CRUD for
 * `docs/03-features/workflows.md`'s lifecycle engine -- `workflow`, `workflow_version`,
 * `workflow_transition`, `scheduled_transition`. Does NOT cover the state-transition
 * EXECUTION route (`POST /api/work-items/{key}/transition`) or `GET /transitions` --
 * those are a follow-up issue, tracked separately, and depend on the not-yet-built
 * `approval` table (#36) for full `requires_approval`/`requires_cab` semantics.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import createProjectCtrl from "../../apps/api/src/project/controllers/create-project";
import {
  insertWorkflow,
  listWorkflowsInWorkspace,
} from "../../apps/api/src/workflow/repository";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createProjectLimitedWorkspaceMember,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";
import {
  deleteThroughApproval,
  ensureAgentSession,
} from "./helpers/pending-deletion";
import {
  captureBackendPid,
  waitForLockBlockedBy,
} from "./helpers/postgres-lock-wait";
import { addMember } from "./helpers/reach-world";

async function listWorkflows(workspaceId: string, init?: RequestInit) {
  const { app } = createApp();
  return app.request(`/api/workflows?workspaceId=${workspaceId}`, init);
}

async function createWorkflow(body: unknown) {
  const { app } = createApp();
  return app.request("/api/workflows", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function getWorkflow(id: string, init?: RequestInit) {
  const { app } = createApp();
  return app.request(`/api/workflows/${id}`, init);
}

async function createWorkflowVersion(id: string, body: unknown) {
  const { app } = createApp();
  return app.request(`/api/workflows/${id}/versions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function publishWorkflowVersion(
  id: string,
  number: number,
  init?: RequestInit,
) {
  const { app } = createApp();
  return app.request(`/api/workflows/${id}/versions/${number}/publish`, {
    method: "POST",
    ...init,
  });
}

async function validateWorkflowVersion(
  id: string,
  number: number,
  init?: RequestInit,
) {
  const { app } = createApp();
  return app.request(`/api/workflows/${id}/versions/${number}/validate`, {
    method: "POST",
    ...init,
  });
}

/** Seeds two `state_template` rows for `workspaceId`, in different groups. */
async function seedStateTemplates(workspaceId: string) {
  const [backlog, done] = await db
    .insert(schema.stateTemplateTable)
    .values([
      { workspaceId, key: "backlog", name: "Backlog", group: "backlog" },
      { workspaceId, key: "done", name: "Done", group: "completed" },
    ])
    .returning();
  return {
    backlog: requireRow([backlog], "seedStateTemplates: backlog"),
    done: requireRow([done], "seedStateTemplates: done"),
  };
}

describe("API integration: workflow persistence", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("rejects unauthenticated requests", async () => {
    mockAnonymousSession();
    const response = await listWorkflows("workspace-missing");
    expect(response.status).toBe(401);
  });

  it("rejects creation from a role without workflow:manage", async () => {
    const member = await createWorkspaceMember({
      role: "member",
    });
    mockAuthenticatedSession(member.user);

    const response = await createWorkflow({
      workspaceId: member.workspace.id,
      key: "default",
      name: "Default workflow",
    });

    expect(response.status).toBe(403);
  });

  it("a member (workflow:read) can list workflows but not create one", async () => {
    const member = await createWorkspaceMember({
      role: "member",
    });
    mockAuthenticatedSession(member.user);

    const response = await listWorkflows(member.workspace.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it.each([
    { initialRole: "owner", duplicateRole: "owner", shape: "same role" },
    { initialRole: "admin", duplicateRole: "member", shape: "different role" },
  ])(
    "refuses legacy workspace reach after a duplicate $shape membership is added",
    async ({ initialRole, duplicateRole }) => {
      const member = await createWorkspaceMember({
        role: initialRole,
      });
      const workflow = await insertWorkflow({
        workspaceId: member.workspace.id,
        key: `duplicate-membership-${randomUUID()}`,
        name: "Duplicate membership reach check",
      });
      if (!workflow) throw new Error("Expected inserted workflow");
      const identity = await resolveIdentity({
        userId: member.user.id,
        credential: "session",
      });
      expect(identity).not.toBeNull();
      if (!identity) throw new Error("Expected resolved member identity");

      expect(
        (await listWorkflowsInWorkspace(identity, member.workspace.id)).map(
          (row) => row.id,
        ),
      ).toEqual([workflow.id]);

      await db.insert(schema.workspaceUserTable).values({
        workspaceId: member.workspace.id,
        userId: member.user.id,
        role: duplicateRole,
        joinedAt: new Date(),
      });

      expect(
        await listWorkflowsInWorkspace(identity, member.workspace.id),
      ).toEqual([]);
    },
  );

  it("allows an unknown literal assignee id to be saved when authoring a version", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { backlog, done } = await seedStateTemplates(owner.workspace.id);
    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "authoring-assignee",
      name: "Authoring assignee workflow",
    });
    expect(createResponse.status).toBe(200);
    const workflow = (await createResponse.json()) as { id: string };

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: done.id,
          effects: [
            { kind: "set_assignee", personId: "person-not-yet-created" },
          ],
          notePolicy: "none",
          noteVisibility: "internal",
        },
      ],
    });
    expect(versionResponse.status).toBe(200);
    expect((await versionResponse.json()).number).toBe(1);
  });

  it("validates and publishes against every reachable workspace project, including empty and archived projects", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(owner.user);
    const { backlog, done } = await seedStateTemplates(owner.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "all-projects",
      name: "All projects workflow",
    });
    expect(workflowResponse.status).toBe(200);
    const workflow = (await workflowResponse.json()) as { id: string };
    const type = requireRow(
      await db
        .insert(schema.workItemTypeTable)
        .values({
          workspaceId: owner.workspace.id,
          key: "all-projects-type",
          name: "All projects type",
          category: "delivery",
          workflowId: workflow.id,
        })
        .returning(),
      "all-projects work item type",
    );
    expect(type.workflowId).toBe(workflow.id);

    const emptyProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Empty adopting project",
    });
    const archivedProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Archived adopting project",
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, archivedProject.project.id));
    for (const project of [emptyProject.project, archivedProject.project]) {
      await db.insert(schema.stateTable).values([
        { projectId: project.id, stateTemplateId: backlog.id, isDefault: true },
        { projectId: project.id, stateTemplateId: done.id, position: 1 },
      ]);
      await grantProjectRole(owner.user.id, project.id, ["project:read"]);
    }

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    expect(versionResponse.status).toBe(200);
    const version = (await versionResponse.json()) as {
      number: number;
      id: string;
    };

    const rawKey = `taskdesk_test_${randomUUID()}`;
    await db.insert(schema.apikeyTable).values({
      referenceId: owner.user.id,
      userId: owner.user.id,
      key: createHash("sha256")
        .update(rawKey)
        .digest()
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, ""),
      name: "workflow validation scope test key",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: JSON.stringify({ workflow: ["manage"] }),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const keyRequest = {
      headers: { authorization: `Bearer ${rawKey}` },
    };

    const validationResponse = await validateWorkflowVersion(
      workflow.id,
      version.number,
      keyRequest,
    );
    expect(
      validationResponse.status,
      await validationResponse.clone().text(),
    ).toBe(200);
    const validation = (await validationResponse.json()) as {
      valid: boolean;
      projects: {
        projectId: string;
        valid: boolean;
        stuckWorkItemKeys: string[];
      }[];
    };
    expect(validation.valid).toBe(true);
    expect(
      validation.projects.map((project) => project.projectId).sort(),
    ).toEqual([emptyProject.project.id, archivedProject.project.id].sort());
    expect(
      validation.projects.every(
        (project) => project.valid && project.stuckWorkItemKeys.length === 0,
      ),
    ).toBe(true);

    const publishResponse = await publishWorkflowVersion(
      workflow.id,
      version.number,
      keyRequest,
    );
    expect(publishResponse.status, await publishResponse.clone().text()).toBe(
      200,
    );
    const [publishedWorkflow] = await db
      .select()
      .from(schema.workflowTable)
      .where(eq(schema.workflowTable.id, workflow.id));
    const [publishedVersion] = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.id, version.id));
    expect(publishedWorkflow?.activeVersionId).toBe(version.id);
    expect(publishedVersion?.publishedAt).toBeInstanceOf(Date);
  });

  it("returns generic refusal and leaves publication untouched when any empty archived workspace project is unreachable", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "hidden-project",
      name: "Hidden project workflow",
    });
    expect(workflowResponse.status).toBe(200);
    const workflow = (await workflowResponse.json()) as { id: string };
    await db.insert(schema.workItemTypeTable).values({
      workspaceId: admin.workspace.id,
      key: "hidden-project-type",
      name: "Hidden project type",
      category: "delivery",
      workflowId: workflow.id,
    });

    const reachableProject = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Reachable adopting project",
    });
    const hiddenArchivedProject = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Hidden archived adopting project",
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, hiddenArchivedProject.project.id));
    await grantProjectRole(admin.user.id, reachableProject.project.id, [
      "project:read",
    ]);

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    expect(versionResponse.status).toBe(200);
    const version = (await versionResponse.json()) as {
      number: number;
      id: string;
    };

    const validationResponse = await validateWorkflowVersion(
      workflow.id,
      version.number,
    );
    const validationText = await validationResponse.clone().text();
    expect(validationResponse.status).toBe(403);
    expect(validationText).toBe("Workflow project access required");
    expect(validationText).not.toContain(reachableProject.project.id);
    expect(validationText).not.toContain(hiddenArchivedProject.project.id);
    expect(validationText).not.toContain("Hidden archived adopting project");

    const publishResponse = await publishWorkflowVersion(
      workflow.id,
      version.number,
    );
    expect(publishResponse.status).toBe(403);
    expect(await publishResponse.text()).toBe(
      "Workflow project access required",
    );
    const [unpublishedWorkflow] = await db
      .select()
      .from(schema.workflowTable)
      .where(eq(schema.workflowTable.id, workflow.id));
    const [unpublishedVersion] = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.id, version.id));
    expect(unpublishedWorkflow?.activeVersionId).toBeNull();
    expect(unpublishedVersion?.publishedAt).toBeNull();
    expect(unpublishedVersion?.publishedBy).toBeNull();
  });

  it("keeps WF-9 validation on one PostgreSQL snapshot when project reach is revoked mid-read", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "snapshot-validation",
      name: "Snapshot validation",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const project = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    await grantProjectRole(admin.user.id, project.project.id, ["project:read"]);
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as { number: number };
    const repository = await import("../../apps/api/src/workflow/repository");
    const original = repository.hasCompleteWorkflowProjectReach;
    let releaseRead!: () => void;
    let reachedOracle!: () => void;
    const readPaused = new Promise<void>((resolve) => {
      reachedOracle = resolve;
    });
    const continueRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const spy = vi
      .spyOn(repository, "hasCompleteWorkflowProjectReach")
      .mockImplementation(async (identity, workflowId, executor) => {
        const result = await original(identity, workflowId, executor);
        reachedOracle();
        await continueRead;
        return result;
      });
    try {
      const responsePromise = validateWorkflowVersion(
        workflow.id,
        version.number,
      );
      await readPaused;
      const [person] = await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, admin.user.id))
        .limit(1);
      if (!person) throw new Error("Expected person fixture");
      await db
        .delete(schema.membershipTable)
        .where(eq(schema.membershipTable.personId, person.id));
      releaseRead();
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        projects: Array<{ projectId: string }>;
      };
      expect(result.projects.map(({ projectId }) => projectId)).toContain(
        project.project.id,
      );
    } finally {
      releaseRead();
      spy.mockRestore();
    }
  });

  it("does not count a malformed cross-scope role row as WF-9 project reach", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "malformed-reach",
      name: "Malformed reach",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const project = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, admin.user.id))
      .limit(1);
    if (!person) throw new Error("Expected person fixture");
    const [wrongScopeRole] = await db
      .insert(schema.roleTable)
      .values({
        scope: "workspace",
        workspaceId: admin.workspace.id,
        key: "malformed-project-reach",
        name: "Malformed project reach",
        rank: 1,
        capabilities: ["project:read"],
      })
      .returning();
    if (!wrongScopeRole) throw new Error("Expected malformed role fixture");
    // Legacy bad data: #181's role-scope FK now refuses this row, so plant it with FK triggers off.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(schema.membershipTable).values({
        personId: person.id,
        scope: "project",
        scopeId: project.project.id,
        roleId: wrongScopeRole.id,
        seesAll: false,
      });
    });
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as { number: number };
    const validation = await validateWorkflowVersion(
      workflow.id,
      version.number,
    );
    expect(validation.status).toBe(403);
    expect(await validation.text()).toBe("Workflow project access required");
  });

  it("re-reads the adopting set after the workspace fence, so a project inserted mid-publish blocks with 403", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "ssi-publication",
      name: "SSI publication",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const project = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    await grantProjectRole(admin.user.id, project.project.id, ["project:read"]);
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as {
      number: number;
      id: string;
    };
    const repository = await import("../../apps/api/src/workflow/repository");
    // Hold the workspace FOR NO KEY UPDATE on a second connection — the same
    // lock publish takes first — so publish parks on its fence until the
    // competing project insert has committed underneath it.
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    let publishAtLock!: () => void;
    const atLock = new Promise<void>((resolve) => {
      publishAtLock = resolve;
    });
    const originalLock = repository.lockWorkspaceForNoKeyUpdate;
    const lockSpy = vi
      .spyOn(repository, "lockWorkspaceForNoKeyUpdate")
      .mockImplementation(async (...args) => {
        publishAtLock();
        return originalLock(...args);
      });
    let gatePid: number | undefined;
    const gate = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.workspaceTable.id })
        .from(schema.workspaceTable)
        .where(eq(schema.workspaceTable.id, admin.workspace.id))
        .for("no key update")
        .limit(1);
      gatePid = await captureBackendPid(tx);
      lockHeld();
      // Publish has invoked its workspace fence; wait for PostgreSQL itself to
      // report it queued behind this row lock before inserting the project.
      await atLock;
      if (gatePid === undefined) throw new Error("missing gate backend pid");
      await waitForLockBlockedBy(gatePid);
      await tx.insert(schema.projectTable).values({
        workspaceId: admin.workspace.id,
        name: "Inserted mid-publish adopting project",
        slug: `mid-publish-${randomUUID()}`,
      });
    });
    try {
      await held;
      const responsePromise = publishWorkflowVersion(
        workflow.id,
        version.number,
      );
      await gate;
      const response = await responsePromise;
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Workflow project access required");
      const [storedWorkflow] = await db
        .select()
        .from(schema.workflowTable)
        .where(eq(schema.workflowTable.id, workflow.id));
      const [storedVersion] = await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.id, version.id));
      expect(storedWorkflow?.activeVersionId).toBeNull();
      expect(storedVersion?.publishedAt).toBeNull();
      expect(storedVersion?.publishedBy).toBeNull();
    } finally {
      lockSpy.mockRestore();
    }
  });

  it("publish waits behind createProject's workspace lock, then re-reads the new unreachable project and returns 403", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const creator = await addMember(admin.workspace.id, "admin");
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "create-project-race",
      name: "Create project race",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as {
      id: string;
      number: number;
    };
    const projectRepository = await import(
      "../../apps/api/src/project/repository"
    );
    const originalOrderingLock = projectRepository.lockProjectOrdering;
    let releaseCreate!: () => void;
    let createParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      createParked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let createPid: number | undefined;
    let parkedOnce = false;
    const spy = vi
      .spyOn(projectRepository, "lockProjectOrdering")
      .mockImplementation(async (...args) => {
        if (!parkedOnce && args[1] === admin.workspace.id) {
          parkedOnce = true;
          createPid = await captureBackendPid(args[0]);
          createParked();
          await release;
        }
        return originalOrderingLock(...args);
      });
    try {
      const createPromise = createProjectCtrl(
        admin.workspace.id,
        "Inserted by concurrent createProject",
        "Folder",
        `create-race-${randomUUID()}`,
        {
          kind: "project",
          supportLevel: null,
          serviceCalendarId: null,
          organisationId: null,
        },
        creator.user.id,
      );
      await parked;
      const publishPromise = publishWorkflowVersion(
        workflow.id,
        version.number,
      );
      if (createPid === undefined)
        throw new Error("missing create backend pid");
      await waitForLockBlockedBy(createPid);
      releaseCreate();
      const [createdProject, publishResponse] = await Promise.all([
        createPromise,
        publishPromise,
      ]);
      if (!createdProject) throw new Error("createProject returned no row");
      expect(createdProject.workspaceId).toBe(admin.workspace.id);
      expect(publishResponse.status).toBe(403);
      expect(await publishResponse.text()).toBe(
        "Workflow project access required",
      );
      const [storedWorkflow] = await db
        .select()
        .from(schema.workflowTable)
        .where(eq(schema.workflowTable.id, workflow.id));
      const [storedVersion] = await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.id, version.id));
      expect(storedWorkflow?.activeVersionId).toBeNull();
      expect(storedVersion?.publishedAt).toBeNull();
      expect(storedVersion?.publishedBy).toBeNull();
    } finally {
      releaseCreate();
      spy.mockRestore();
    }
  });

  it("re-checks workflow:manage after the workspace lock, so a downgrade committed while publish waited returns 403", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "capability-downgrade",
      name: "Capability downgrade",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as {
      id: string;
      number: number;
    };

    let releaseHolder!: () => void;
    let holderParked!: () => void;
    const parked = new Promise<void>((resolve) => {
      holderParked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderPid: number | undefined;
    const holder = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.workspaceTable.id })
        .from(schema.workspaceTable)
        .where(eq(schema.workspaceTable.id, admin.workspace.id))
        .for("no key update")
        .limit(1);
      holderPid = await captureBackendPid(tx);
      holderParked();
      await release;
    });
    try {
      await parked;
      const responsePromise = publishWorkflowVersion(
        workflow.id,
        version.number,
      );
      if (holderPid === undefined)
        throw new Error("missing holder backend pid");
      await waitForLockBlockedBy(holderPid);
      await db
        .update(schema.workspaceUserTable)
        .set({ role: "member" })
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, admin.workspace.id),
            eq(schema.workspaceUserTable.userId, admin.user.id),
          ),
        );
      releaseHolder();
      await holder;
      const response = await responsePromise;
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Insufficient permissions");
      const [storedWorkflow] = await db
        .select()
        .from(schema.workflowTable)
        .where(eq(schema.workflowTable.id, workflow.id));
      const [storedVersion] = await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.id, version.id));
      expect(storedWorkflow?.activeVersionId).toBeNull();
      expect(storedVersion?.publishedAt).toBeNull();
      expect(storedVersion?.publishedBy).toBeNull();
    } finally {
      releaseHolder();
      await holder.catch(() => {});
    }
  });

  it("retries a wrapped 40001 once, then publishes", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "retry-40001",
      name: "Retry 40001",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as {
      number: number;
      id: string;
    };
    const repository = await import("../../apps/api/src/workflow/repository");
    const originalStamp = repository.stampVersionPublished;
    let thrown = false;
    const stampSpy = vi
      .spyOn(repository, "stampVersionPublished")
      .mockImplementation(async (executor, versionId, publishedBy) => {
        if (!thrown) {
          thrown = true;
          throw Object.assign(new Error("serialization_failure"), {
            code: "40001",
          });
        }
        return originalStamp(executor, versionId, publishedBy);
      });
    try {
      const response = await publishWorkflowVersion(
        workflow.id,
        version.number,
      );
      expect(response.status).toBe(200);
      const [storedVersion] = await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.id, version.id));
      expect(storedVersion?.publishedAt).not.toBeNull();
    } finally {
      stampSpy.mockRestore();
    }
  });

  it("exhausts the retry loop into 409 workflow_publish_conflict on persistent 40P01", async () => {
    const admin = await createProjectLimitedWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { backlog, done } = await seedStateTemplates(admin.workspace.id);
    const workflowResponse = await createWorkflow({
      workspaceId: admin.workspace.id,
      key: "retry-40p01",
      name: "Retry 40P01",
    });
    const workflow = (await workflowResponse.json()) as { id: string };
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        { fromStateTemplateId: backlog.id, toStateTemplateId: done.id },
        { fromStateTemplateId: done.id, toStateTemplateId: backlog.id },
      ],
    });
    const version = (await versionResponse.json()) as {
      number: number;
      id: string;
    };
    const repository = await import("../../apps/api/src/workflow/repository");
    let attempts = 0;
    const stampSpy = vi
      .spyOn(repository, "stampVersionPublished")
      .mockImplementation(async () => {
        attempts += 1;
        throw Object.assign(new Error("deadlock_detected"), {
          code: "40P01",
        });
      });
    try {
      const response = await publishWorkflowVersion(
        workflow.id,
        version.number,
      );
      expect(response.status).toBe(409);
      expect(await response.text()).toBe("workflow_publish_conflict");
      expect(attempts).toBe(3);
      const [storedVersion] = await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.id, version.id));
      expect(storedVersion?.publishedAt).toBeNull();
    } finally {
      stampSpy.mockRestore();
    }
  });

  it("allows a workflow-scoped API key to read reachable list and detail rows", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "key-readable",
      name: "Key-readable workflow",
    });
    expect(createResponse.status).toBe(200);
    const workflow = (await createResponse.json()) as { id: string };
    const rawKey = `taskdesk_test_${randomUUID()}`;
    await db.insert(schema.apikeyTable).values({
      referenceId: owner.user.id,
      userId: owner.user.id,
      key: createHash("sha256")
        .update(rawKey)
        .digest()
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, ""),
      name: "workflow read scope test key",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: JSON.stringify({ workflow: ["read"] }),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const keyRequest = {
      headers: { authorization: `Bearer ${rawKey}` },
    };

    const listResponse = await listWorkflows(owner.workspace.id, keyRequest);
    expect(listResponse.status, await listResponse.clone().text()).toBe(200);
    expect(await listResponse.json()).toHaveLength(1);

    const detailResponse = await getWorkflow(workflow.id, keyRequest);
    expect(detailResponse.status, await detailResponse.clone().text()).toBe(
      200,
    );
    expect((await detailResponse.json()).id).toBe(workflow.id);
  });

  it("WF-1 / WF-6 / WF-7: creates a workflow, a version, and publishes it", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { backlog, done } = await seedStateTemplates(owner.workspace.id);

    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "default",
      name: "Default workflow",
    });
    expect(createResponse.status).toBe(200);
    const workflow = (await createResponse.json()) as {
      id: string;
      activeVersionId: string | null;
      versions: unknown[];
    };
    expect(workflow.activeVersionId).toBeNull();
    expect(workflow.versions).toEqual([]);

    const listResponse = await listWorkflows(owner.workspace.id);
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toHaveLength(1);

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: done.id,
          effects: [
            { kind: "set_assignee", personId: "person-not-yet-created" },
          ],
          notePolicy: "none",
          noteVisibility: "internal",
        },
      ],
    });
    expect(versionResponse.status).toBe(200);
    const version = (await versionResponse.json()) as {
      number: number;
      transitions: { fromStateTemplateId: string; toStateTemplateId: string }[];
    };
    expect(version.number).toBe(1);
    expect(version.transitions).toHaveLength(1);
    expect(version.transitions[0]?.toStateTemplateId).toBe(done.id);

    const publishResponse = await publishWorkflowVersion(
      workflow.id,
      version.number,
    );
    expect(publishResponse.status).toBe(200);
    const published = (await publishResponse.json()) as {
      publishedAt: string | null;
    };
    expect(published.publishedAt).not.toBeNull();

    const getResponse = await getWorkflow(workflow.id);
    expect(getResponse.status).toBe(200);
    const fetched = (await getResponse.json()) as {
      activeVersionId: string | null;
      versions: unknown[];
    };
    expect(fetched.activeVersionId).not.toBeNull();
    expect(fetched.versions).toHaveLength(1);
  });

  it("refuses a structurally invalid draft version with a 400, persisting nothing", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { backlog } = await seedStateTemplates(owner.workspace.id);

    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "default",
      name: "Default workflow",
    });
    const workflow = (await createResponse.json()) as { id: string };

    // References a to-state-template id that does not exist in this workspace.
    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: "state-template-does-not-exist",
        },
      ],
    });
    expect(versionResponse.status).toBe(400);

    const rows = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.workflowId, workflow.id));
    expect(rows).toHaveLength(0);
  });

  it("recognizes but refuses held set_field in a mixed authoring request before persistence", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { backlog, done } = await seedStateTemplates(owner.workspace.id);
    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "field-effect-held",
      name: "Field effect held",
    });
    const workflow = (await createResponse.json()) as { id: string };
    const transitionsBefore = await db
      .select()
      .from(schema.workflowTransitionTable);

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: done.id,
          effects: [
            { kind: "pause_sla" },
            { kind: "set_field", field: "resolution", value: "fixed" },
          ],
        },
      ],
    });
    expect(versionResponse.status).toBe(400);
    expect(await versionResponse.text()).toContain(
      "set_field is held for this release and cannot be authored",
    );

    const versions = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.workflowId, workflow.id));
    expect(versions).toHaveLength(0);

    const transitionsAfter = await db
      .select()
      .from(schema.workflowTransitionTable);
    expect(transitionsAfter).toHaveLength(transitionsBefore.length);
  });

  it("a workflow from another workspace is not reachable (404, not 403)", async () => {
    const ownerA = await createWorkspaceMember({ role: "owner" });
    const ownerB = await createWorkspaceMember({ role: "owner" });

    mockAuthenticatedSession(ownerA.user);
    const createResponse = await createWorkflow({
      workspaceId: ownerA.workspace.id,
      key: "default",
      name: "Default workflow",
    });
    const workflow = (await createResponse.json()) as { id: string };

    mockAuthenticatedSession(ownerB.user);
    const response = await getWorkflow(workflow.id);
    expect(response.status).toBe(404);
  });

  it("deletes a workspace that has a role-gated workflow transition (B1)", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { backlog, done } = await seedStateTemplates(owner.workspace.id);

    const [role] = await db
      .insert(schema.roleTable)
      .values({
        scope: "workspace",
        workspaceId: owner.workspace.id,
        key: "reviewer",
        name: "Reviewer",
        rank: 0,
      })
      .returning();
    const roleId = requireRow([role], "role-gated transition: role").id;

    const createResponse = await createWorkflow({
      workspaceId: owner.workspace.id,
      key: "default",
      name: "Default workflow",
    });
    const workflow = (await createResponse.json()) as { id: string };

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: done.id,
          roleId,
          notePolicy: "none",
          noteVisibility: "internal",
        },
      ],
    });
    expect(versionResponse.status).toBe(200);

    // The workspace DELETE only requests (202); the typed-name + step-up approval deletes
    // it (and, with it, the role-gated workflow).
    await ensureAgentSession(owner.user.id);
    const { app } = createApp();
    await deleteThroughApproval(
      app,
      owner.user,
      `/api/workspace/${owner.workspace.id}`,
      { typedName: owner.workspace.name },
    );

    const remainingWorkflows = await db
      .select()
      .from(schema.workflowTable)
      .where(eq(schema.workflowTable.id, workflow.id));
    expect(remainingWorkflows).toHaveLength(0);

    const remainingVersions = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.workflowId, workflow.id));
    expect(remainingVersions).toHaveLength(0);
  });

  it("rejects a transition that references another workspace's role (B2), persisting nothing", async () => {
    const ownerA = await createWorkspaceMember({ role: "owner" });
    const ownerB = await createWorkspaceMember({ role: "owner" });
    const { backlog, done } = await seedStateTemplates(ownerA.workspace.id);

    const [roleB] = await db
      .insert(schema.roleTable)
      .values({
        scope: "workspace",
        workspaceId: ownerB.workspace.id,
        key: "reviewer",
        name: "Reviewer",
        rank: 0,
      })
      .returning();
    const foreignRoleId = requireRow(
      [roleB],
      "cross-tenant role: workspace B's role",
    ).id;

    mockAuthenticatedSession(ownerA.user);
    const createResponse = await createWorkflow({
      workspaceId: ownerA.workspace.id,
      key: "default",
      name: "Default workflow",
    });
    const workflow = (await createResponse.json()) as { id: string };

    const versionResponse = await createWorkflowVersion(workflow.id, {
      transitions: [
        {
          fromStateTemplateId: backlog.id,
          toStateTemplateId: done.id,
          roleId: foreignRoleId,
          notePolicy: "none",
          noteVisibility: "internal",
        },
      ],
    });
    expect(versionResponse.status).toBe(400);

    const rows = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.workflowId, workflow.id));
    expect(rows).toHaveLength(0);
  });
});
