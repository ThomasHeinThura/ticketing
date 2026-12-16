import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILT_IN_ROLES, expandCapabilities } from "@taskdesk/permissions";
import { describe, expect, it } from "vitest";
import { LEGACY_PAIR_CAPABILITY } from "../../../apps/api/src/permissions/legacy-statements";
import { WORKSPACE_BUILT_IN_ROLE_KEYS } from "../../../apps/api/src/workspace/built-in-roles.repository";

/**
 * Migration 0145 stores the six workspace built-ins as literals. This pins them to the compiled
 * data, so a change to `BUILT_IN_ROLES` or to the legacy translation table cannot silently
 * diverge from what the migration seeded.
 */
const sql = readFileSync(
  resolve(
    import.meta.dirname,
    "../../../apps/api/drizzle/0145_canonical_workspace_roles.sql",
  ),
  "utf8",
);

/**
 * Capabilities the compiled lists gained after 0145, with the later migration that adds each one
 * to the existing system rows (seeded rows are never overwritten at boot). 0145's literals are
 * compared without them, and the second test pins every backfill to the compiled lists.
 */
const ADDED_AFTER_0145: Record<string, string> = {
  "organisation:manage": "0236_organisation_created_by_workspace.sql",
  "project:self_assign_lead": "0250_project_self_assign_lead.sql",
};

describe("migration 0145 literals", () => {
  const builtinBlock = sql.slice(
    sql.indexOf("INSERT INTO m0145_builtin"),
    sql.indexOf("CREATE TEMP TABLE m0145_pair_cap"),
  );

  it("seeds exactly the six workspace-scope built-ins with their compiled capabilities, rank and editability", () => {
    const rows = [
      ...builtinBlock.matchAll(
        /\('(\w+)', '[^']*', '[^']*', (\d+), '(\[[^']*\])'::jsonb, (true|false)\)/g,
      ),
    ];
    expect(rows.map((row) => row[1]).sort()).toEqual(
      [...WORKSPACE_BUILT_IN_ROLE_KEYS].sort(),
    );
    for (const [, key, rank, capabilities, editable] of rows) {
      const compiled = BUILT_IN_ROLES[key as keyof typeof BUILT_IN_ROLES];
      expect(Number(rank), key).toBe(compiled.rank);
      expect(JSON.parse(capabilities as string), key).toEqual(
        [...compiled.capabilities]
          .filter((name) => !(name in ADDED_AFTER_0145))
          .sort(),
      );
      expect(editable === "true", key).toBe(compiled.isEditable);
    }
  });

  it.each(Object.entries(ADDED_AFTER_0145))(
    "backfills %s into exactly the workspace built-ins that hold it (%s)",
    (capability, file) => {
      const migration = readFileSync(
        resolve(import.meta.dirname, "../../../apps/api/drizzle", file),
        "utf8",
      );
      expect(migration).toContain(`'["${capability}"]'::jsonb`);
      const keys = /"key" IN \(([^)]*)\)/.exec(migration)?.[1] ?? "";
      const backfilled = [...keys.matchAll(/'(\w+)'/g)]
        .map((match) => match[1])
        .sort();
      const holders = WORKSPACE_BUILT_IN_ROLE_KEYS.filter((key) =>
        (BUILT_IN_ROLES[key].capabilities as readonly string[]).includes(
          capability,
        ),
      ).sort();
      expect(backfilled).toEqual(holders);
    },
  );

  it("pins the 0250 JSONB containment literals to the pre-0250 compiled lists", () => {
    const migration = readFileSync(
      resolve(
        import.meta.dirname,
        "../../../apps/api/drizzle/0250_project_self_assign_lead.sql",
      ),
      "utf8",
    );
    const literals = [...migration.matchAll(/'(\[[^']*\])'::jsonb/g)]
      .map((match) => JSON.parse(match[1] as string) as string[])
      .filter((list) => list.length > 1);
    expect(literals).toHaveLength(4);
    const [adminDeclared, adminExpanded, managerDeclared, managerExpanded] =
      literals as [string[], string[], string[], string[]];
    const at0250 = (capabilities: readonly string[]) =>
      capabilities.filter((name) => name !== "project:self_assign_lead").sort();
    for (const [key, declared, expanded] of [
      ["admin", adminDeclared, adminExpanded],
      ["manager", managerDeclared, managerExpanded],
    ] as const) {
      const compiled = BUILT_IN_ROLES[key];
      expect(declared, `${key} declared`).toEqual(
        at0250(compiled.capabilities),
      );
      expect(expanded, `${key} expanded`).toEqual(
        at0250([
          ...expandCapabilities(compiled.capabilities, { tier: "workspace" }),
        ]),
      );
    }
  });

  it("carries the same pair-to-capability table as the application", () => {
    const block = sql.slice(
      sql.indexOf("INSERT INTO m0145_pair_cap"),
      sql.indexOf("CREATE TEMP TABLE m0145_default_pair"),
    );
    const pairs = Object.fromEntries(
      [...block.matchAll(/\('([\w:]+)', '([\w:]+)'\)/g)].map((row) => [
        row[1],
        row[2],
      ]),
    );
    expect(pairs).toEqual(LEGACY_PAIR_CAPABILITY);
  });
});
