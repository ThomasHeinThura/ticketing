// D-E (12 Nov): real owner actors by default; restricted reach is an explicit test option.
import { randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import { expect } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { createApp } from "../../../apps/api/src/index";
import { mockAuthenticatedSession } from "./auth";
import {
  assignProjectLimitedRole,
  createProjectFixture,
  createProjectLimitedWorkspaceMember,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./fixtures";

/** Shared fixtures for the approvals integration tests (S3). */
export type Member = Awaited<ReturnType<typeof createWorkspaceMember>>;

export const json = { "content-type": "application/json" };

export async function personOf(userId: string) {
  return requireRow(
    await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, userId))
      .limit(1),
    "approval tenant person",
  );
}

/** One self-contained tenant: workspace, gated workflow, change-type work item, CAB approver. */
export async function buildTenant(
  label: string,
  options: {
    executable?: boolean;
    projectLimitedApprover?: boolean;
    projectLimitedRequester?: boolean;
  } = {},
) {
  const requester = await (options.projectLimitedRequester
    ? createProjectLimitedWorkspaceMember
    : createWorkspaceMember)({
    role: "owner",
  });
  const requesterPerson = await personOf(requester.user.id);
  const { project } = await createProjectFixture({
    workspaceId: requester.workspace.id,
  });
  await grantProjectRole(requester.user.id, project.id, [
    "project:read",
    "work_item:read",
    "work_item:create",
    "work_item:transition",
    "approval:request",
    "approval:request_cab",
  ]);
  const now = new Date();
  const wsId = requester.workspace.id;
  const tpl = async (group: string, name: string) =>
    requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: wsId,
          key: `${name}-${randomUUID()}`,
          name,
          group,
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
      "tenant state template",
    );
  const backlog = await tpl("backlog", "Backlog");
  const done = await tpl("completed", "Done");
  const review = await tpl("started", "Review");
  const wip = await tpl("started", "In progress");
  await db.insert(schema.stateTable).values([
    {
      projectId: project.id,
      stateTemplateId: wip.id,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      projectId: project.id,
      stateTemplateId: review.id,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      projectId: project.id,
      stateTemplateId: backlog.id,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      projectId: project.id,
      stateTemplateId: done.id,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  const workflow = requireRow(
    await db
      .insert(schema.workflowTable)
      .values({
        workspaceId: wsId,
        key: `wf-${label}-${randomUUID()}`,
        name: `Workflow ${label}`,
      })
      .returning(),
    "tenant workflow",
  );
  const version = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({ workflowId: workflow.id, number: 1, publishedAt: now })
      .returning(),
    "tenant version",
  );
  const edge = (
    gated: boolean,
    versionId = version.id,
    shape: {
      from?: string;
      to?: string;
      requiresCab?: boolean;
      policy?: "any" | "all" | null;
    } = {},
  ) =>
    db
      .insert(schema.workflowTransitionTable)
      .values({
        versionId,
        fromStateTemplateId: shape.from ?? backlog.id,
        toStateTemplateId: shape.to ?? done.id,
        requiresApproval: gated,
        requiresCab: shape.requiresCab ?? false,
        approvalPolicy:
          gated || shape.requiresCab ? (shape.policy ?? "any") : null,
        notePolicy: "none",
        noteVisibility: "internal",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
  const gated = requireRow(await edge(true), "gated transition");
  const ungated = requireRow(await edge(false), "ungated transition");
  // A `requires_cab`-only edge (no `requires_approval`) to a different state.
  const cabOnly = requireRow(
    await edge(false, version.id, { to: review.id, requiresCab: true }),
    "cab-only transition",
  );
  // An ungated way back, so a gated edge can be repeated.
  const backToBacklog = requireRow(
    await edge(false, version.id, { from: done.id, to: backlog.id }),
    "return transition",
  );
  const reviewBack = requireRow(
    await edge(false, version.id, { from: review.id, to: backlog.id }),
    "review return transition",
  );
  // Ungated side steps that must not spend an approval of an unrelated gated edge.
  const sideStep = requireRow(
    await edge(false, version.id, { to: wip.id }),
    "side-step transition",
  );
  const sideBack = requireRow(
    await edge(false, version.id, { from: wip.id, to: backlog.id }),
    "side-step return transition",
  );
  if (options.executable) {
    // Two edges between the same states would make an executed transition ambiguous.
    await db
      .delete(schema.workflowTransitionTable)
      .where(eq(schema.workflowTransitionTable.id, ungated.id));
  }
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: version.id })
    .where(eq(schema.workflowTable.id, workflow.id));
  // A published-but-inactive second version of the same workflow with its own gated edge.
  const staleVersion = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({ workflowId: workflow.id, number: 2, publishedAt: now })
      .returning(),
    "tenant stale version",
  );
  const staleGated = requireRow(
    await edge(true, staleVersion.id),
    "stale gated transition",
  );
  // A second workflow of the SAME workspace, with its own active gated edge.
  const siblingWorkflow = requireRow(
    await db
      .insert(schema.workflowTable)
      .values({
        workspaceId: wsId,
        key: `wf-sibling-${label}-${randomUUID()}`,
        name: `Sibling workflow ${label}`,
      })
      .returning(),
    "sibling workflow",
  );
  const siblingVersion = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({ workflowId: siblingWorkflow.id, number: 1, publishedAt: now })
      .returning(),
    "sibling version",
  );
  const siblingGated = requireRow(
    await edge(true, siblingVersion.id),
    "sibling gated transition",
  );
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: siblingVersion.id })
    .where(eq(schema.workflowTable.id, siblingWorkflow.id));
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: wsId,
        key: `type-${label}-${randomUUID()}`,
        name: "Approval ticket",
        category: "service",
        workflowId: workflow.id,
        isChange: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "tenant type",
  );

  const approver = await createWorkspaceMember({ role: "owner" });
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: wsId,
    userId: approver.user.id,
    role: "owner",
    joinedAt: now,
  });
  if (options.projectLimitedApprover)
    await assignProjectLimitedRole(approver.user.id, wsId, "owner");
  await grantProjectRole(approver.user.id, project.id, [
    "project:read",
    "work_item:read",
    "approval:decide",
    "approval:decide_cab",
  ]);
  const approverPerson = await personOf(approver.user.id);
  const cabTeam = requireRow(
    await db
      .insert(schema.teamTable)
      .values({
        id: `cab-${randomUUID()}`,
        name: "CAB",
        workspaceId: wsId,
        isCab: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "tenant cab",
  );
  await db.insert(schema.teamMemberTable).values({
    id: `cabm-${randomUUID()}`,
    teamId: cabTeam.id,
    userId: approver.user.id,
    createdAt: now,
  });

  const { app } = createApp();
  mockAuthenticatedSession(requester.user);
  const created = await app.request(`/api/projects/${project.id}/work-items`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ typeId: type.id, title: `Item ${label}` }),
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const { key } = (await created.json()) as { key: string };
  await db
    .update(schema.workItemTable)
    .set({ customerVisibility: "organisation" })
    .where(eq(schema.workItemTable.key, key));
  const workItem = requireRow(
    await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key))
      .limit(1),
    "tenant work item",
  );
  await db.insert(schema.workspaceFeatureFlagTable).values({
    workspaceId: wsId,
    featureKey: "feature.approvals",
    enabled: true,
  });
  return {
    app,
    requester,
    requesterPerson,
    approver,
    approverPerson,
    workspaceId: wsId,
    project,
    workflow,
    version,
    gated,
    ungated,
    cabOnly,
    backToBacklog,
    reviewBack,
    sideStep,
    sideBack,
    wip,
    siblingGated,
    staleGated,
    backlog,
    done,
    review,
    type,
    workItem,
    key,
    cabTeam,
    url: `/api/work-items/${key}/approvals`,
  };
}
export type Tenant = Awaited<ReturnType<typeof buildTenant>>;

