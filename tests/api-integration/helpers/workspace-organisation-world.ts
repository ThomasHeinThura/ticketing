import { randomUUID } from "node:crypto";
import type { FormSchema } from "@taskdesk/domain";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq } from "drizzle-orm";
import db, { schema } from "../../../apps/api/src/database";
import { createApp } from "../../../apps/api/src/index";
import { ensureStaffPersonForUser } from "../../../apps/api/src/utils/seed-internal-organisation";
import { syncWorkspaceAdminReach } from "../../../apps/api/src/workspace/workspace-admin-reach";
import { mockAuthenticatedSession } from "./auth";
import { createProjectFixture, createWorkspaceMember } from "./fixtures";
import { grantSeesAll } from "./project-reach-world";
import { addCanonicalMember, addMember } from "./reach-world";

type User = Parameters<typeof mockAuthenticatedSession>[0];
type Json = Record<string, unknown>;

export const JSON_HEADERS = { "content-type": "application/json" };

/** The three fields a workspace manager may send. Everything else is a 400. */
export const orgBody = (over: Json = {}) => ({
  name: "Acme Customer",
  key: "acme",
  defaultCustomerVisibility: "organisation",
  ...over,
});

/**
 * Two tenants. Workspace A has an owner, a manager (the actor under test), a lead, a member and a
 * viewer; workspace B has its own owner and manager. An instance admin acts for the admin-only
 * rules. The manager holds workspace-wide reach, as the built-in manager does in production.
 */
