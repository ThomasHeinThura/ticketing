/**
 * CP-16 (decision 29 Nov 2026): staff share a work item with the customer organisation.
 *
 * - `customerVisibility` is a field edit: `work_item:update` is needed on create AND update, no
 *   new capability.
 * - Every change, share and unshare, is audited (`work_item.updated`,
 *   `changedFields: ["customer_visibility"]`) and written as an internal activity row.
 * - Sharing is refused (422) in a project whose customer portal is off and for an item from a
 *   force-private request type. Unsharing is never refused.
 * - The portal host cannot reach the agent route.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import {
  addCustomer,
  buildTenant,
  PORTAL_HOST,
  type Tenant,
} from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  grantProjectRole,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";

const json = { "content-type": "application/json" };
const FORM_SCHEMA = {
  fields: [
    {
      key: "summary",
      type: "text",
      label: "Summary",
      required: true,
      mapsTo: { field: "title" },
    },
  ],
};

async function setPortalFlag(workspaceId: string, on: boolean) {
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({
      featureKey: "feature.customer_portal",
      enabled: true,
      locked: false,
    })
    .onConflictDoNothing();
  await db
    .insert(schema.workspaceFeatureFlagTable)
    .values({ workspaceId, featureKey: "feature.customer_portal", enabled: on })
    .onConflictDoUpdate({
      target: [
        schema.workspaceFeatureFlagTable.workspaceId,
        schema.workspaceFeatureFlagTable.featureKey,
      ],
      set: { enabled: on },
    });
  invalidateFeatureFlagCache();
}

/** A staff member of the tenant's workspace with the given project capabilities only. */
async function addStaff(
  tenant: Tenant,
  workspaceRole: "viewer" | "member",
  capabilities: string[],
) {
  const id = `staff-${randomUUID()}`;
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id,
        email: `${id}@example.test`,
        emailVerified: true,
        name: id,
      })
      .returning(),
    "staff user",
  );
  await prepareAuthenticatedApiFixture(user.id);
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: tenant.workspaceId,
    userId: user.id,
    role: workspaceRole,
    joinedAt: new Date(),
  });
  await grantProjectRole(user.id, tenant.project.id, capabilities);
  return { user };
}

async function createItem(
  tenant: Tenant,
  as: { user: Tenant["requester"]["user"] },
  body: Record<string, unknown> = {},
) {
  mockAuthenticatedSession(as.user);
  return tenant.app.request(`/api/projects/${tenant.project.id}/work-items`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ typeId: tenant.type.id, title: "Raised", ...body }),
  });
}

async function itemRow(id: string) {
  return requireRow(
    await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id))
      .limit(1),
    "work item",
  );
}

function patch(
  tenant: Tenant,
  as: { user: Tenant["requester"]["user"] },
  key: string,
  version: number,
  body: Record<string, unknown>,
) {
  mockAuthenticatedSession(as.user);
  return tenant.app.request(`/api/work-items/${encodeURIComponent(key)}`, {
    method: "PATCH",
    headers: { ...json, "if-match": `"${version}"` },
    body: JSON.stringify(body),
  });
}

async function auditedFields(entityId: string) {
  const rows = await db
    .select({ after: schema.auditLogTable.after })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.entityId, entityId),
        eq(schema.auditLogTable.action, "work_item.updated"),
      ),
    );
  return rows.map((row) => row.after);
}

async function seed() {
  const contoso = await buildTenant("vis-contoso");
  await addCustomer(contoso);
  await grantWorkItemProjectAccess(
    contoso.requester.user.id,
    contoso.project.id,
  );
  const response = await createItem(contoso, contoso.requester);
  expect(response.status, await response.clone().text()).toBe(200);
  const item = await itemRow(((await response.json()) as { id: string }).id);
  return { contoso, item };
}