export async function revokeProjectMembership(
  personId: string,
  projectId: string,
) {
  const [membership] = await db
    .select()
    .from(schema.membershipTable)
    .where(
      and(
        eq(schema.membershipTable.personId, personId),
        eq(schema.membershipTable.scope, "project"),
        eq(schema.membershipTable.scopeId, projectId),
      ),
    )
    .limit(1);
  if (!membership) {
    throw new Error("revokeProjectMembership: project membership missing");
  }
  await db
    .delete(schema.membershipTable)
    .where(eq(schema.membershipTable.id, membership.id));
  return membership;
}

export async function restoreProjectMembership(
  membership: typeof schema.membershipTable.$inferSelect,
) {
  await db.insert(schema.membershipTable).values(membership);
}

export function request(
  t: Tenant,
  as: { user: Member["user"] },
  overrides: Record<string, unknown> = {},
) {
  mockAuthenticatedSession(as.user);
  return t.app.request(t.url, {
    method: "POST",
    headers: json,
    body: JSON.stringify({
      transitionId: t.gated.id,
      kind: "cab",
      approverId: t.approverPerson.id,
      ...overrides,
    }),
  });
}

export async function createApproval(t: Tenant) {
  const response = await request(t, t.requester);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { id: string };
}

export async function approvalRows(workItemId: string) {
  return db
    .select()
    .from(schema.approvalTable)
    .where(eq(schema.approvalTable.workItemId, workItemId));
}

export async function decide(
  t: Tenant,
  as: { user: Member["user"] },
  id: string,
  body: Record<string, unknown> = { action: "approve" },
) {
  mockAuthenticatedSession(as.user);
  return t.app.request(`/api/approvals/${id}/decide`, {
    method: "POST",
    headers: json,
    body: JSON.stringify(body),
  });
}

export const PORTAL_HOST = "portal.localhost:5174";

