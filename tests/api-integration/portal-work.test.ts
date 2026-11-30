/**
 * The customer Work tab: `GET /api/portal/projects/{key}/work` (portal redesign, decision
 * 29 Nov 2026; `CP-1`, `CP-2`, `CP-4`, `CP-16`). It reads through the case list's own reach rule,
 * so these tests pin what is new: the fixed-field card, one card per item with the canonical
 * source and ref, keyset paging, board columns with per-column limits, input validation, and
 * the constant 404 for every project the caller cannot reach.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import {
  addCustomer,
  buildTenant,
  PORTAL_HOST,
  portalRequest,
  type Tenant,
} from "./helpers/approval-fixtures";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { requireRow } from "./helpers/fixtures";

type Customer = Awaited<ReturnType<typeof addCustomer>>;
type Card = {
  ref: string;
  source: "submission" | "direct";
  title: string;
  status: string;
  priority: string | null;
  typeName: string;
  startDate: string | null;
  dueDate: string | null;
  updatedAt: string;
  createdBy: { name: string | null; isYou: boolean };
  raisedBySupport: boolean;
};
type ListBody = { view: "list"; items: Card[]; nextCursor: string | null };
type BoardBody = {
  view: "board";
  columns: Array<{
    status: string;
    count: number;
    items: Card[];
    nextCursor: string | null;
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

/** Copies a shared item `count` times with distinct keys, all with one `updatedAt`. */
async function cloneShared(
  source: Awaited<ReturnType<typeof workItem>>,
  count: number,
  patch: Partial<typeof schema.workItemTable.$inferInsert> = {},
) {
  const { id: _id, key: _key, number: _number, ...rest } = source;
  const updatedAt = new Date("2026-11-01T00:00:00.000Z");
  const rows = Array.from({ length: count }, (_value, index) => ({
    ...rest,
    key: `${source.key}-C${randomUUID().slice(0, 8)}`,
    number: source.number + 1000 + index + (patch.number ?? 0),
    title: `Clone ${index}`,
    updatedAt,
    ...patch,
  }));
  return db.insert(schema.workItemTable).values(rows).returning();
}

async function get(tenant: Tenant, who: Customer, key: string, query = "") {
  return portalRequest(
    tenant,
    who,
    `/api/portal/projects/${encodeURIComponent(key)}/work${query}`,
  );
}

async function list(tenant: Tenant, who: Customer, query = "") {
  const response = await get(tenant, who, tenant.project.slug, query);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ListBody;
}

