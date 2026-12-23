/**
 * The workspace writers beside the HTTP layer: cap and rate limit under concurrency, the shared
 * check under the organisation row lock, and the fields a manager edit must never touch.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createWorkspaceOrganisation,
  patchWorkspaceOrganisation,
  setWorkspaceOrganisationStatus,
  type WorkspaceActor,
} from "../../apps/api/src/customer-organisation/workspace-service";
import db, { schema } from "../../apps/api/src/database";
import { resetTestDatabase } from "./helpers/database";
import {
  insertInstanceOrganisation,
  type OrganisationWorld,
  organisationWorld,
  orgBody,
  serveOrganisation,
  setSettings,
} from "./helpers/workspace-organisation-world";

let w: OrganisationWorld;
let actor: WorkspaceActor;
let personId: string;
beforeEach(async () => {
  await resetTestDatabase();
  w = await organisationWorld();
  actor = {
    kind: "workspace",
    userId: w.manager.id,
    workspaceId: w.workspaceId,
    actorType: "person",
    apiKeyId: null,
  };
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, w.manager.id));
  personId = person?.id as string;
});

const fields = (key: string) => ({
  name: `Customer ${key}`,
  key,
  defaultCustomerVisibility: "organisation" as const,
});
const create = (key: string, as: WorkspaceActor = actor) =>
  createWorkspaceOrganisation({
    actor: as,
    actorPersonId: personId,
    body: fields(key),
    traceId: randomUUID(),
  });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rows the workspace created long ago, so they count toward the cap but not the rate limit. */
async function seedOldCreated(count: number, workspaceId = w.workspaceId) {
  const old = new Date(Date.now() - 3_600_000);
  for (let index = 0; index < count; index++) {
    const id = `old-${randomUUID()}`;
    await db.insert(schema.organisationTable).values({
      id,
      key: id,
      name: id,
      createdByWorkspaceId: workspaceId,
      createdAt: old,
    });
  }
}

describe("create: switch, cap and rate limit", () => {
  it("writes the creator workspace, portal off, no domains and no catalogue", async () => {
    const result = await create("fresh");
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    const [row] = await db
      .select()
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, result.profile.id));
    expect(row).toMatchObject({
      createdByWorkspaceId: w.workspaceId,
      portalAccess: false,
      active: true,
    });
    expect(row?.domain ?? []).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.organisationRequestTypeTable)
        .where(
          eq(schema.organisationRequestTypeTable.organisationId, row?.id ?? ""),
        ),
    ).toHaveLength(0);
  });

  it("returns disabled when the instance switch is off", async () => {
    await setSettings({ mayCreate: false, cap: 25 });
    expect((await create("off")).kind).toBe("disabled");
  });

  it("the 25th create succeeds and the 26th is refused at the default cap", async () => {
    await seedOldCreated(24);
    expect((await create("twenty-fifth")).kind).toBe("created");
    expect((await create("twenty-sixth")).kind).toBe("cap_reached");
  });

  it("concurrent creates at one below the cap yield exactly one success", async () => {
    await setSettings({ mayCreate: true, cap: 4 });
    await seedOldCreated(3);
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((key) => create(`race-${key}`)),
    );
    expect(results.filter((r) => r.kind === "created")).toHaveLength(1);
    expect(results.filter((r) => r.kind === "cap_reached")).toHaveLength(3);
    expect(
      (
        await db
          .select()
          .from(schema.organisationTable)
          .where(
            eq(schema.organisationTable.createdByWorkspaceId, w.workspaceId),
          )
      ).length,
    ).toBe(4);
  });

  it("a cap lowered below the current count blocks new creates and removes nothing; soft-deleted rows still count", async () => {
    await seedOldCreated(3);
    await db
      .update(schema.organisationTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.organisationTable.createdByWorkspaceId, w.workspaceId));
    await setSettings({ mayCreate: true, cap: 2 });
    expect((await create("blocked")).kind).toBe("cap_reached");
    expect(
      (
        await db
          .select()
          .from(schema.organisationTable)
          .where(
            eq(schema.organisationTable.createdByWorkspaceId, w.workspaceId),
          )
      ).length,
    ).toBe(3);
  });

  it("is rate limited after five creates in ten minutes", async () => {
    for (let index = 0; index < 5; index++)
      expect((await create(`quick-${index}`)).kind).toBe("created");
    expect((await create("quick-5")).kind).toBe("rate_limited");
  });

  it("counts the cap per workspace: another workspace is unaffected", async () => {
    await seedOldCreated(25);
    expect((await create("blocked")).kind).toBe("cap_reached");
    const other = await create("other", {
      kind: "workspace",
      userId: w.foreignManager.id,
      workspaceId: w.foreignWorkspaceId,
      actorType: "person",
      apiKeyId: null,
    });
    expect(other.kind).toBe("created");
  });
});

