/**
 * S4 — workspace creation and its REQUIRED default-role seeding commit
 * together or roll back together. Issue #6 (retrofit plan R6), issue #66.
 *
 * THE DEFECT THIS CLOSED. `afterCreateOrganization` used to seed
 * `workspace_role` inside a `try/catch` that logged and continued
 * (`apps/api/src/auth.ts`), and the seed runs AFTER the plugin has already
 * committed the workspace. A seed failure therefore left a fully successful
 * workspace whose `viewer`, `member` and `admin` rows did not exist — for
 * however long it took the boot-time backfill
 * (`seed-default-workspace-roles.ts`, called once at process start) to run,
 * which on a long-lived process is "never".
 *
 * That was not a cosmetic hole. It is the state issue #66 is about: with no
 * `workspace_role` row to match, `hasWorkspacePermission` used to fall back
 * to the COMPILED-IN static role definition, so a narrowed role silently
 * regained its compiled privileges. #66's first ordered fix is exactly this
 * file's subject — "make S4's role seeding transactional … missing default
 * rows stop being a legitimate steady state" — and its second, removing the
 * fallback in `require-workspace-permission.ts`, is asserted in
 * `capabilities-equivalence.test.ts` and `workspace-write-authorization.test.ts`
 * (A2-P15). Both are done now.
 *
 * FAILURE INJECTION IS AT THE DATABASE, NOT IN THE CODE. Every probe below
 * arms a `BEFORE INSERT` trigger that raises inside PostgreSQL, so the probe
 * is coupled to the transaction boundary and not to any function name,
 * spy-able export or call order. A refactor that keeps the guarantee keeps
 * these green; one that quietly reopens the hole cannot.
 *
 * A2-P8 and A2-P24, which ran the same two injections (a BEFORE INSERT
 * failure, and a seed-READ failure) against the still-mounted plugin's own
 * `/organization/create` route, are gone along with the plugin (S10, issue
 * #6). A2-P24's read-path scenario has no native equivalent to preserve:
 * `create-workspace.ts` (read in full before this file was touched) has no
 * conditional read step inside its transaction at all -- every insert is
 * unconditional, so every native failure mode is an INSERT failing, already
 * covered by A2-P6/A2-P7/A2-P9/A2-P10 below.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getConfiguredAgentOrigin } from "../../apps/api/src/auth";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resetTestDatabase } from "./helpers/database";
import { signUpUser } from "./helpers/organization-http";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

const FAIL_FUNCTION = "td_probe_fail_insert";

/** Raise inside PostgreSQL on every INSERT into `table`. */
async function armInsertFailure(table: string) {
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION ${FAIL_FUNCTION}() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'A2 probe: injected % insert failure', TG_TABLE_NAME;
      END;
      $$ LANGUAGE plpgsql;
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER ${FAIL_FUNCTION}_${table}
      BEFORE INSERT ON "${table}"
      FOR EACH ROW EXECUTE FUNCTION ${FAIL_FUNCTION}();
    `),
  );
}

async function disarmInsertFailure(table: string) {
  await db.execute(
    sql.raw(`DROP TRIGGER IF EXISTS ${FAIL_FUNCTION}_${table} ON "${table}"`),
  );
}

async function snapshotAllTableCounts(): Promise<Record<string, number>> {
  const tables = await db.execute<{ table_name: string }>(sql`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);

  const counts: Record<string, number> = {};
  for (const { table_name: tableName } of tables.rows) {
    // session_write rows (#1323) are charged outside the request transaction on purpose.
    const filter =
      tableName === "request_rate_limit_counter"
        ? " WHERE bucket <> 'session_write'"
        : "";
    const result = await db.execute<{ count: string }>(
      sql.raw(`SELECT count(*) AS count FROM "${tableName}"${filter}`),
    );
    counts[tableName] = Number(result.rows[0]?.count ?? 0);
  }
  return counts;
}