/** Re-home the tenant workspace to a customer organisation and ensure its canonical role. */
export async function ensureCustomerOrg(t: Tenant) {
  const orgId = `cust-org-${t.workspaceId}`;
  await db
    .insert(schema.organisationTable)
    .values({
      id: orgId,
      key: orgId,
      name: "Customer org",
      isInternal: false,
      portalAccess: true,
    })
    .onConflictDoNothing();
  await db
    .update(schema.workspaceTable)
    .set({ organisationId: orgId })
    .where(eq(schema.workspaceTable.id, t.workspaceId));
  await db
    .update(schema.projectTable)
    .set({ organisationId: orgId })
    .where(eq(schema.projectTable.id, t.project.id));
  const role = await ensureCanonicalCustomerRole();
  return { orgId, roleId: role.id };
}

export async function ensureCanonicalCustomerRole() {
  await db
    .insert(schema.roleTable)
    .values({
      scope: "organisation",
      workspaceId: null,
      key: BUILT_IN_ROLES.customer.key,
      name: "Customer",
      rank: BUILT_IN_ROLES.customer.rank,
      capabilities: [...BUILT_IN_ROLES.customer.capabilities],
      isSystem: true,
      isEditable: false,
    })
    .onConflictDoNothing();
  const role = requireRow(
    await db
      .select({
        id: schema.roleTable.id,
        rank: schema.roleTable.rank,
        capabilities: schema.roleTable.capabilities,
        isSystem: schema.roleTable.isSystem,
        workspaceId: schema.roleTable.workspaceId,
      })
      .from(schema.roleTable)
      .where(
        and(
          eq(schema.roleTable.scope, "organisation"),
          eq(schema.roleTable.key, BUILT_IN_ROLES.customer.key),
          eq(schema.roleTable.isSystem, true),
          isNull(schema.roleTable.workspaceId),
        ),
      )
      .limit(1),
    "customer role",
  );
  if (
    role.rank !== BUILT_IN_ROLES.customer.rank ||
    role.workspaceId !== null ||
    role.isSystem !== true ||
    JSON.stringify(role.capabilities) !==
      JSON.stringify(BUILT_IN_ROLES.customer.capabilities)
  ) {
    throw new Error("customer role is not the canonical built-in");
  }
  return role;
}

/** Admit an existing customer-side person using the canonical organisation customer role. */
export async function grantCustomerOrganisationMembership(
  organisationId: string,
  personId: string,
) {
  const role = await ensureCanonicalCustomerRole();
  const membership = requireRow(
    await db
      .insert(schema.membershipTable)
      .values({
        personId,
        scope: "organisation",
        scopeId: organisationId,
        roleId: role.id,
        seesAll: false,
      })
      .returning(),
    "customer organisation membership",
  );
  return membership;
}

/** An admitted customer (user, customer-side person, organisation-scope membership). */
export async function addCustomer(t: Tenant) {
  const { orgId } = await ensureCustomerOrg(t);
  const id = `cust-${randomUUID()}`;
  const [user] = await db
    .insert(schema.userTable)
    .values({ id, name: id, email: `${id}@example.test` })
    .returning();
  const [person] = await db
    .insert(schema.personTable)
    .values({
      userId: id,
      organisationId: orgId,
      side: "customer",
      active: true,
      isPlaceholder: false,
    })
    .returning();
  if (!user || !person) throw new Error("customer fixture missing");
  await grantCustomerOrganisationMembership(orgId, person.id);
  // Most existing tenant fixtures exercise the tenant project. Reach remains ineffective
  // until that project is bound to this person's organisation.
  await db
    .insert(schema.customerProjectAccessTable)
    .values({ personId: person.id, projectId: t.project.id })
    .onConflictDoNothing();
  return { user, person, orgId };
}

export function portalRequest(
  t: Tenant,
  as: { user: Member["user"] },
  path: string,
  init: { method?: string; body?: unknown } = {},
) {
  mockAuthenticatedSession(as.user, { portal: "customer" });
  return t.app.request(`http://${PORTAL_HOST}${path}`, {
    method: init.method ?? "GET",
    headers: { host: PORTAL_HOST, ...json },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

/** Run a workflow transition on the tenant's work item as the requester. */
export async function runTransition(t: Tenant, toStateTemplateId: string) {
  mockAuthenticatedSession(t.requester.user);
  return t.app.request(`/api/work-items/${t.key}/transition`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ toStateTemplateId }),
  });
}

export async function setApproval(
  t: Tenant,
  id: string,
  action: "approve" | "reject" = "approve",
) {
  const response = await decide(t, t.approver, id, { action, note: "ok" });
  expect(response.status, await response.clone().text()).toBe(200);
}

export async function withdrawAs(
  t: Tenant,
  who: { user: Member["user"] },
  id: string,
) {
  mockAuthenticatedSession(who.user);
  return t.app.request(`/api/approvals/${id}/withdraw`, { method: "POST" });
}