export async function organisationWorld(
  options: { mayCreate?: boolean; cap?: number } = {},
) {
  const owner = await createWorkspaceMember({ role: "owner" });
  const workspaceId = owner.workspace.id;
  const personOf = async (userId: string) => {
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, userId))
      .limit(1);
    if (!person) throw new Error("person missing");
    return person.id;
  };
  const manager = await addCanonicalMember(workspaceId, "manager");
  await grantSeesAll(workspaceId, await personOf(manager.user.id));
  const lead = await addCanonicalMember(workspaceId, "lead");
  const member = await addMember(workspaceId, "member");
  const viewer = await addMember(workspaceId, "viewer");

  const foreign = await createWorkspaceMember({ role: "owner" });
  const foreignManager = await addCanonicalMember(
    foreign.workspace.id,
    "manager",
  );
  await grantSeesAll(
    foreign.workspace.id,
    await personOf(foreignManager.user.id),
  );

  const adminMember = await createWorkspaceMember({ role: "admin" });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, adminMember.user.id));
  await ensureStaffPersonForUser(adminMember.user.id);
  const admin = { ...adminMember.user, role: "admin" };

  await setSettings({
    mayCreate: options.mayCreate ?? true,
    cap: options.cap ?? 25,
  });

  const { app } = createApp();
  function call(
    user: User,
    path: string,
    init: { method?: string; body?: unknown; headers?: Json } = {},
  ) {
    mockAuthenticatedSession(user);
    return app.request(path, {
      method: init.method ?? "GET",
      headers: { ...JSON_HEADERS, ...(init.headers as HeadersInit) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }
  const base = (ws = workspaceId) =>
    `/api/workspace/${ws}/customer-organisations`;

  async function create(user: User, body: Json = orgBody(), ws = workspaceId) {
    return call(user, base(ws), { method: "POST", body });
  }
  async function created(user: User, body: Json = orgBody(), ws = workspaceId) {
    const response = await create(user, body, ws);
    if (response.status !== 201)
      throw new Error(`create ${response.status} ${await response.text()}`);
    return (
      (await response.json()) as { data: { id: string; profileEtag: string } }
    ).data;
  }
  async function managed(user: User, ws = workspaceId) {
    const response = await call(user, `${base(ws)}/manage`);
    if (response.status !== 200)
      throw new Error(`manage ${response.status} ${await response.text()}`);
    return ((await response.json()) as { organisations: ManagedRow[] })
      .organisations;
  }

  return {
    app,
    owner,
    manager: manager.user,
    lead: lead.user,
    member: member.user,
    viewer: viewer.user,
    foreign,
    foreignManager: foreignManager.user,
    admin,
    adminWorkspaceId: adminMember.workspace.id,
    workspaceId,
    foreignWorkspaceId: foreign.workspace.id,
    call,
    base,
    create,
    created,
    managed,
  };
}
export type OrganisationWorld = Awaited<ReturnType<typeof organisationWorld>>;

export type ManagedRow = {
  id: string;
  name: string;
  key: string;
  status: "active" | "suspended";
  defaultCustomerVisibility: string;
  profileEtag: string;
  portalAccess: boolean;
  createdByWorkspace: boolean;
  editable: boolean;
  identityManaged: boolean;
  projectCount: number;
  customerCount: number;
};

export async function setSettings(values: { mayCreate: boolean; cap: number }) {
  await db
    .update(schema.instanceSettingTable)
    .set({
      workspaceManagersMayCreateOrganisations: values.mayCreate,
      workspaceOrganisationCap: values.cap,
    })
    .where(eq(schema.instanceSettingTable.id, "singleton"));
}

/** An instance-created organisation (no creator workspace), the shape every pre-existing row has. */
export async function insertInstanceOrganisation(name = "Instance Customer") {
  const id = `org-${randomUUID()}`;
  const [row] = await db
    .insert(schema.organisationTable)
    .values({ id, key: id, name, isInternal: false, portalAccess: true })
    .returning();
  if (!row) throw new Error("organisation fixture missing");
  return row;
}

/** Bind a live project in `workspaceId` to the organisation (the workspace now serves it). */
export async function serveOrganisation(
  workspaceId: string,
  organisationId: string,
) {
  const { project } = await createProjectFixture({ workspaceId });
  await db
    .update(schema.projectTable)
    .set({ organisationId })
    .where(eq(schema.projectTable.id, project.id));
  return project;
}

/**
 * A request type of `workspaceId` assigned to the organisation: published and customer-visible by
 * default, or a draft (`published: false`) a later transition can publish.
 */
export async function assignCatalogue(
  workspaceId: string,
  organisationId: string,
  options: {
    published?: boolean;
    customerVisible?: boolean;
    formSchema?: FormSchema;
  } = {},
) {
  const { project } = await createProjectFixture({ workspaceId });
  const [workItemType] = await db
    .insert(schema.workItemTypeTable)
    .values({
      workspaceId,
      key: `type-${randomUUID()}`,
      name: "Task",
      category: "delivery",
    })
    .returning();
  if (!workItemType) throw new Error("work item type fixture missing");
  const key = `catalogue-${randomUUID()}`;
  const [type] = await db
    .insert(schema.requestTypeTable)
    .values({
      workspaceId,
      key,
      name: key,
      group: "Support",
      workItemTypeId: workItemType.id,
      formSchema: options.formSchema ?? { fields: [] },
      published: options.published ?? true,
      customerVisible: options.customerVisible ?? true,
      defaultProjectId: project.id,
    })
    .returning();
  if (!type) throw new Error("request type fixture missing");
  await db
    .insert(schema.organisationRequestTypeTable)
    .values({ organisationId, requestTypeId: type.id });
  return type;
}

/** Give a workspace member a custom role holding exactly `capabilities` (not a built-in grant). */
export async function assignCustomRole(
  userId: string,
  workspaceId: string,
  capabilities: readonly string[],
) {
  const key = `custom-${randomUUID()}`;
  await db.insert(schema.roleTable).values({
    scope: "workspace",
    workspaceId,
    key,
    name: "Custom organisation role",
    rank: 45,
    capabilities: [...capabilities],
    isSystem: false,
  });
  await db.insert(schema.workspaceRoleTable).values({
    workspaceId,
    role: key,
    permission: JSON.stringify({}),
    isSystem: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db
    .update(schema.workspaceUserTable)
    .set({ role: key })
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, userId),
      ),
    );
  await db.transaction((tx) =>
    syncWorkspaceAdminReach(tx, workspaceId, userId),
  );
  return key;
}

export const MANAGER_CAPABILITIES = [...BUILT_IN_ROLES.manager.capabilities];
