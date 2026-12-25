// SV-17 / TM-3: a lead of the team a view is shared with may edit it, and nothing more.
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Read once at module load, so set it before any import: the last test proves the team-lead
// grant records no disagreement with the route policy.
vi.hoisted(() => {
  process.env.TASKDESK_POLICY_SHADOW = "on";
});

import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { policyShadowTallyTable } from "../../apps/api/src/permissions/shadow-schema";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createWorkspaceMember,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";

type Actor = { user: typeof schema.userTable.$inferSelect; personId: string };

async function personIdOf(userId: string) {
  return requireRow(
    await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, userId)),
    "person",
  ).id;
}

async function addMember(workspaceId: string, role: string): Promise<Actor> {
  const id = `user-${randomUUID()}`;
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id,
        email: `${id}@example.com`,
        emailVerified: true,
        name: id,
      })
      .returning(),
    "user",
  );
  await prepareAuthenticatedApiFixture(user.id);
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role,
    joinedAt: new Date(),
  });
  return { user, personId: await personIdOf(user.id) };
}

async function addTeam(
  workspaceId: string,
  members: readonly (readonly [Actor, boolean])[],
) {
  const id = `team-${randomUUID()}`;
  await db
    .insert(schema.teamTable)
    .values({ id, name: id, workspaceId, createdAt: new Date() });
  for (const [actor, isLead] of members)
    await db.insert(schema.teamMemberTable).values({
      id: `tm-${randomUUID()}`,
      teamId: id,
      userId: actor.user.id,
      isLead,
      createdAt: new Date(),
    });
  return id;
}

async function addView(
  workspaceId: string,
  createdBy: string,
  values: Partial<typeof schema.savedViewTable.$inferInsert>,
) {
  return requireRow(
    await db
      .insert(schema.savedViewTable)
      .values({
        workspaceId,
        createdBy,
        name: "Team queue",
        scope: "workspace",
        scopeId: workspaceId,
        visibility: "private",
        layout: "list",
        query: { entity: "work_item" },
        ...values,
      })
      .returning(),
    "saved view",
  );
}

async function world() {
  const seeded = await createWorkspaceMember({ role: "member" });
  const workspaceId = seeded.workspace.id;
  const creator = {
    user: seeded.user,
    personId: await personIdOf(seeded.user.id),
  };
  // `lead` holds saved_view:create only; `shareLead` also holds saved_view:share, so only the
  // audience lock can stop its audience change.
  const lead = await addMember(workspaceId, "member");
  const shareLead = await addMember(workspaceId, "lead");
  const nonLead = await addMember(workspaceId, "member");
  const otherLead = await addMember(workspaceId, "member");
  const viewerLead = await addMember(workspaceId, "viewer");
  const manager = await addMember(workspaceId, "admin");
  const teamId = await addTeam(workspaceId, [
    [creator, false],
    [lead, true],
    [shareLead, true],
    [nonLead, false],
    [viewerLead, true],
  ]);
  const otherTeamId = await addTeam(workspaceId, [
    [lead, false],
    [shareLead, false],
    [otherLead, true],
  ]);
  const view = await addView(workspaceId, creator.personId, {
    visibility: "team",
    sharedWithTeamId: teamId,
  });
  return {
    workspaceId,
    creator,
    lead,
    shareLead,
    nonLead,
    otherLead,
    viewerLead,
    manager,
    teamId,
    otherTeamId,
    view,
  };
}

function as(actor: Actor) {
  mockAuthenticatedSession(actor.user);
  return createApp().app;
}