describe("patch and status under the organisation row lock", () => {
  async function made(key = "locked") {
    const result = await create(key);
    if (result.kind !== "created") throw new Error("create failed");
    return result.profile;
  }
  const patch = (id: string, etag: string, name: string) =>
    patchWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      id,
      body: { name, expectedProfileEtag: etag },
      traceId: randomUUID(),
    });

  it("refuses a patch of an organisation another workspace serves by a recoverable project", async () => {
    const profile = await made();
    const project = await serveOrganisation(w.foreignWorkspaceId, profile.id);
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + 86_400_000),
      })
      .where(eq(schema.projectTable.id, project.id));
    expect((await patch(profile.id, profile.profileEtag, "x")).kind).toBe(
      "shared",
    );
  });

  it("race: a second workspace starting to serve while an edit waits on the row lock yields shared, never a committed edit", async () => {
    const profile = await made();
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const linking = db.transaction(async (tx) => {
      // The same first move project linking makes: share-lock the organisation, then bind.
      await tx.execute(
        sql`SELECT 1 FROM organisation WHERE id = ${profile.id} FOR SHARE`,
      );
      await tx.insert(schema.projectTable).values({
        workspaceId: w.foreignWorkspaceId,
        name: "Linked",
        icon: "Folder",
        slug: `LNK${Math.floor(Math.random() * 1e6)}`,
        organisationId: profile.id,
      });
      await hold;
    });
    await sleep(150);
    const editing = patch(profile.id, profile.profileEtag, "Raced");
    await sleep(250);
    release();
    await linking;
    expect((await editing).kind).toBe("shared");
    const [row] = await db
      .select()
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, profile.id));
    expect(row?.name).not.toBe("Raced");
  });

  it("reaches an unreached or instance-created organisation as not_found and a served admin-created one as shared", async () => {
    const instance = await insertInstanceOrganisation();
    const unserved = await patchWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      id: instance.id,
      body: { name: "x", expectedProfileEtag: '"e"' },
      traceId: randomUUID(),
    });
    expect(unserved.kind).toBe("not_found");
    await serveOrganisation(w.workspaceId, instance.id);
    const served = await patchWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      id: instance.id,
      body: { name: "x", expectedProfileEtag: '"e"' },
      traceId: randomUUID(),
    });
    expect(served.kind).toBe("shared");
  });

  it("a key rename leaves identity domain bindings untouched", async () => {
    const profile = await made("before");
    await db.insert(schema.identityConnectionTable).values({
      id: "bindings-connection",
      providerType: "entra",
      portalScope: "customer",
      organisationId: profile.id,
      defaultWorkspaceId: null,
      displayName: "Customer Entra",
      issuer: "https://login.microsoftonline.com/tenant/v2.0",
      tenantId: "12345678-1234-4234-8234-123456789012",
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: Buffer.from("fixture-secret"),
      redirectUri: "http://localhost:1337/api/auth/identity/cb",
      scopes: ["openid"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: ["bound.example"],
      jitPolicy: { enabled: false, default_role_id: null },
      maxRoleRank: null,
      enabled: true,
      createdBy: personId,
      updatedBy: personId,
    });
    const result = await patchWorkspaceOrganisation({
      actor,
      actorPersonId: personId,
      id: profile.id,
      body: { key: "after", expectedProfileEtag: profile.profileEtag },
      traceId: randomUUID(),
    });
    expect(result.kind).toBe("updated");
    const [connection] = await db
      .select()
      .from(schema.identityConnectionTable)
      .where(eq(schema.identityConnectionTable.id, "bindings-connection"));
    expect(connection?.domainBindings).toEqual(["bound.example"]);
  });

  it("suspend by the creator revokes the organisation's customer sessions", async () => {
    const profile = await made("sessions");
    const [user] = await db
      .insert(schema.userTable)
      .values({
        id: "suspend-session-user",
        name: "Customer",
        email: "suspend-session@example.test",
        emailVerified: true,
      })
      .returning();
    await db.insert(schema.personTable).values({
      userId: user?.id,
      organisationId: profile.id,
      side: "customer",
      displayName: "Customer",
    });
    await db.insert(schema.sessionTable).values({
      id: "suspend-session",
      token: "suspend-session-token",
      userId: user?.id as string,
      portal: "customer",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const result = await setWorkspaceOrganisationStatus({
      actor,
      id: profile.id,
      action: "suspend",
      expectedProfileEtag: profile.profileEtag,
      traceId: randomUUID(),
    });
    expect(result.kind).toBe("updated");
    expect(
      await db
        .select()
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.id, "suspend-session")),
    ).toHaveLength(0);
  });
});

