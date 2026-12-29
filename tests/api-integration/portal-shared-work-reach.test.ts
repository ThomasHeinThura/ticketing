/**
 * Items staff shared with the customer organisation (`CP-16`, decision 29 Nov 2026): the one
 * reach rule behind the case list, the detail page, files, CSV export and the inbox. A shared
 * item needs no customer requester; the requester guard keeps another organisation's item out.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import { findReadableDirectCaseRefs } from "../../apps/api/src/intake/portal-cases";
import { canAnyCustomerReadWorkItem } from "../../apps/api/src/intake/portal-reach.repository";
import { loadPortalViewer } from "../../apps/api/src/intake/repository";
import { getWorkItemByKey } from "../../apps/api/src/work-item/controllers/get-work-item";
import {
  addCustomer,
  buildTenant,
  portalRequest,
  type Tenant,
} from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { requireRow } from "./helpers/fixtures";
import {
  backendPid,
  openPostgresClient,
  settlePromise,
  waitForLockBlockedBy,
} from "./helpers/postgres-lock-wait";

type Customer = Awaited<ReturnType<typeof addCustomer>>;
type CasePage = {
  cases: Array<{
    ref: string;
    source: "submission" | "direct";
    customerVisibility: string;
    raisedBySupport: boolean;
    createdBy: { name: string | null; isYou: boolean };
  }>;
};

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

function doc(text: string) {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

async function setFlag(workspaceId: string, featureKey: string, on: boolean) {
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({ featureKey, enabled: true, locked: false })
    .onConflictDoNothing();
  await db
    .insert(schema.workspaceFeatureFlagTable)
    .values({ workspaceId, featureKey, enabled: on })
    .onConflictDoUpdate({
      target: [
        schema.workspaceFeatureFlagTable.workspaceId,
        schema.workspaceFeatureFlagTable.featureKey,
      ],
      set: { enabled: on },
    });
  invalidateFeatureFlagCache();
}

/** A work item raised by staff, then patched to the audience the test needs. */
async function workItem(
  tenant: Tenant,
  title: string,
  patch: Partial<typeof schema.workItemTable.$inferInsert>,
) {
  mockAuthenticatedSession(tenant.requester.user);
  const response = await tenant.app.request(
    `/api/projects/${tenant.project.id}/work-items`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ typeId: tenant.type.id, title }),
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { id } = (await response.json()) as { id: string };
  await db
    .update(schema.workItemTable)
    .set(patch)
    .where(eq(schema.workItemTable.id, id));
  return requireRow(
    await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, id))
      .limit(1),
    "work item",
  );
}