async function board(tenant: Tenant, who: Customer, query = "") {
  const response = await get(
    tenant,
    who,
    tenant.project.slug,
    `?view=board${query}`,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as BoardBody;
}

async function submissionFor(
  tenant: Tenant,
  who: Customer,
  workItemId: string,
) {
  const requestType = requireRow(
    await db
      .insert(schema.requestTypeTable)
      .values({
        workspaceId: tenant.workspaceId,
        key: `work-${randomUUID()}`,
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
        customerVisibility: "organisation",
        workItemId,
      })
      .returning(),
    "submission",
  );
}

async function seed() {
  const contoso = await buildTenant("work-contoso");
  const fabrikam = await buildTenant("work-fabrikam");
  const alice = await addCustomer(contoso);
  const bob = await addCustomer(contoso);
  const frank = await addCustomer(fabrikam);
  // Same organisation as Alice and Bob, but never granted this project.
  const dan = await addCustomer(contoso);
  await db
    .delete(schema.customerProjectAccessTable)
    .where(eq(schema.customerProjectAccessTable.personId, dan.person.id));
  for (const tenant of [contoso, fabrikam]) {
    await setFlag(tenant.workspaceId, "feature.intake", true);
    // The tenant fixture shares its own item; these tests count only the items they create.
    await db
      .update(schema.workItemTable)
      .set({ customerVisibility: "private" })
      .where(eq(schema.workItemTable.key, tenant.key));
  }
  const shared = await workItem(contoso, "Team shared item", {
    requesterId: null,
    customerVisibility: "organisation",
  });
  const hidden = await workItem(contoso, "Team private item", {
    requesterId: null,
    customerVisibility: "private",
  });
  return { contoso, fabrikam, alice, bob, dan, frank, shared, hidden };
}

describe("GET /api/portal/projects/{key}/work", () => {
  beforeEach(async () => resetTestDatabase());
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists a shared item as a direct card the team raised, and never a private one", async () => {
    const s = await seed();
    for (const who of [s.alice, s.bob]) {
      const page = await list(s.contoso, who);
      const refs = page.items.map((card) => card.ref);
      expect(refs).toContain(s.shared.key);
      expect(refs).not.toContain(s.hidden.key);
      expect(
        page.items.find((card) => card.ref === s.shared.key),
      ).toMatchObject({
        source: "direct",
        title: "Team shared item",
        // No customer raised it: the card reads as the support team's, with no name.
        createdBy: { name: null, isYou: false },
        raisedBySupport: true,
      });
    }
  });

  it("returns the fixed card fields only, with no assignee or internal detail", async () => {
    const s = await seed();
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: s.contoso.requesterPerson.id })
      .where(eq(schema.workItemTable.id, s.shared.id));
    await db.insert(schema.commentTable).values({
      workspaceId: s.contoso.workspaceId,
      workItemId: s.shared.id,
      authorId: s.contoso.requesterPerson.id,
      actorType: "person",
      body: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "INTERNAL-ONLY-NOTE" }],
          },
        ],
      },
      visibility: "internal",
    });
    const response = await get(s.contoso, s.alice, s.contoso.project.slug);
    const text = await response.text();
    const card = (JSON.parse(text) as ListBody).items.find(
      (item) => item.ref === s.shared.key,
    );
    expect(Object.keys(card ?? {}).sort()).toEqual([
      "createdBy",
      "dueDate",
      "priority",
      "raisedBySupport",
      "ref",
      "source",
      "startDate",
      "status",
      "title",
      "typeName",
      "updatedAt",
    ]);
    expect(text).not.toContain("INTERNAL-ONLY-NOTE");
    expect(text).not.toContain(s.contoso.requester.user.email);
    expect(text).not.toContain(s.contoso.requesterPerson.id);
  });

  it("shows a submission-backed item once, with its submission source, and a direct item with its request key", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Raised by Alice", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const submission = await submissionFor(s.contoso, s.alice, item.id);
    const ref = `SUB-${submission.number}`;
    for (const who of [s.alice, s.bob]) {
      const items = (await list(s.contoso, who)).items;
      const matching = items.filter((card) =>
        [ref, item.key].includes(card.ref),
      );
      expect(matching, who.person.id).toHaveLength(1);
      expect(matching[0]).toMatchObject({ source: "submission", ref });
      expect(items.find((card) => card.ref === s.shared.key)).toMatchObject({
        source: "direct",
      });
    }
    // Her own card reads "you", a colleague's reads her name.
    const own = (await list(s.contoso, s.alice)).items.find(
      (card) => card.ref === ref,
    );
    expect(own?.createdBy).toEqual({ name: null, isYou: true });
  });

  it("shows an item once, and counts it once, when a duplicate submission points at it", async () => {
    const s = await seed();
    const item = await workItem(s.contoso, "Raised twice", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    const first = await submissionFor(s.contoso, s.alice, item.id);
    const second = await submissionFor(s.contoso, s.alice, item.id);
    await db
      .update(schema.submissionTable)
      .set({ state: "duplicate" })
      .where(eq(schema.submissionTable.id, second.id));
    const refs = [`SUB-${first.number}`, `SUB-${second.number}`, item.key];
    const cards = (await list(s.contoso, s.alice)).items.filter((card) =>
      refs.includes(card.ref),
    );
    expect(cards.map((card) => card.ref)).toEqual([`SUB-${first.number}`]);
    const columns = (await board(s.contoso, s.alice)).columns;
    const boardCards = columns.flatMap((column) =>
      column.items.filter((card) => refs.includes(card.ref)),
    );
    expect(boardCards).toHaveLength(1);
    const column = columns.find((c) =>
      c.items.some((x) => refs.includes(x.ref)),
    );
    expect(column?.count).toBe(column?.items.length);
  });

  it("never lists an archived item, direct or submission-backed, on the list or the board", async () => {
    const s = await seed();
    const direct = await workItem(s.contoso, "Archived direct", {
      requesterId: null,
      customerVisibility: "organisation",
      archivedAt: new Date(),
    });
    const backed = await workItem(s.contoso, "Archived submission", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
      archivedAt: new Date(),
    });
    const submission = await submissionFor(s.contoso, s.alice, backed.id);
    const refs = [direct.key, backed.key, `SUB-${submission.number}`];
    const listed = (await list(s.contoso, s.alice)).items;
    expect(listed.filter((card) => refs.includes(card.ref))).toEqual([]);
    const boardCards = (await board(s.contoso, s.alice)).columns.flatMap(
      (column) => column.items.filter((card) => refs.includes(card.ref)),
    );
    expect(boardCards).toEqual([]);
  });

  it("leaves out a submission that has no work item yet", async () => {
    const s = await seed();
    const unaccepted = await workItem(s.contoso, "Never accepted", {
      requesterId: s.alice.person.id,
      customerVisibility: "private",
    });
    const submission = await submissionFor(s.contoso, s.alice, unaccepted.id);
    await db
      .update(schema.submissionTable)
      .set({ workItemId: null })
      .where(eq(schema.submissionTable.id, submission.id));
    const refs = (await list(s.contoso, s.alice)).items.map((card) => card.ref);
    expect(refs).not.toContain(`SUB-${submission.number}`);
  });

  it("pages with a keyset cursor that is stable across equal updated_at", async () => {
    const s = await seed();
    await cloneShared(s.shared, 6);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page: ListBody = await list(s.contoso, s.alice, query);
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((card) => card.ref));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    const all = (await list(s.contoso, s.alice, "?limit=100")).items.map(
      (card) => card.ref,
    );
    expect(all).toHaveLength(7);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect([...seen].sort()).toEqual([...all].sort());
  });

  it("filters the list by customer status and by title search", async () => {
    const s = await seed();
    const done = await workItem(s.contoso, "Renew the certificate", {
      requesterId: null,
      customerVisibility: "organisation",
      resolvedAt: new Date(),
    });
    const resolved = await list(s.contoso, s.alice, "?status=resolved");
    expect(resolved.items.map((card) => card.ref)).toEqual([done.key]);
    expect(resolved.items[0]?.status).toBe("resolved");
    const found = await list(s.contoso, s.alice, "?q=certificate");
    expect(found.items.map((card) => card.ref)).toEqual([done.key]);
    // A search with SQL wildcards matches them literally.
    expect((await list(s.contoso, s.alice, "?q=%25_")).items).toEqual([]);
  });

  it("returns a board with one column per customer status, per-column counts and a cursor", async () => {
    const s = await seed();
    await cloneShared(s.shared, 26);
    await workItem(s.contoso, "Already done", {
      requesterId: null,
      customerVisibility: "organisation",
      resolvedAt: new Date(),
    });
    const body = await board(s.contoso, s.alice);
    expect(body.columns.map((column) => column.status)).toEqual([
      "received",
      "need_more_info",
      "in_progress",
      "resolved",
      "declined",
      "closed",
      "withdrawn",
    ]);
    const inProgress = body.columns.find(
      (column) => column.status === "in_progress",
    );
    // 26 clones plus the shared item: 27 in total, 25 cards on the first page.
    expect(inProgress?.count).toBe(27);
    expect(inProgress?.items).toHaveLength(25);
    expect(inProgress?.nextCursor).not.toBeNull();
    expect(
      body.columns.find((column) => column.status === "resolved"),
    ).toMatchObject({
      count: 1,
    });
    for (const column of body.columns)
      expect(column.items.length).toBeLessThanOrEqual(25);

    // The column's cursor loads the rest of that column and nothing else.
    const more = await board(
      s.contoso,
      s.alice,
      `&status=in_progress&cursor=${encodeURIComponent(inProgress?.nextCursor ?? "")}`,
    );
    expect(more.columns).toHaveLength(1);
    expect(more.columns[0]?.items).toHaveLength(2);
    expect(more.columns[0]?.nextCursor).toBeNull();
    const refs = [
      ...(inProgress?.items ?? []),
      ...(more.columns[0]?.items ?? []),
    ].map((card) => card.ref);
    expect(new Set(refs).size).toBe(27);
  });

  it("caps a board column at 25 cards even when asked for more", async () => {
    const s = await seed();
    await cloneShared(s.shared, 30);
    const body = await board(s.contoso, s.alice, "&limit=100");
    expect(
      body.columns.find((column) => column.status === "in_progress")?.items,
    ).toHaveLength(25);
  });

  it.each([
    ["limit=0", "?limit=0"],
    ["limit=101", "?limit=101"],
    ["a non numeric limit", "?limit=ten"],
    ["an unknown status", "?status=waiting_for_l2"],
    ["an unknown view", "?view=gantt"],
    ["a NUL byte in the search text", "?q=a%00b"],
    ["a malformed cursor", "?cursor=not-a-cursor"],
    ["a board cursor without a status", "?view=board&cursor=abc"],
    [
      "a cursor for another query",
      `?cursor=${Buffer.from(JSON.stringify({ v: 1, scope: "portal-cases:x", at: new Date().toISOString(), key: "direct:x" })).toString("base64url")}`,
    ],
  ])("answers 400, never 500, for %s", async (_name, query) => {
    const s = await seed();
    const response = await get(
      s.contoso,
      s.alice,
      s.contoso.project.slug,
      query,
    );
    expect(response.status, await response.clone().text()).toBe(400);
  });

  it("drops an item the moment staff unshare it, and keeps the requester's own", async () => {
    const s = await seed();
    const mine = await workItem(s.contoso, "Raised for Alice", {
      requesterId: s.alice.person.id,
      customerVisibility: "organisation",
    });
    expect((await list(s.contoso, s.bob)).items.map((c) => c.ref)).toEqual(
      expect.arrayContaining([s.shared.key, mine.key]),
    );
    for (const item of [s.shared, mine])
      await db
        .update(schema.workItemTable)
        .set({ customerVisibility: "private" })
        .where(eq(schema.workItemTable.id, item.id));
    const bobRefs = (await list(s.contoso, s.bob)).items.map((c) => c.ref);
    expect(bobRefs).not.toContain(s.shared.key);
    expect(bobRefs).not.toContain(mine.key);
    const aliceRefs = (await list(s.contoso, s.alice)).items.map((c) => c.ref);
    expect(aliceRefs).toContain(mine.key);
    expect(aliceRefs).not.toContain(s.shared.key);
  });

  it("answers the constant 404 when the portal flag is off or the project is archived or deleted, on list and board", async () => {
    const s = await seed();
    const key = s.contoso.project.slug;
    const missing = await get(s.contoso, s.alice, "NOPE-PROJECT");
    expect(missing.status).toBe(404);
    await missing.text();

    await setFlag(s.contoso.workspaceId, "feature.customer_portal", false);
    for (const query of ["", "?view=board"]) {
      const response = await get(s.contoso, s.alice, key, query);
      expect(response.status).toBe(404);
    }
    await setFlag(s.contoso.workspaceId, "feature.customer_portal", true);
    expect((await get(s.contoso, s.alice, key)).status).toBe(200);

    for (const column of ["archivedAt", "deletedAt"] as const) {
      await db
        .update(schema.projectTable)
        .set({ [column]: new Date() })
        .where(eq(schema.projectTable.id, s.contoso.project.id));
      for (const query of ["", "?view=board"])
        expect(
          (await get(s.contoso, s.alice, key, query)).status,
          `${column} ${query}`,
        ).toBe(404);
      await db
        .update(schema.projectTable)
        .set({ [column]: null })
        .where(eq(schema.projectTable.id, s.contoso.project.id));
    }
    expect((await get(s.contoso, s.alice, key)).status).toBe(200);
  });

  it("answers the constant 404 for another organisation's project key and for a person without project access", async () => {
    const s = await seed();
    const foreignKey = s.fabrikam.project.slug;
    const missing = await (
      await get(s.contoso, s.alice, "NOPE-PROJECT")
    ).text();
    // The list and the board are two views of one reach rule: pin both.
    for (const query of ["", "?view=board", "?view=board&status=received"]) {
      // Organisation A asks for organisation B's project.
      const crossed = await get(s.contoso, s.alice, foreignKey, query);
      expect(crossed.status, query).toBe(404);
      expect(await crossed.text()).toEqual(missing);
      // And the reverse, with a person of the other organisation.
      const reverse = await get(
        s.fabrikam,
        s.frank,
        s.contoso.project.slug,
        query,
      );
      expect(reverse.status, query).toBe(404);
      // Same organisation, never granted the project.
      const noAccess = await get(
        s.contoso,
        s.dan,
        s.contoso.project.slug,
        query,
      );
      expect(noAccess.status, query).toBe(404);
      expect(await noAccess.text()).toEqual(missing);
    }
  });

  it("never lists an item whose requester belongs to another organisation", async () => {
    const s = await seed();
    const foreign = await workItem(s.contoso, "Other organisation request", {
      requesterId: s.frank.person.id,
      customerVisibility: "organisation",
    });
    for (const who of [s.alice, s.bob]) {
      const refs = (await list(s.contoso, who)).items.map((c) => c.ref);
      expect(refs).not.toContain(foreign.key);
    }
    const columns = (await board(s.contoso, s.alice)).columns;
    expect(columns.flatMap((c) => c.items).map((c) => c.ref)).not.toContain(
      foreign.key,
    );
    // The counts do not carry it either.
    expect(columns.reduce((sum, column) => sum + column.count, 0)).toBe(1);
  });

  it("sends Cache-Control: private, no-store", async () => {
    const s = await seed();
    for (const query of ["", "?view=board"]) {
      const response = await get(
        s.contoso,
        s.alice,
        s.contoso.project.slug,
        query,
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("is refused to an anonymous caller and to a staff user, who has no customer person", async () => {
    const s = await seed();
    const path = `http://${PORTAL_HOST}/api/portal/projects/${s.contoso.project.slug}/work`;
    mockAnonymousSession();
    expect(
      (await s.contoso.app.request(path, { headers: { host: PORTAL_HOST } }))
        .status,
    ).toBe(401);
    mockAuthenticatedSession(s.contoso.requester.user, { portal: "customer" });
    const staff = await s.contoso.app.request(path, {
      headers: { host: PORTAL_HOST },
    });
    expect([401, 403, 404]).toContain(staff.status);
    expect(await staff.text()).not.toContain("Team shared item");
  });
});