describe("the creator column", () => {
  it("is null for instance-created rows and keeps the organisation when the creator workspace is deleted", async () => {
    const instance = await insertInstanceOrganisation();
    expect(instance.createdByWorkspaceId).toBeNull();
    const profile = await create("survives");
    if (profile.kind !== "created") throw new Error("create failed");
    // The fixture's workspace-wide reach grants restrict the workspace delete; drop them first.
    await db
      .delete(schema.membershipTable)
      .where(eq(schema.membershipTable.scopeId, w.workspaceId));
    await db
      .delete(schema.workspaceTable)
      .where(eq(schema.workspaceTable.id, w.workspaceId));
    const [row] = await db
      .select()
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, profile.profile.id));
    expect(row).toBeDefined();
    expect(row?.createdByWorkspaceId).toBeNull();
  });

  it("accepts a cuid2 text workspace id", async () => {
    const [workspace] = await db
      .select()
      .from(schema.workspaceTable)
      .where(eq(schema.workspaceTable.id, w.workspaceId));
    expect(typeof workspace?.id).toBe("string");
    expect((await create("text-id")).kind).toBe("created");
  });

  it("never rewrites the creator on an admin-owned write path (orgBody stays a plain create)", async () => {
    const created = await w.created(w.manager, orgBody({ key: "stable" }));
    const [row] = await db
      .select()
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, created.id));
    expect(row?.createdByWorkspaceId).toBe(w.workspaceId);
  });

  it("the migration adds organisation:manage to stale system owner, admin and manager rows and leaves custom roles alone", async () => {
    const capabilitiesOf = async (key: string) => {
      const [row] = await db
        .select({ capabilities: schema.roleTable.capabilities })
        .from(schema.roleTable)
        .where(
          and(
            eq(schema.roleTable.workspaceId, w.workspaceId),
            eq(schema.roleTable.key, key),
          ),
        );
      return row?.capabilities as string[];
    };
    // Workspaces seeded before this change hold system rows without the capability.
    await db
      .update(schema.roleTable)
      .set({ capabilities: sql`"capabilities" - 'organisation:manage'` })
      .where(
        and(
          eq(schema.roleTable.workspaceId, w.workspaceId),
          inArray(schema.roleTable.key, ["owner", "admin", "manager"]),
        ),
      );
    await db.insert(schema.roleTable).values({
      scope: "workspace",
      workspaceId: w.workspaceId,
      key: "custom-without",
      name: "Custom",
      rank: 45,
      capabilities: ["workspace:read"],
      isSystem: false,
    });
    for (const key of ["owner", "admin", "manager"])
      expect(await capabilitiesOf(key), key).not.toContain(
        "organisation:manage",
      );

    const migration = readFileSync(
      new URL(
        "../../apps/api/drizzle/0236_organisation_created_by_workspace.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const statement = /UPDATE "role"[\s\S]*?;/.exec(migration)?.[0];
    expect(statement).toBeDefined();
    await db.execute(sql.raw(statement as string));
    await db.execute(sql.raw(statement as string));

    for (const key of ["owner", "admin", "manager"]) {
      const capabilities = await capabilitiesOf(key);
      expect(
        capabilities.filter((name) => name === "organisation:manage"),
      ).toHaveLength(1);
    }
    expect(await capabilitiesOf("lead")).not.toContain("organisation:manage");
    expect(await capabilitiesOf("custom-without")).toEqual(["workspace:read"]);
  });
});