async function list(tenant: Tenant, who: Customer) {
  const response = await portalRequest(
    tenant,
    who,
    "/api/portal/requests?scope=all&limit=100",
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as CasePage;
}

async function refsFor(tenant: Tenant, who: Customer) {
  return (await list(tenant, who)).cases.map((row) => row.ref);
}

async function detailStatus(tenant: Tenant, who: Customer, key: string) {
  return (await portalRequest(tenant, who, `/api/portal/requests/${key}`))
    .status;
}

async function submissionPage(tenant: Tenant, who: Customer, path: string) {
  const response = await portalRequest(tenant, who, path);
  return {
    status: response.status,
    canReply: (
      (await response.json().catch(() => ({}))) as { canReply?: boolean }
    ).canReply,
  };
}

async function seed() {
  const contoso = await buildTenant("reach-contoso");
  const fabrikam = await buildTenant("reach-fabrikam");
  const alice = await addCustomer(contoso);
  const bob = await addCustomer(contoso);
  const frank = await addCustomer(fabrikam);
  // Same organisation as Alice and Bob, but never granted this project.
  const dan = await addCustomer(contoso);
  await db
    .delete(schema.customerProjectAccessTable)
    .where(eq(schema.customerProjectAccessTable.personId, dan.person.id));
  for (const tenant of [contoso, fabrikam])
    await setFlag(tenant.workspaceId, "feature.intake", true);

  const shared = await workItem(contoso, "Team shared item", {
    requesterId: null,
    customerVisibility: "organisation",
  });
  const hidden = await workItem(contoso, "Team private item", {
    requesterId: null,
    customerVisibility: "private",
  });
  // Shared, but requested by a customer of another organisation.
  const foreign = await workItem(contoso, "Other organisation request", {
    requesterId: frank.person.id,
    customerVisibility: "organisation",
  });
  return { contoso, fabrikam, alice, bob, dan, frank, shared, hidden, foreign };
}

/** An accepted-style submission of `who`, linked to `workItemId`, org-visible unless told otherwise. */
async function submissionFor(
  tenant: Tenant,
  who: Customer,
  workItemId: string,
  customerVisibility: "private" | "organisation" = "organisation",
) {
  const requestType = requireRow(
    await db
      .insert(schema.requestTypeTable)
      .values({
        workspaceId: tenant.workspaceId,
        key: `reach-${randomUUID()}`,
        name: "Support",
        group: "General",
        workItemTypeId: tenant.type.id,
        defaultProjectId: tenant.project.id,
        formSchema: FORM_SCHEMA,
        published: true,
        customerVisible: true,
      })
      .returning(),
    "request type",
  );
  const version = requireRow(
    await db
      .insert(schema.requestTypeVersionTable)
      .values({
        workspaceId: tenant.workspaceId,
        requestTypeId: requestType.id,
        number: 1,
        formSchema: FORM_SCHEMA,
        workItemTypeId: tenant.type.id,
      })
      .returning(),
    "request type version",
  );
  return requireRow(
    await db
      .insert(schema.submissionTable)
      .values({
        organisationId: who.orgId,
        requesterId: who.person.id,
        requestTypeId: requestType.id,
        requestTypeVersionId: version.id,
        formData: { summary: "Backed by a submission" },
        state: "new",
        submittedAt: new Date(),
        customerVisibility,
        workItemId,
      })
      .returning(),
    "submission",
  );
}

async function unshare(id: string) {
  await db
    .update(schema.workItemTable)
    .set({ customerVisibility: "private" })
    .where(eq(schema.workItemTable.id, id));
}

describe("portal reach of shared work items", () => {
  beforeEach(async () => resetTestDatabase());
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires the canonical organisation membership even when project access exists", async () => {
    const s = await seed();
    await db
      .delete(schema.customerProjectAccessTable)
      .where(eq(schema.customerProjectAccessTable.personId, s.bob.person.id));
    expect(
      (await getWorkItemByKey(s.shared.key, s.contoso.workspaceId))
        .customerCanRead,
    ).toBe(true);
    const membership = requireRow(
      await db
        .select()
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, s.alice.person.id),
            eq(schema.membershipTable.scope, "organisation"),
          ),
        ),
      "customer membership",
    );
    const role = requireRow(
      await db
        .select()
        .from(schema.roleTable)
        .where(eq(schema.roleTable.id, membership.roleId)),
      "customer role",
    );
    await db
      .update(schema.membershipTable)
      .set({ seesAll: true })
      .where(eq(schema.membershipTable.id, membership.id));
    expect(await canAnyCustomerReadWorkItem(db, s.shared.id)).toBe(false);
    await db
      .update(schema.membershipTable)
      .set({ seesAll: false })
      .where(eq(schema.membershipTable.id, membership.id));
    const extra = requireRow(
      await db
        .insert(schema.membershipTable)
        .values({
          personId: s.alice.person.id,
          scope: "organisation",
          scopeId: s.frank.orgId,
          roleId: membership.roleId,
        })
        .returning(),
      "extra membership",
    );
    expect(await canAnyCustomerReadWorkItem(db, s.shared.id)).toBe(false);
    await db
      .delete(schema.membershipTable)
      .where(eq(schema.membershipTable.id, extra.id));
    await db
      .update(schema.roleTable)
      .set({ rank: role.rank + 1 })
      .where(eq(schema.roleTable.id, role.id));
    expect(await canAnyCustomerReadWorkItem(db, s.shared.id)).toBe(false);
    await db
      .update(schema.roleTable)
      .set({ rank: role.rank, capabilities: [] })
      .where(eq(schema.roleTable.id, role.id));
    expect(await canAnyCustomerReadWorkItem(db, s.shared.id)).toBe(false);
    await db
      .update(schema.roleTable)
      .set({ capabilities: role.capabilities })
      .where(eq(schema.roleTable.id, role.id));
    expect(await canAnyCustomerReadWorkItem(db, s.shared.id)).toBe(true);
    await db
      .delete(schema.membershipTable)
      .where(
        and(
          eq(schema.membershipTable.personId, s.alice.person.id),
          eq(schema.membershipTable.scope, "organisation"),
        ),
      );
    expect(
      await db
        .select()
        .from(schema.customerProjectAccessTable)
        .where(
          eq(schema.customerProjectAccessTable.personId, s.alice.person.id),
        ),
    ).toHaveLength(1);
    expect(
      (await getWorkItemByKey(s.shared.key, s.contoso.workspaceId))
        .customerCanRead,
    ).toBe(false);
  });

  it("reports actual customer reach across flags, account eligibility and submission participants", async () => {
    const s = await seed();
    const readable = () => canAnyCustomerReadWorkItem(db, s.shared.id);
    expect(await readable()).toBe(true);
    await setFlag(s.contoso.workspaceId, "feature.customer_portal", false);
    expect(await readable()).toBe(false);
    await setFlag(s.contoso.workspaceId, "feature.customer_portal", true);
    await db
      .update(schema.organisationTable)
      .set({ portalAccess: false })
      .where(eq(schema.organisationTable.id, s.alice.orgId));
    expect(await readable()).toBe(false);
    await db
      .update(schema.organisationTable)
      .set({ portalAccess: true, active: false })
      .where(eq(schema.organisationTable.id, s.alice.orgId));
    expect(await readable()).toBe(false);
    await db
      .update(schema.organisationTable)
      .set({ active: true })
      .where(eq(schema.organisationTable.id, s.alice.orgId));
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, s.alice.person.id));
    await db
      .update(schema.userTable)
      .set({ banned: true })
      .where(eq(schema.userTable.id, s.bob.user.id));
    expect(await readable()).toBe(false);
    await db
      .update(schema.personTable)
      .set({ active: true })
      .where(eq(schema.personTable.id, s.alice.person.id));
    await db
      .delete(schema.customerProjectAccessTable)
      .where(eq(schema.customerProjectAccessTable.personId, s.alice.person.id));
    expect(await readable()).toBe(false);
    await db
      .update(schema.userTable)
      .set({ banned: false })
      .where(eq(schema.userTable.id, s.bob.user.id));
    expect(await readable()).toBe(true);
    await db
      .update(schema.workItemTable)
      .set({
        requesterId: s.contoso.requesterPerson.id,
        customerVisibility: "private",
      })
      .where(eq(schema.workItemTable.id, s.shared.id));
    expect(await readable()).toBe(false);
    await db
      .update(schema.workItemTable)
      .set({ requesterId: s.alice.person.id })
      .where(eq(schema.workItemTable.id, s.shared.id));
    expect(await readable()).toBe(false);
    const submission = await submissionFor(
      s.contoso,
      s.alice,
      s.shared.id,
      "private",
    );
    await db.insert(schema.requestParticipantTable).values({
      submissionId: submission.id,
      personId: s.bob.person.id,
      addedBy: s.alice.person.id,
    });
    expect(await readable()).toBe(true);
    await setFlag(s.contoso.workspaceId, "feature.intake", false);
    expect(await readable()).toBe(false);
  });

  it("shared item with no customer requester appears as a direct row for a colleague", async () => {
    const s = await seed();
    for (const who of [s.alice, s.bob]) {
      const page = await list(s.contoso, who);
      const row = page.cases.find((item) => item.ref === s.shared.key);
      expect(row).toMatchObject({
        source: "direct",
        customerVisibility: "organisation",
        createdBy: { name: null, isYou: false },
        // No customer requester: the portal reads "Support team", not "Colleague".
        raisedBySupport: true,
      });
    }
    expect(await detailStatus(s.contoso, s.alice, s.shared.key)).toBe(200);
    const detail = await portalRequest(
      s.contoso,
      s.alice,
      `/api/portal/requests/${s.shared.key}`,
    );
    expect(await detail.json()).toMatchObject({ raisedBySupport: true });
  });

  it("an item with no requester reads as the team's even when no staff creation is recorded (API key, MCP)", async () => {
    const s = await seed();
    const { id: _id, key: _key, number: _number, ...rest } = s.shared;
    const [orphan] = await db
      .insert(schema.workItemTable)
      .values({
        ...rest,
        key: `${s.shared.key}-ORPHAN`,
        number: s.shared.number + 1000,
        title: "No creation activity",
      })
      .returning();
    const page = await list(s.contoso, s.alice);
    expect(page.cases.find((c) => c.ref === orphan?.key)).toMatchObject({
      raisedBySupport: true,
      createdBy: { name: null },
    });
  });

  it("private item with no requester stays hidden", async () => {
    const s = await seed();
    expect(await refsFor(s.contoso, s.alice)).not.toContain(s.hidden.key);
    expect(await detailStatus(s.contoso, s.alice, s.hidden.key)).toBe(404);
  });

  it("item whose requester is in another organisation is hidden from everyone but that organisation", async () => {
    const s = await seed();
    for (const [tenant, who] of [
      [s.contoso, s.alice],
      [s.contoso, s.bob],
      [s.fabrikam, s.frank],
    ] as const) {
      expect(await refsFor(tenant, who), who.person.id).not.toContain(
        s.foreign.key,
      );
      expect(await detailStatus(tenant, who, s.foreign.key)).toBe(404);
    }
  });

  it("colleague without customer_project_access gets constant 404 on a shared item", async () => {
    const s = await seed();
    expect(await refsFor(s.contoso, s.dan)).toEqual([]);
    const missing = await portalRequest(
      s.contoso,
      s.dan,
      "/api/portal/requests/NOPE-999",
    );
    const sharedMiss = await portalRequest(
      s.contoso,
      s.dan,
      `/api/portal/requests/${s.shared.key}`,
    );
    expect(sharedMiss.status).toBe(404);
    expect(await sharedMiss.text()).toEqual(await missing.text());
  });

  it("revoking access removes a shared item on the next request (item moved to an unreachable project)", async () => {
    const s = await seed();
    expect(await refsFor(s.contoso, s.bob)).toContain(s.shared.key);
    await db
      .delete(schema.customerProjectAccessTable)
      .where(
        and(
          eq(schema.customerProjectAccessTable.personId, s.bob.person.id),
          eq(schema.customerProjectAccessTable.projectId, s.contoso.project.id),
        ),
      );
    expect(await refsFor(s.contoso, s.bob)).not.toContain(s.shared.key);
    expect(await detailStatus(s.contoso, s.bob, s.shared.key)).toBe(404);
    // Alice keeps her own access.
    expect(await refsFor(s.contoso, s.alice)).toContain(s.shared.key);
  });

  it("unshare removes the item for a colleague but requester and participant keep access, and a submission-backed case stays readable via its submission", async () => {
    const s = await seed();
    const carol = await addCustomer(s.contoso);
    const mine = await workItem(s.contoso, "Raised for Alice", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const withParticipant = await workItem(s.contoso, "Raised for Bob", {
      requesterId: s.bob.person.id,
      customerVisibility: "organisation",
    });
    await db.insert(schema.requestParticipantTable).values({
      workItemId: withParticipant.id,
      personId: carol.person.id,
      addedBy: s.bob.person.id,
    });
    // A submission of Alice's whose work item is shared.
    const backed = await workItem(s.contoso, "Backed by a submission", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const submission = await submissionFor(s.contoso, s.alice, backed.id);
    const submissionRef = `SUB-${submission.number}`;

    expect(await refsFor(s.contoso, s.bob)).toEqual(
      expect.arrayContaining([mine.key, s.shared.key]),
    );

    for (const item of [s.shared, mine, withParticipant, backed])
      await unshare(item.id);
    await db
      .update(schema.submissionTable)
      .set({ customerVisibility: "private" })
      .where(eq(schema.submissionTable.id, submission.id));

    // Colleagues who only had organisation access lose it.
    const bobRefs = await refsFor(s.contoso, s.bob);
    for (const gone of [s.shared.key, mine.key, submissionRef])
      expect(bobRefs, gone).not.toContain(gone);
    expect(await detailStatus(s.contoso, s.bob, mine.key)).toBe(404);
    // The requester and the participant keep what CP-16 already gave them.
    expect(await refsFor(s.contoso, s.alice)).toEqual(
      expect.arrayContaining([mine.key, submissionRef]),
    );
    expect(await detailStatus(s.contoso, s.alice, mine.key)).toBe(200);
    expect(await refsFor(s.contoso, carol)).toContain(withParticipant.key);
    expect(await detailStatus(s.contoso, carol, withParticipant.key)).toBe(200);
    // The submission-backed case is still read through its submission.
    const detail = await portalRequest(
      s.contoso,
      s.alice,
      `/api/portal/submissions/${submissionRef}`,
    );
    expect(detail.status, await detail.clone().text()).toBe(200);
  });

  it("unsharing only the item revokes a colleague's submission detail and its comments, while the requester keeps both", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Shared then withdrawn", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    await db.insert(schema.commentTable).values({
      workspaceId: s.contoso.workspaceId,
      workItemId: item.id,
      authorId: s.contoso.requesterPerson.id,
      actorType: "person",
      body: doc("COLLEAGUE-VISIBLE-UPDATE"),
      visibility: "public",
    });
    // The submission itself stays organisation-visible; only the item is unshared.
    const submission = await submissionFor(s.contoso, s.alice, item.id);
    await db
      .update(schema.submissionTable)
      .set({ state: "accepted" })
      .where(eq(schema.submissionTable.id, submission.id));
    const ref = `SUB-${submission.number}`;
    const read = async (who: Customer) => {
      const response = await portalRequest(
        s.contoso,
        who,
        `/api/portal/submissions/${ref}`,
      );
      return { status: response.status, body: await response.text() };
    };

    const before = await read(s.bob);
    expect(before.status).toBe(200);
    expect(before.body).toContain("COLLEAGUE-VISIBLE-UPDATE");

    await unshare(item.id);

    const after = await read(s.bob);
    expect(after.status).toBe(404);
    expect(after.body).not.toContain("COLLEAGUE-VISIBLE-UPDATE");
    expect(await refsFor(s.contoso, s.bob)).not.toContain(ref);
    // The requester keeps the submission and the conversation (CP-16).
    const own = await read(s.alice);
    expect(own.status).toBe(200);
    expect(own.body).toContain("COLLEAGUE-VISIBLE-UPDATE");
    // A participant added to the item still reads through the submission.
    await db.insert(schema.requestParticipantTable).values({
      workItemId: item.id,
      personId: s.bob.person.id,
      addedBy: s.alice.person.id,
    });
    expect((await read(s.bob)).status).toBe(200);
  });

  it("shows a shared item as its own row when staff cleared the requester of its submission", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Requester cleared", {
      requesterId: null,
      customerVisibility: "organisation",
    });
    // The submission no longer projects the item, so it cannot stand in for it.
    const submission = await submissionFor(s.contoso, s.alice, item.id);
    const ref = `SUB-${submission.number}`;
    for (const who of [s.alice, s.bob]) {
      const refs = await refsFor(s.contoso, who);
      expect(refs, who.person.id).toEqual(
        expect.arrayContaining([ref, item.key]),
      );
      expect(await detailStatus(s.contoso, who, item.key)).toBe(200);
    }
  });

  it("lists a shared item once when a submission the viewer can read projects it, and keeps the direct row when the viewer cannot read that submission", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Same requester", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const submission = await submissionFor(
      s.contoso,
      s.alice,
      item.id,
      "private",
    );
    await db
      .update(schema.submissionTable)
      .set({ state: "accepted" })
      .where(eq(schema.submissionTable.id, submission.id));
    const ref = `SUB-${submission.number}`;
    // The requester reads her submission, which carries the item.
    const aliceRefs = await refsFor(s.contoso, s.alice);
    expect(aliceRefs).toContain(ref);
    expect(aliceRefs).not.toContain(item.key);
    // Bob cannot read the private submission, so the shared item is his only way in.
    const bobRefs = await refsFor(s.contoso, s.bob);
    expect(bobRefs).toContain(item.key);
    expect(bobRefs).not.toContain(ref);
    expect(await detailStatus(s.contoso, s.bob, item.key)).toBe(200);

    // Once Bob can read the submission too, it stands in for the item.
    await db
      .update(schema.submissionTable)
      .set({ customerVisibility: "organisation" })
      .where(eq(schema.submissionTable.id, submission.id));
    const bobAfter = await refsFor(s.contoso, s.bob);
    expect(bobAfter).toContain(ref);
    expect(bobAfter).not.toContain(item.key);

    await db.insert(schema.commentTable).values({
      workspaceId: s.contoso.workspaceId,
      workItemId: item.id,
      authorId: s.contoso.requesterPerson.id,
      actorType: "person",
      body: doc("DUPLICATE-DIRECT-THREAD"),
      visibility: "public",
    });
    await db
      .update(schema.submissionTable)
      .set({ state: "duplicate" })
      .where(eq(schema.submissionTable.id, submission.id));
    expect(await refsFor(s.contoso, s.alice)).toContain(item.key);
    const direct = await portalRequest(
      s.contoso,
      s.alice,
      `/api/portal/requests/${item.key}`,
    );
    expect(direct.status).toBe(200);
    expect(await direct.text()).toContain("DUPLICATE-DIRECT-THREAD");
  });

  it("deactivated requester does not break or leak the list", async () => {
    const s = await seed();
    const erin = await addCustomer(s.contoso);
    const item = await workItem(s.contoso, "Raised for Erin", {
      requesterId: erin.person.id,
      customerVisibility: "organisation",
    });
    const stranger = await workItem(s.contoso, "Raised for a Fabrikam leaver", {
      requesterId: s.frank.person.id,
      customerVisibility: "organisation",
    });
    for (const id of [erin.person.id, s.frank.person.id])
      await db
        .update(schema.personTable)
        .set({ active: false })
        .where(eq(schema.personTable.id, id));
    const refs = await refsFor(s.contoso, s.alice);
    expect(refs).toContain(item.key);
    expect(refs).not.toContain(stranger.key);
    expect(await detailStatus(s.contoso, s.alice, item.key)).toBe(200);
    expect(await detailStatus(s.contoso, s.alice, stranger.key)).toBe(404);
  });

  it("archived or deleted item and project never appear", async () => {
    const s = await seed();
    const reads = async () => ({
      listed: (await refsFor(s.contoso, s.alice)).includes(s.shared.key),
      status: await detailStatus(s.contoso, s.alice, s.shared.key),
    });
    expect(await reads()).toEqual({ listed: true, status: 200 });

    for (const column of ["archivedAt", "deletedAt"] as const) {
      await db
        .update(schema.workItemTable)
        .set({ [column]: new Date() })
        .where(eq(schema.workItemTable.id, s.shared.id));
      expect(await reads(), `item ${column}`).toEqual({
        listed: false,
        status: 404,
      });
      await db
        .update(schema.workItemTable)
        .set({ [column]: null })
        .where(eq(schema.workItemTable.id, s.shared.id));
    }
    for (const column of ["archivedAt", "deletedAt"] as const) {
      await db
        .update(schema.projectTable)
        .set({ [column]: new Date() })
        .where(eq(schema.projectTable.id, s.contoso.project.id));
      expect(await reads(), `project ${column}`).toEqual({
        listed: false,
        status: 404,
      });
      await db
        .update(schema.projectTable)
        .set({ [column]: null })
        .where(eq(schema.projectTable.id, s.contoso.project.id));
    }
    expect(await reads()).toEqual({ listed: true, status: 200 });
  });

  it.each(["item", "project"] as const)(
    "agrees with the submission page on accepted linked work when the %s is archived",
    async (archived) => {
      const s = await seed();
      const item = await workItem(s.contoso, "Archived linked work", {
        requesterId: s.alice.person.id,
        customerVisibility: "private",
      });
      await db.insert(schema.commentTable).values({
        workspaceId: s.contoso.workspaceId,
        workItemId: item.id,
        authorId: s.contoso.requesterPerson.id,
        actorType: "person",
        body: doc("REPLY-ON-ARCHIVED-WORK"),
        visibility: "public",
      });
      const submission = await submissionFor(s.contoso, s.alice, item.id);
      await db
        .update(schema.submissionTable)
        .set({ state: "accepted" })
        .where(eq(schema.submissionTable.id, submission.id));
      if (archived === "item")
        await db
          .update(schema.workItemTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.workItemTable.id, item.id));
      else
        await db
          .update(schema.projectTable)
          .set({ archivedAt: new Date() })
          .where(eq(schema.projectTable.id, s.contoso.project.id));
      const path = `/api/portal/submissions/SUB-${submission.number}`;

      const page = await portalRequest(s.contoso, s.alice, path);
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain("REPLY-ON-ARCHIVED-WORK");
      expect(JSON.parse(body).canReply).toBe(false);
      const reply = await portalRequest(
        s.contoso,
        s.alice,
        `${path}/messages`,
        { method: "POST", body: { body: "Customer answer" } },
      );
      expect(reply.status, await reply.clone().text()).toBe(409);
      expect(await canAnyCustomerReadWorkItem(db, item.id)).toBe(true);
      const staffDetail = await getWorkItemByKey(
        item.key,
        s.contoso.workspaceId,
      );
      expect(staffDetail.customerCanRead).toBe(true);
      expect(staffDetail.projectArchivedAt !== null).toBe(
        archived === "project",
      );
      // Without the submission, archived work is out of customer reach.
      await db
        .delete(schema.submissionTable)
        .where(eq(schema.submissionTable.id, submission.id));
      expect(await canAnyCustomerReadWorkItem(db, item.id)).toBe(false);
    },
  );

  it("offers a reply to the requester of a clarifying or live accepted request only", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Live linked work", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const submission = await submissionFor(s.contoso, s.alice, item.id);
    const path = `/api/portal/submissions/SUB-${submission.number}`;
    for (const [state, canReply] of [
      ["new", false],
      ["clarifying", true],
      ["accepted", true],
    ] as const) {
      await db
        .update(schema.submissionTable)
        .set({ state })
        .where(eq(schema.submissionTable.id, submission.id));
      expect(await submissionPage(s.contoso, s.alice, path), state).toEqual({
        status: 200,
        canReply,
      });
    }
    expect(await submissionPage(s.contoso, s.bob, path)).toEqual({
      status: 200,
      canReply: false,
    });
    const reply = await portalRequest(s.contoso, s.alice, `${path}/messages`, {
      method: "POST",
      body: { body: "Customer answer" },
    });
    expect(reply.status, await reply.clone().text()).toBe(200);
  });

  // The change commits after the reply passed its access check, while it waits for the row.
  it.each([
    ["work_item", "archived_at", 409, { status: 200, canReply: false }],
    ["work_item", "deleted_at", 404, { status: 200, canReply: false }],
    ["project", "archived_at", 409, { status: 200, canReply: false }],
    ["project", "deleted_at", 404, { status: 404, canReply: undefined }],
  ] as const)(
    "answers a reply racing a %s %s change with %i",
    async (table, column, status, after) => {
      const s = await seed();
      const item = await workItem(s.contoso, "Linked work", {
        requesterId: s.alice.person.id,
        customerVisibility: "private",
      });
      const submission = await submissionFor(s.contoso, s.alice, item.id);
      await db
        .update(schema.submissionTable)
        .set({ state: "accepted" })
        .where(eq(schema.submissionTable.id, submission.id));
      const path = `/api/portal/submissions/SUB-${submission.number}`;
      const send = () =>
        portalRequest(s.contoso, s.alice, `${path}/messages`, {
          method: "POST",
          body: { body: "Customer answer" },
        });

      const holder = await openPostgresClient();
      try {
        await holder.query("BEGIN");
        await holder.query(
          `UPDATE ${table} SET ${column} = now() WHERE id = $1`,
          [table === "work_item" ? item.id : s.contoso.project.id],
        );
        const pending = settlePromise(send());
        await waitForLockBlockedBy(await backendPid(holder));
        await holder.query("COMMIT");
        const raced = await pending;
        if (raced.status !== "fulfilled") throw raced.reason;
        expect(raced.value.status).toBe(status);
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await holder.end();
      }

      expect((await send()).status).toBe(status);
      expect(await submissionPage(s.contoso, s.alice, path)).toEqual(after);
      expect(
        await db
          .select({ id: schema.commentTable.id })
          .from(schema.commentTable)
          .where(eq(schema.commentTable.workItemId, item.id)),
      ).toEqual([]);
    },
  );

  it("feature.customer_portal off returns 404", async () => {
    const s = await seed();
    await setFlag(s.contoso.workspaceId, "feature.customer_portal", false);
    for (const path of [
      "/api/portal/requests",
      `/api/portal/requests/${s.shared.key}`,
    ])
      expect((await portalRequest(s.contoso, s.alice, path)).status, path).toBe(
        404,
      );
  });

  it("cross-organisation item is unreachable on every path: list, detail, comments, files, CSV export, inbox", async () => {
    const s = await seed();
    const key = s.foreign.key;
    expect(await refsFor(s.contoso, s.alice)).not.toContain(key);
    expect(await detailStatus(s.contoso, s.alice, key)).toBe(404);
    const comment = await portalRequest(
      s.contoso,
      s.alice,
      `/api/portal/requests/${key}/comments`,
      { method: "POST", body: { body: "Hello" } },
    );
    expect(comment.status).toBe(404);
    const files = await portalRequest(
      s.contoso,
      s.alice,
      `/api/portal/requests/${key}/attachments`,
    );
    expect(files.status).toBe(404);
    const csv = await portalRequest(
      s.contoso,
      s.alice,
      "/api/portal/requests/export.csv",
    );
    expect(csv.status).toBe(200);
    const csvText = await csv.text();
    expect(csvText).not.toContain(key);
    expect(csvText).toContain(s.shared.key);
    // The inbox links a notification only to a request the viewer can read.
    const viewer = await loadPortalViewer(s.alice.person.id);
    const refs = await findReadableDirectCaseRefs(viewer, [
      s.foreign.id,
      s.shared.id,
    ]);
    expect([...refs.keys()]).toEqual([s.shared.id]);
  });

  it("CA-3 / CP-19: internal comments and staff-internal attachments never appear on a shared item, and files stay requester-only", async () => {
    const s = await seed();
    const owned = await workItem(s.contoso, "Alice own request", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    for (const itemId of [s.shared.id, owned.id]) {
      for (const [text, visibility] of [
        ["Public update for customers", "public"],
        ["INTERNAL-ONLY-NOTE", "internal"],
      ] as const)
        await db.insert(schema.commentTable).values({
          workspaceId: s.contoso.workspaceId,
          workItemId: itemId,
          authorId: s.contoso.requesterPerson.id,
          actorType: "person",
          body: doc(text),
          visibility,
        });
    }
    for (const [caller, key] of [
      [s.alice, owned.key],
      [s.bob, s.shared.key],
    ] as const) {
      const callerRes = await portalRequest(
        s.contoso,
        caller,
        `/api/portal/requests/${key}`,
      );
      expect(callerRes.status, await callerRes.clone().text()).toBe(200);
      const callerRaw = await callerRes.text();
      expect(callerRaw).toContain("Public update for customers");
      expect(callerRaw).not.toContain("INTERNAL-ONLY-NOTE");
    }
    const response = await portalRequest(
      s.contoso,
      s.bob,
      `/api/portal/requests/${s.shared.key}`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const page = await response.json();
    const raw = JSON.stringify(page);
    expect(raw).toContain("Public update for customers");
    expect(raw).not.toContain("INTERNAL-ONLY-NOTE");
    expect(page).toMatchObject({
      canReply: false,
      canViewAttachments: false,
      canUpload: false,
    });
    for (const who of [s.alice, s.bob]) {
      const files = await portalRequest(
        s.contoso,
        who,
        `/api/portal/requests/${s.shared.key}/attachments`,
      );
      expect(files.status).toBe(404);
    }
  });
});