function patch(
  actor: Actor,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return as(actor).request(`/api/views/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function apiKeyFor(userId: string) {
  const rawKey = `taskdesk_test_${randomUUID()}`;
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key: createHash("sha256").update(rawKey).digest("base64url"),
    name: "team lead key",
    start: rawKey.slice(0, 12),
    prefix: "taskdesk",
    permissions: JSON.stringify({ saved_view: ["read", "create", "share"] }),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return { authorization: `Bearer ${rawKey}` };
}

/** A deletion request binds to the persisted session behind the mocked one. */
async function persistSession(actor: Actor) {
  await db.insert(schema.sessionTable).values({
    id: `session-${actor.user.id}`,
    token: `token-${actor.user.id}`,
    userId: actor.user.id,
    portal: "agent",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function stored(id: string) {
  return db.query.savedViewTable.findFirst({
    where: eq(schema.savedViewTable.id, id),
  });
}

async function canEditFlags(
  actor: Actor,
  workspaceId: string,
  headers: Record<string, string> = {},
) {
  const app = as(actor);
  const response = await app.request(`/api/views?workspaceId=${workspaceId}`, {
    headers,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { id: string; canEdit: boolean }[];
}

describe("API integration: team leads editing team-shared views (SV-17)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("lets a team lead edit the name, layout and query of another person's view", async () => {
    const w = await world();
    const query = { entity: "work_item", filter: { state: "started" } };
    const response = await patch(w.lead, w.view.id, {
      name: "Lead's edit",
      layout: "table",
      query,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      name: "Lead's edit",
      canEdit: true,
    });
    expect(await stored(w.view.id)).toMatchObject({
      name: "Lead's edit",
      layout: "table",
      query,
      visibility: "team",
      sharedWithTeamId: w.teamId,
      createdBy: w.creator.personId,
    });
    // The web editor's older payload restates the unchanged audience.
    const restated = await patch(w.lead, w.view.id, {
      name: "Restated",
      visibility: "team",
      sharedWithTeamId: w.teamId,
    });
    expect(restated.status, await restated.clone().text()).toBe(200);
  });

  it("refuses a team lead any change of audience, with or without saved_view:share", async () => {
    const w = await world();
    for (const actor of [w.lead, w.shareLead])
      for (const body of [
        { visibility: "private" },
        { visibility: "workspace" },
        { visibility: "private", sharedWithTeamId: null },
        { sharedWithTeamId: w.otherTeamId },
        { visibility: "team", sharedWithTeamId: w.otherTeamId },
        { name: "Smuggled", sharedWithTeamId: null },
      ]) {
        const response = await patch(actor, w.view.id, body);
        expect(response.status, JSON.stringify(body)).toBe(403);
      }
    expect(await stored(w.view.id)).toMatchObject({
      name: "Team queue",
      visibility: "team",
      sharedWithTeamId: w.teamId,
    });
  });

  it("refuses a team lead's delete of another person's view", async () => {
    const w = await world();
    for (const actor of [w.lead, w.shareLead]) {
      const response = await as(actor).request(`/api/views/${w.view.id}`, {
        method: "DELETE",
      });
      expect(response.status).toBe(403);
    }
    expect(await db.select().from(schema.pendingActionTable)).toHaveLength(0);
    expect(await stored(w.view.id)).toBeDefined();
  });

  it("refuses non-leads, other teams' leads, Viewer leads and API keys", async () => {
    const w = await world();
    const body = { name: "Hijacked" };
    expect((await patch(w.nonLead, w.view.id, body)).status).toBe(403);
    expect((await patch(w.otherLead, w.view.id, body)).status).toBe(404);
    expect((await patch(w.viewerLead, w.view.id, body)).status).toBe(403);
    const key = await apiKeyFor(w.shareLead.user.id);
    const keyed = await patch(w.shareLead, w.view.id, body, key);
    expect(keyed.status, await keyed.clone().text()).toBe(403);
    expect((await stored(w.view.id))?.name).toBe("Team queue");
  });

  it("removes a demoted lead's edit at once, including an idempotent replay", async () => {
    const w = await world();
    const body = {
      name: "Before demotion",
      visibility: "team",
      sharedWithTeamId: w.teamId,
    };
    const headers = { "idempotency-key": randomUUID() };
    const first = await patch(w.lead, w.view.id, body, headers);
    expect(first.status, await first.clone().text()).toBe(200);
    const replay = await patch(w.lead, w.view.id, body, headers);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");

    await db
      .update(schema.teamMemberTable)
      .set({ isLead: false })
      .where(
        and(
          eq(schema.teamMemberTable.teamId, w.teamId),
          eq(schema.teamMemberTable.userId, w.lead.user.id),
        ),
      );
    expect((await patch(w.lead, w.view.id, body, headers)).status).toBe(403);
    expect((await patch(w.lead, w.view.id, { name: "After" })).status).toBe(
      403,
    );
    expect((await stored(w.view.id))?.name).toBe("Before demotion");
  });

  it("reports canEdit on the list and on one view for each caller", async () => {
    const w = await world();
    const elsewhere = await addView(w.workspaceId, w.creator.personId, {
      visibility: "team",
      sharedWithTeamId: w.otherTeamId,
    });
    for (const [actor, expected] of [
      [w.creator, true],
      [w.manager, true],
      [w.lead, true],
      [w.shareLead, true],
      [w.nonLead, false],
      [w.viewerLead, false],
    ] as const) {
      const one = await as(actor).request(`/api/views/${w.view.id}`);
      // A manager outside the team does not see its views (SV-17), so has no flag to read.
      if (actor === w.manager) {
        expect(one.status).toBe(404);
        continue;
      }
      expect(one.status, await one.clone().text()).toBe(200);
      expect(await one.json()).toMatchObject({ canEdit: expected });
      const rows = await canEditFlags(actor, w.workspaceId);
      expect(rows.find((row) => row.id === w.view.id)?.canEdit).toBe(expected);
    }
    // A plain member of the other team that `lead` also belongs to.
    const leadRows = await canEditFlags(w.lead, w.workspaceId);
    expect(leadRows.find((row) => row.id === elsewhere.id)?.canEdit).toBe(
      false,
    );
    const key = await apiKeyFor(w.shareLead.user.id);
    const keyRows = await canEditFlags(w.shareLead, w.workspaceId, key);
    expect(keyRows.find((row) => row.id === w.view.id)?.canEdit).toBe(false);
  });

  it("reads the caller's edit facts once however many views are listed", async () => {
    const w = await world();
    const countQueries = async () => {
      const app = as(w.lead);
      const spy = vi.spyOn(getDatabasePool(), "query");
      const response = await app.request(
        `/api/views?workspaceId=${w.workspaceId}`,
      );
      expect(response.status).toBe(200);
      const count = spy.mock.calls.length;
      spy.mockRestore();
      return count;
    };
    const withOne = await countQueries();
    for (let index = 0; index < 8; index += 1)
      await addView(w.workspaceId, w.creator.personId, {
        visibility: "team",
        sharedWithTeamId: w.teamId,
      });
    expect(withOne).toBeGreaterThan(0);
    expect(await countQueries()).toBe(withOne);
  });

  it("leaves the creator's and a workspace manager's edit and delete as they were", async () => {
    const w = await world();
    // Saving a team view still needs membership of its team, managers included.
    await db.insert(schema.teamMemberTable).values({
      id: `tm-${randomUUID()}`,
      teamId: w.teamId,
      userId: w.manager.user.id,
      createdAt: new Date(),
    });
    const managed = await patch(w.manager, w.view.id, { name: "By manager" });
    expect(managed.status, await managed.clone().text()).toBe(200);
    const narrowed = await patch(w.creator, w.view.id, {
      visibility: "private",
    });
    expect(narrowed.status, await narrowed.clone().text()).toBe(200);
    expect(await stored(w.view.id)).toMatchObject({
      visibility: "private",
      sharedWithTeamId: null,
    });
    await persistSession(w.creator);
    await persistSession(w.manager);
    const own = await as(w.creator).request(`/api/views/${w.view.id}`, {
      method: "DELETE",
    });
    expect(own.status, await own.clone().text()).toBe(202);
    const second = await addView(w.workspaceId, w.creator.personId, {
      visibility: "team",
      sharedWithTeamId: w.teamId,
    });
    const byManager = await as(w.manager).request(`/api/views/${second.id}`, {
      method: "DELETE",
    });
    expect(byManager.status, await byManager.clone().text()).toBe(202);
  });

  it("still answers 409 for a paired intake-queue view", async () => {
    const w = await world();
    const paired = await addView(w.workspaceId, w.creator.personId, {
      visibility: "team",
      sharedWithTeamId: w.teamId,
      queuePairId: randomUUID(),
      queueVersion: 1,
    });
    const response = await patch(w.lead, paired.id, { name: "Renamed" });
    expect(response.status, await response.clone().text()).toBe(409);
  });

  // Owner PATCH/DELETE are left out: the shadow observer passes no row facts, so it already
  // records the `orOwner` branch as a disagreement for every saved-view owner.
  it("adds no shadow disagreement for the team-lead grant or its refusals", async () => {
    const w = await world();
    // Shadow writes are fire-and-forget: let earlier tests' writes land, then start clean.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await db.delete(policyShadowTallyTable);
    for (const [actor, status] of [
      [w.lead, 200],
      [w.shareLead, 200],
      [w.nonLead, 403],
      [w.viewerLead, 403],
    ] as const)
      expect((await patch(actor, w.view.id, { name: "Shadow" })).status).toBe(
        status,
      );
    expect(
      (
        await as(w.lead).request(`/api/views/${w.view.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    const tallies = () => db.select().from(policyShadowTallyTable);
    await vi.waitFor(
      async () => {
        const rows = (await tallies()).filter((row) =>
          row.routeKey.endsWith("/api/views/{id}"),
        );
        expect(rows.reduce((sum, row) => sum + row.count, 0)).toBe(5);
      },
      { timeout: 5_000 },
    );
    expect(
      (await tallies())
        .filter((row) => row.routeKey.endsWith("/api/views/{id}"))
        .map((row) => [row.routeKey, row.outcome, row.reasonCode, row.count])
        .sort(),
    ).toEqual([
      ["DELETE /api/views/{id}", "agree", null, 1],
      ["PATCH /api/views/{id}", "agree", null, 2],
      ["PATCH /api/views/{id}", "unevaluated", "legacy_outcome_unknown", 2],
    ]);
  });
});
