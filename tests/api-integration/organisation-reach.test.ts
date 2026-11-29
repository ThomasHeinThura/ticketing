/**
 * Which workspace reaches which customer organisation: the two helpers, and the four readers that
 * each keep their own predicate and add only the creator branch (create-project, the project
 * selector, the invitation list and the invitation lookup).
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  findInvitableOrganisation,
  listInvitableOrganisations,
} from "../../apps/api/src/customer-invitation/repository";
import {
  organisationIsShared,
  workspaceReachesOrganisation,
} from "../../apps/api/src/customer-organisation/reach.repository";
import db, { schema } from "../../apps/api/src/database";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { resetTestDatabase } from "./helpers/database";
import { projectKey } from "./helpers/project-key";
import {
  assignCatalogue,
  insertInstanceOrganisation,
  type OrganisationWorld,
  organisationWorld,
  orgBody,
  serveOrganisation,
} from "./helpers/workspace-organisation-world";

let w: OrganisationWorld;
beforeEach(async () => {
  await resetTestDatabase();
  w = await organisationWorld();
});

const MESSAGE = "instance_admin_required_for_new_customer_organisation";

function createProject(
  user: Parameters<OrganisationWorld["call"]>[0],
  body: Record<string, unknown>,
) {
  return w.call(user, "/api/project", {
    method: "POST",
    body: {
      workspaceId: w.workspaceId,
      name: "Customer support",
      icon: "Folder",
      slug: projectKey(),
      ...body,
    },
  });
}

describe("workspaceReachesOrganisation and organisationIsShared", () => {
  it("the creator workspace reaches an organisation that has no project; another workspace does not", async () => {
    const { id } = await w.created(w.manager);
    expect(await workspaceReachesOrganisation(db, w.workspaceId, id)).toBe(
      true,
    );
    expect(
      await workspaceReachesOrganisation(db, w.foreignWorkspaceId, id),
    ).toBe(false);
  });

  it("is shared for a live project, a recoverable project and a catalogue assignment of another workspace", async () => {
    const live = await w.created(w.manager, orgBody({ key: "live" }));
    await serveOrganisation(w.foreignWorkspaceId, live.id);
    expect(await organisationIsShared(db, live.id, w.workspaceId)).toBe(true);

    const recoverable = await w.created(
      w.manager,
      orgBody({ key: "recoverable" }),
    );
    const project = await serveOrganisation(
      w.foreignWorkspaceId,
      recoverable.id,
    );
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + 7 * 86_400_000),
      })
      .where(eq(schema.projectTable.id, project.id));
    expect(await organisationIsShared(db, recoverable.id, w.workspaceId)).toBe(
      true,
    );

    const catalogue = await w.created(w.manager, orgBody({ key: "catalogue" }));
    await assignCatalogue(w.foreignWorkspaceId, catalogue.id);
    expect(await organisationIsShared(db, catalogue.id, w.workspaceId)).toBe(
      true,
    );
  });

  it("is not shared for the creator's own projects or for an expired purge window", async () => {
    const own = await w.created(w.manager, orgBody({ key: "own" }));
    await serveOrganisation(w.workspaceId, own.id);
    expect(await organisationIsShared(db, own.id, w.workspaceId)).toBe(false);

    const expired = await w.created(w.manager, orgBody({ key: "expired" }));
    const project = await serveOrganisation(w.foreignWorkspaceId, expired.id);
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(Date.now() - 40 * 86_400_000),
        purgeAfter: new Date(Date.now() - 10 * 86_400_000),
      })
      .where(eq(schema.projectTable.id, project.id));
    expect(await organisationIsShared(db, expired.id, w.workspaceId)).toBe(
      false,
    );
  });
});

describe("create-project", () => {
  it("lets the manager of the creator workspace link the first project to its own organisation", async () => {
    const { id } = await w.created(w.manager);
    const response = await createProject(w.manager, { organisationId: id });
    expect(response.status, await response.clone().text()).toBe(200);
    const [project] = await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.organisationId, id));
    expect(project?.workspaceId).toBe(w.workspaceId);
  });

  it("answers an unreached organisation id the same 403 whether the id is valid or not", async () => {
    const instance = await insertInstanceOrganisation();
    const foreign = await w.created(
      w.foreignManager,
      orgBody({ key: "b-own" }),
      w.foreignWorkspaceId,
    );
    const bodies: string[] = [];
    for (const id of [instance.id, foreign.id, "no-such-organisation"]) {
      const response = await createProject(w.manager, { organisationId: id });
      expect(response.status, id).toBe(403);
      bodies.push(await response.text());
    }
    expect(new Set(bodies)).toEqual(new Set([MESSAGE]));
  });

  it("refuses a suspended creator organisation like any suspended organisation", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    const response = await createProject(w.manager, { organisationId: id });
    expect(response.status).not.toBe(201);
    expect(await response.text()).not.toBe(MESSAGE);
  });

  it("an instance admin keeps full reach", async () => {
    const instance = await insertInstanceOrganisation();
    const response = await createProject(w.admin, {
      workspaceId: w.adminWorkspaceId,
      organisationId: instance.id,
    });
    expect(response.status, await response.clone().text()).toBe(200);
  });
});

describe("the project selector and the invitation readers", () => {
  it("lists the creator organisation for its workspace and not for another", async () => {
    const { id } = await w.created(w.manager);
    const listed = async (user: typeof w.manager, ws: string) =>
      (
        (await (
          await w.call(user, `/api/project/organisations?workspaceId=${ws}`)
        ).json()) as { id: string }[]
      ).map((row) => row.id);
    expect(await listed(w.manager, w.workspaceId)).toContain(id);
    expect(await listed(w.foreignManager, w.foreignWorkspaceId)).not.toContain(
      id,
    );
  });

  it("listInvitableOrganisations and findInvitableOrganisation include a creator organisation while it is active", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    const identity = await resolveIdentity({
      userId: w.manager.id,
      credential: "session",
    });
    if (!identity) throw new Error("identity");
    expect(
      (await listInvitableOrganisations(w.workspaceId, identity)).map(
        (r) => r.id,
      ),
    ).toContain(id);
    expect(
      await findInvitableOrganisation(db, w.workspaceId, id, identity),
    ).toMatchObject({ id });
    expect(
      await findInvitableOrganisation(db, w.foreignWorkspaceId, id, identity),
    ).toBeUndefined();
    await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    expect(
      (await listInvitableOrganisations(w.workspaceId, identity)).map(
        (r) => r.id,
      ),
    ).not.toContain(id);
    expect(
      await findInvitableOrganisation(db, w.workspaceId, id, identity),
    ).toBeUndefined();
  });
});