async function warmCsrfSeed(
  app: ReturnType<typeof createApp>["app"],
  cookie: string,
) {
  const response = await app.request("/api/me/csrf-token", {
    headers: { cookie, origin: getConfiguredAgentOrigin() },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const [seed] = await db
    .select({ identifier: schema.verificationTable.identifier })
    .from(schema.verificationTable);
  expect(seed?.identifier).toMatch(/^taskdesk:csrf-issue:/u);
  expect(await db.select().from(schema.verificationTable)).toHaveLength(1);
}

const armedTables = new Set<string>();
async function arm(table: string) {
  armedTables.add(table);
  await armInsertFailure(table);
}

beforeEach(async () => {
  await resetTestDatabase();
});

afterEach(async () => {
  for (const table of armedTables) {
    await disarmInsertFailure(table);
  }
  armedTables.clear();
});

describe("S4 native create is atomic with its default-role seed (A2-P6, A2-P7, A2-P9, A2-P10)", () => {
  it("A2-P6 rolls the ENTIRE creation back when default-role seeding fails — no workspace, member, team, team_member or session state survives", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);
    await warmCsrfSeed(app, owner.cookie);

    const [sessionBefore] = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, owner.user.id));
    const creatingSessionId = sessionBefore?.id;
    if (!creatingSessionId) throw new Error("expected one creating session");
    expect(sessionBefore?.activeOrganizationId).toBeNull();
    expect(sessionBefore?.activeTeamId).toBeNull();

    const before = await snapshotAllTableCounts();
    expect(Object.keys(before).length).toBeGreaterThanOrEqual(29);

    await arm("workspace_role");

    const created = await createWorkspaceNative(app, owner.cookie, {
      name: "Doomed Workspace",
    });

    // The caller must be told. A 2xx here would be the exact bug: a
    // "successful" workspace with no authorization rows behind it.
    expect(created.status).toBeGreaterThanOrEqual(500);

    // Not one row anywhere — whole-database enumeration, the same method
    // §2.5 used to close the create contract at NINE.
    const after = await snapshotAllTableCounts();
    expect(after).toEqual(before);

    // Named explicitly as well as by row count, so a failure reads clearly.
    expect(await db.select().from(schema.workspaceTable)).toHaveLength(0);
    expect(await db.select().from(schema.workspaceUserTable)).toHaveLength(0);
    expect(await db.select().from(schema.workspaceRoleTable)).toHaveLength(0);
    expect(await db.select().from(schema.teamTable)).toHaveLength(0);
    expect(await db.select().from(schema.teamMemberTable)).toHaveLength(0);

    // Effects 7 and 8 must roll back with everything else: a session left
    // pointing at a workspace that does not exist is exactly the partial
    // state this batch exists to make impossible.
    const [sessionAfter] = await db
      .select()
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.id, creatingSessionId));
    expect(sessionAfter?.activeOrganizationId).toBeNull();
    expect(sessionAfter?.activeTeamId).toBeNull();

    // Effect 4 must not fire on a rolled-back create, so effect 9 cannot
    // either: no notification about a workspace nobody can reach.
    expect(await db.select().from(schema.outboxTable)).toHaveLength(0);
    expect(await db.select().from(schema.notificationTable)).toHaveLength(0);
  });

  it("A2-P7 rolls back just as completely when the default TEAM insert fails, not only the role seed", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);
    await warmCsrfSeed(app, owner.cookie);
    const before = await snapshotAllTableCounts();

    await arm("team");

    const created = await createWorkspaceNative(app, owner.cookie, {
      name: "Doomed By Team",
    });
    expect(created.status).toBeGreaterThanOrEqual(500);

    expect(await snapshotAllTableCounts()).toEqual(before);
    expect(await db.select().from(schema.outboxTable)).toHaveLength(0);
    expect(await db.select().from(schema.notificationTable)).toHaveLength(0);
  });

  it("A2-P9 a retry after the failure clears produces exactly ONE complete workspace, with no duplicated or leftover partial state", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);

    await arm("workspace_role");
    const failed = await createWorkspaceNative(app, owner.cookie, {
      name: "Retry Me",
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);

    await disarmInsertFailure("workspace_role");
    armedTables.delete("workspace_role");

    const retried = await createWorkspaceNative(app, owner.cookie, {
      name: "Retry Me",
    });
    expect(retried.status).toBe(200);
    const workspace = (await retried.json()) as { id: string };

    // Exactly one workspace: the failed attempt left no half-built row for
    // the retry to collide with or to duplicate.
    const workspaces = await db.select().from(schema.workspaceTable);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.id).toBe(workspace.id);

    expect(await db.select().from(schema.workspaceUserTable)).toHaveLength(1);
    expect(await db.select().from(schema.teamTable)).toHaveLength(1);
    expect(await db.select().from(schema.teamMemberTable)).toHaveLength(1);

    const roleRows = await db
      .select()
      .from(schema.workspaceRoleTable)
      .where(eq(schema.workspaceRoleTable.workspaceId, workspace.id));
    expect(roleRows).toHaveLength(3);
    expect(new Set(roleRows.map((r) => r.role))).toEqual(
      new Set(["viewer", "member", "admin"]),
    );

    // Exactly one event and one notification — the rolled-back attempt
    // published nothing, so the retry cannot double-notify.
    const outbox = await db.select().from(schema.outboxTable);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.workspaceId).toBe(workspace.id);
    const notifications = await db.select().from(schema.notificationTable);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.kind).toBe("workspace.created");
    expect(notifications[0]?.resourceId).toBe(workspace.id);
  });

  it("A2-P10 every successful native create has all three required role rows — swept across repeated creates", async () => {
    // The positive form of the guarantee: there is no observable window in
    // which a natively created workspace exists without its role rows, so
    // "missing default rows" stops being a legitimate steady state (#66).
    const { app } = createApp();
    const owner = await signUpUser(app);

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await createWorkspaceNative(app, owner.cookie, {
        name: `Swept ${i}`,
      });
      expect(created.status).toBe(200);
      ids.push(((await created.json()) as { id: string }).id);
    }

    for (const id of ids) {
      const roleRows = await db
        .select()
        .from(schema.workspaceRoleTable)
        .where(eq(schema.workspaceRoleTable.workspaceId, id));
      expect(new Set(roleRows.map((r) => r.role))).toEqual(
        new Set(["viewer", "member", "admin"]),
      );
    }

    const workspaces = await db.select().from(schema.workspaceTable);
    expect(workspaces).toHaveLength(5);
  });
});