describe("work item customer visibility (CP-16)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("create with organisation visibility needs work_item:update", async () => {
    const s = await seed();
    const member = await addStaff(s.contoso, "member", [
      "project:read",
      "work_item:read",
      "work_item:create",
    ]);
    const refused = await createItem(s.contoso, member, {
      customerVisibility: "organisation",
    });
    expect(refused.status).toBe(403);

    // The same member may create a private item, and an updater may share at creation.
    const plain = await createItem(s.contoso, member, {
      customerVisibility: undefined,
    });
    expect(plain.status, await plain.clone().text()).toBe(200);
    expect(
      (await itemRow(((await plain.json()) as { id: string }).id))
        .customerVisibility,
    ).toBe("private");

    const shared = await createItem(s.contoso, s.contoso.requester, {
      customerVisibility: "organisation",
    });
    expect(shared.status, await shared.clone().text()).toBe(200);
    const { id } = (await shared.json()) as { id: string };
    expect((await itemRow(id)).customerVisibility).toBe("organisation");
    expect(await auditedFields(id)).toEqual([
      { changedFields: ["customer_visibility"] },
    ]);
  });

  it("update to organisation succeeds with work_item:update and writes an audit row", async () => {
    const s = await seed();
    const viewer = await addStaff(s.contoso, "viewer", [
      "project:read",
      "work_item:read",
    ]);
    const denied = await patch(s.contoso, viewer, s.item.key, s.item.version, {
      customerVisibility: "organisation",
    });
    expect(denied.status).toBe(403);
    expect((await itemRow(s.item.id)).customerVisibility).toBe("private");

    const share = await patch(
      s.contoso,
      s.contoso.requester,
      s.item.key,
      s.item.version,
      { customerVisibility: "organisation" },
    );
    expect(share.status, await share.clone().text()).toBe(200);
    const shared = await itemRow(s.item.id);
    expect(shared.customerVisibility).toBe("organisation");

    const unshare = await patch(
      s.contoso,
      s.contoso.requester,
      s.item.key,
      shared.version,
      { customerVisibility: "private" },
    );
    expect(unshare.status, await unshare.clone().text()).toBe(200);
    expect((await itemRow(s.item.id)).customerVisibility).toBe("private");

    // One audit row per change, and an internal activity row for each.
    expect(await auditedFields(s.item.id)).toEqual([
      { changedFields: ["customer_visibility"] },
      { changedFields: ["customer_visibility"] },
    ]);
    const activity = await db
      .select({
        oldValue: schema.activityTable.oldValue,
        newValue: schema.activityTable.newValue,
        visibility: schema.activityTable.visibility,
      })
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.workItemId, s.item.id),
          eq(schema.activityTable.field, "customer_visibility"),
        ),
      )
      .orderBy(schema.activityTable.seq);
    expect(activity).toEqual([
      { oldValue: "private", newValue: "organisation", visibility: "internal" },
      { oldValue: "organisation", newValue: "private", visibility: "internal" },
    ]);
  });

  it("organisation visibility is rejected (422) when the project customer_portal flag is off", async () => {
    const s = await seed();
    await setPortalFlag(s.contoso.workspaceId, false);
    const create = await createItem(s.contoso, s.contoso.requester, {
      customerVisibility: "organisation",
    });
    expect(create.status).toBe(422);
    const update = await patch(
      s.contoso,
      s.contoso.requester,
      s.item.key,
      s.item.version,
      { customerVisibility: "organisation" },
    );
    expect(update.status).toBe(422);
    expect(await itemRow(s.item.id)).toMatchObject({
      customerVisibility: "private",
      version: s.item.version,
    });
  });

  it("organisation visibility is rejected for an item from a force-private request type", async () => {
    const s = await seed();
    const requestType = requireRow(
      await db
        .insert(schema.requestTypeTable)
        .values({
          workspaceId: s.contoso.workspaceId,
          key: `vis-${randomUUID()}`,
          name: "Private only",
          group: "General",
          workItemTypeId: s.contoso.type.id,
          defaultProjectId: s.contoso.project.id,
          formSchema: FORM_SCHEMA,
          published: true,
          customerVisible: true,
          forcePrivate: true,
        })
        .returning(),
      "request type",
    );
    const version = requireRow(
      await db
        .insert(schema.requestTypeVersionTable)
        .values({
          workspaceId: s.contoso.workspaceId,
          requestTypeId: requestType.id,
          number: 1,
          formSchema: FORM_SCHEMA,
          workItemTypeId: s.contoso.type.id,
        })
        .returning(),
      "request type version",
    );
    const customer = await addCustomer(s.contoso);
    await db.insert(schema.submissionTable).values({
      organisationId: customer.orgId,
      requesterId: customer.person.id,
      requestTypeId: requestType.id,
      requestTypeVersionId: version.id,
      formData: { summary: "Sensitive" },
      state: "new",
      submittedAt: new Date(),
      customerVisibility: "private",
      workItemId: s.item.id,
    });
    const response = await patch(
      s.contoso,
      s.contoso.requester,
      s.item.key,
      s.item.version,
      { customerVisibility: "organisation" },
    );
    expect(response.status, await response.clone().text()).toBe(422);
    expect((await itemRow(s.item.id)).customerVisibility).toBe("private");
  });

  it("a portal-host call to the agent work-item route is refused", async () => {
    const s = await seed();
    const customer = await addCustomer(s.contoso);
    mockAuthenticatedSession(customer.user, { portal: "customer" });
    const response = await s.contoso.app.request(
      `http://${PORTAL_HOST}/api/work-items/${encodeURIComponent(s.item.key)}`,
      {
        method: "PATCH",
        headers: {
          host: PORTAL_HOST,
          ...json,
          "if-match": `"${s.item.version}"`,
        },
        body: JSON.stringify({ customerVisibility: "organisation" }),
      },
    );
    expect([403, 404]).toContain(response.status);
    expect((await itemRow(s.item.id)).customerVisibility).toBe("private");
  });

  it("bulk update shares many items in one audited batch", async () => {
    const s = await seed();
    const second = await createItem(s.contoso, s.contoso.requester);
    const secondItem = await itemRow(
      ((await second.json()) as { id: string }).id,
    );
    mockAuthenticatedSession(s.contoso.requester.user);
    const response = await s.contoso.app.request("/api/work-items/bulk", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        workspaceId: s.contoso.workspaceId,
        workItemKeys: [s.item.key, secondItem.key],
        operation: "set_customer_visibility",
        customerVisibility: "organisation",
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      succeeded: [s.item.key, secondItem.key],
      failed: [],
    });
    for (const id of [s.item.id, secondItem.id]) {
      expect((await itemRow(id)).customerVisibility).toBe("organisation");
      expect(await auditedFields(id)).toHaveLength(1);
    }
    const summary = await db
      .select({ after: schema.auditLogTable.after })
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "bulk.performed"));
    expect(summary).toEqual([
      {
        after: {
          operation: "set_customer_visibility",
          requested: 2,
          succeeded: 2,
          failed: 0,
        },
      },
    ]);

    // A bulk share where the portal is off reports each item as failed.
    await setPortalFlag(s.contoso.workspaceId, false);
    await patch(
      s.contoso,
      s.contoso.requester,
      s.item.key,
      (await itemRow(s.item.id)).version,
      {
        customerVisibility: "private",
      },
    );
    mockAuthenticatedSession(s.contoso.requester.user);
    const refused = await s.contoso.app.request("/api/work-items/bulk", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        workspaceId: s.contoso.workspaceId,
        workItemKeys: [s.item.key],
        operation: "set_customer_visibility",
        customerVisibility: "organisation",
      }),
    });
    expect(await refused.json()).toMatchObject({
      succeeded: [],
      failed: [{ id: s.item.key }],
    });
  });
});
