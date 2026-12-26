import { createId } from "@paralleldrive/cuid2";
import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const userTable = pgTable("user", {
  id: text("id")
    .$defaultFn(() => createId())
    .primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified")
    .$defaultFn(() => false)
    .default(false)
    .notNull(),
  image: text("image"),
  locale: text("locale"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  isAnonymous: boolean("is_anonymous").default(false),
  role: text("role"),
  twoFactorEnabled: boolean("two_factor_enabled").default(false),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires", { mode: "date" }),
});

export const sessionTable = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    // Set by the host-selected Better Auth instance at issuance; nullable only so
    // pre-migration sessions fail closed until the user signs in again.
    portal: text("portal", { enum: ["agent", "customer"] }),
    activeOrganizationId: text("active_organization_id"),
    activeTeamId: text("active_team_id"),
    impersonatedBy: text("impersonated_by"),
    identityConnectionId: text("identity_connection_id").references(
      () => identityConnectionTable.id,
      { onDelete: "cascade", onUpdate: "cascade" },
    ),
  },
  (table) => [
    index("session_userId_idx").on(table.userId),
    check(
      "session_portal_allowed",
      sql.raw(
        "(portal IS NULL) OR (portal = ANY (ARRAY['agent'::text, 'customer'::text]))",
      ),
    ),
  ],
);

export const accountTable = pgTable(
  "account",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      mode: "date",
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      mode: "date",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const userAvatarTable = pgTable(
  "user_avatar",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    userId: text("user_id")
      .notNull()
      .unique("user_avatar_user_id_unique")
      .references(() => userTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("user_avatar_userId_idx").on(table.userId)],
);

export const instanceBrandingLogoTable = pgTable(
  "instance_branding_logo",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    singletonKey: text("singleton_key")
      .default("singleton")
      .notNull()
      .unique("instance_branding_logo_singleton_key_unique"),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    data: bytea("data").notNull(),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "instance_branding_logo_singleton_key_check",
      sql`${table.singletonKey} = 'singleton'`,
    ),
    check(
      "instance_branding_logo_mime_type_check",
      sql`${table.mimeType} IN ('image/png', 'image/jpeg', 'image/webp')`,
    ),
    check(
      "instance_branding_logo_size_check",
      sql`${table.size} > 0 AND ${table.size} <= 524288`,
    ),
  ],
);

export const verificationTable = pgTable(
  "verification",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

// Better Auth's installed `twoFactor` plugin schema. Secret and backup-code fields
// are never returned by auth APIs; the plugin encrypts their values at rest.
export const twoFactorTable = pgTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { mode: "date" }),
  },
  (table) => [
    index("two_factor_secret_idx").on(table.secret),
    index("two_factor_user_id_idx").on(table.userId),
    uniqueIndex("two_factor_user_id_unique").on(table.userId),
    check(
      "two_factor_failed_count_nonnegative",
      sql.raw("failed_verification_count >= 0"),
    ),
  ],
);

function serviceCalendarWorkspaceColumn(): AnyPgColumn {
  return serviceCalendarTable.workspaceId;
}
function serviceCalendarIdColumn(): AnyPgColumn {
  return serviceCalendarTable.id;
}
function slaPolicyWorkspaceColumn(): AnyPgColumn {
  return slaPolicyTable.workspaceId;
}
function slaPolicyIdColumn(): AnyPgColumn {
  return slaPolicyTable.id;
}
function slaPolicyVersionWorkspaceColumn(): AnyPgColumn {
  return slaPolicyVersionTable.workspaceId;
}
function slaPolicyVersionPolicyIdColumn(): AnyPgColumn {
  return slaPolicyVersionTable.policyId;
}
function slaPolicyVersionIdColumn(): AnyPgColumn {
  return slaPolicyVersionTable.id;
}

export const workspaceTable = pgTable(
  "workspace",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // #192: every workspace is scoped to exactly one organisation -- decision log
    // 2026-09-22 "#192's tenant-attribution decision: Option A+D". NOT NULL, backfilled by
    // this migration's own SQL to the single internal organisation the boot seed guarantees
    // (`apps/api/src/utils/seed-internal-organisation.ts`) -- every workspace this codebase
    // could have created before this column existed was, in effect, internal (there is no
    // route today that creates a workspace for any other organisation), so backfilling every
    // existing row to that one organisation is not a guess, it is what was already true.
    // `references(() => organisationTable.id)` is a forward reference (organisationTable is
    // declared later in this file) -- safe because Drizzle only invokes this callback lazily,
    // after the whole module has finished evaluating.
    //
    // `ON DELETE RESTRICT`, not CASCADE: this codebase has no organisation-delete route yet
    // (organisation.deleted_at/purge_after exist since PR #179 but nothing sets or purges
    // them -- decision log 2026-09-17 "#187's fix is project-only soft-delete..."), so this
    // never fires today. RESTRICT is the conservative default until a real purge job (#198)
    // deliberately decides whether deleting an organisation should cascade through every
    // workspace it owns (and, transitively, every project/work_item beneath it) -- matching
    // this schema's general "a referenced entity in active use cannot vanish out from under
    // its dependents" pattern rather than silently wiring a new mass-cascade path as a side
    // effect of this migration. `ON UPDATE CASCADE`: `organisation.id` is an immutable
    // primary key with no update route, the same as every other single-column `*_id ->
    // *.id` reference in this file that already uses `onUpdate: "cascade"` safely -- #191's
    // O1 lesson is specifically about a composite FK whose referenced column set includes a
    // *mutable, non-PK* column, which does not apply here.
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    logo: text("logo"),
    metadata: text("metadata"),
    description: text("description"),
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    purgeAfter: timestamp("purge_after", { mode: "date" }),
    defaultSlaPolicyId: text("default_sla_policy_id"),
    defaultServiceCalendarId: text("default_service_calendar_id"),
    projectSettingsVersion: integer("project_settings_version")
      .notNull()
      .default(1),
    // TC-4 (0149): days back a member may log time without `time_entry:log_backdated`. CHECK 0..3650
    // is NOT VALID in the migration (populated table).
    timeEntryBackdateLimitDays: integer("time_entry_backdate_limit_days")
      .notNull()
      .default(30),
    // KB-4 (0150): an author submits, a reviewer publishes. Off by default.
    kbReviewStepEnabled: boolean("kb_review_step_enabled")
      .default(false)
      .notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull(),
    // Set once the free-form "General" request type was seeded here, so an admin's deletion sticks.
    generalRequestTypeSeededAt: timestamp("general_request_type_seeded_at", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "workspace_time_entry_backdate_limit_days_check",
      sql.raw(
        '"time_entry_backdate_limit_days" >= 0 AND "time_entry_backdate_limit_days" <= 3650',
      ),
    ),
    check(
      "workspace_project_settings_version_positive",
      sql`${table.projectSettingsVersion} > 0`,
    ),
    foreignKey({
      name: "workspace_default_service_calendar_workspace_fk",
      columns: [table.id, table.defaultServiceCalendarId],
      foreignColumns: [
        serviceCalendarWorkspaceColumn(),
        serviceCalendarIdColumn(),
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "workspace_default_sla_policy_workspace_fk",
      columns: [table.id, table.defaultSlaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
  ],
);

export const workspaceUserTable = pgTable(
  "workspace_member",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
      }),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, {
        onDelete: "cascade",
      }),
    role: text("role").default("member").notNull(),
    joinedAt: timestamp("joined_at", { mode: "date" }).notNull(),
  },
  (table) => [
    index("workspace_member_workspaceId_idx").on(table.workspaceId),
    index("workspace_member_userId_idx").on(table.userId),
    check(
      "workspace_member_role_single_value",
      sql.raw(
        "(POSITION((','::text) IN (role)) = 0) AND (role = btrim(role, ((((((((((((((((((((' \t\n\r\f'::text || chr(11)) || chr(160)) || chr(5760)) || chr(8192)) || chr(8193)) || chr(8194)) || chr(8195)) || chr(8196)) || chr(8197)) || chr(8198)) || chr(8199)) || chr(8200)) || chr(8201)) || chr(8202)) || chr(8232)) || chr(8233)) || chr(8239)) || chr(8287)) || chr(12288)) || chr(65279)))) AND (btrim(role, ((((((((((((((((((((' \t\n\r\f'::text || chr(11)) || chr(160)) || chr(5760)) || chr(8192)) || chr(8193)) || chr(8194)) || chr(8195)) || chr(8196)) || chr(8197)) || chr(8198)) || chr(8199)) || chr(8200)) || chr(8201)) || chr(8202)) || chr(8232)) || chr(8233)) || chr(8239)) || chr(8287)) || chr(12288)) || chr(65279))) <> ''::text)",
      ),
    ),
  ],
);

export const teamTable = pgTable(
  "team",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, { onDelete: "cascade" }),
    isCab: boolean("is_cab").notNull().default(false),
    // TM-3 / data-model.md `team`: working days per week, read by the capacity report. Null = not set.
    capacityDaysPerWeek: numeric("capacity_days_per_week", {
      precision: 3,
      scale: 1,
    }),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").$onUpdate(
      () => /* @__PURE__ */ new Date(),
    ),
  },
  (table) => [
    index("team_workspaceId_idx").on(table.workspaceId),
    // Parent key for tenant-composite foreign keys (0119: saved_view.shared_with_team_id).
    unique("team_workspace_id_id_unique").on(table.workspaceId, table.id),
    // TM-5: at most one CAB team per workspace; a concurrent second designation gets 409 (0138).
    uniqueIndex("team_workspace_cab_unique")
      .on(table.workspaceId)
      .where(sql.raw("is_cab")),
    check(
      "team_capacity_days_per_week_range",
      sql.raw(
        "(capacity_days_per_week IS NULL) OR ((capacity_days_per_week >= (0)::numeric) AND (capacity_days_per_week <= (7)::numeric))",
      ),
    ),
  ],
);

export const teamMemberTable = pgTable(
  "team_member",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teamTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    // TM-3: a lead may add and remove members of this team (data-model.md `team_member.is_lead`).
    isLead: boolean("is_lead").notNull().default(false),
    // data-model.md `team_member.allocation_pct`: share of this person's time given to the team.
    allocationPct: integer("allocation_pct"),
    createdAt: timestamp("created_at"),
  },
  (table) => [
    index("teamMember_teamId_idx").on(table.teamId),
    index("teamMember_userId_idx").on(table.userId),
    // A person is on a team at most once (0138).
    uniqueIndex("team_member_team_user_unique").on(table.teamId, table.userId),
    check(
      "team_member_allocation_pct_range",
      sql.raw(
        "(allocation_pct IS NULL) OR ((allocation_pct >= 0) AND (allocation_pct <= 100))",
      ),
    ),
  ],
);

export const invitationTable = pgTable(
  "invitation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    teamId: text("team_id"),
    status: text("status").default("pending").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    // CP-20..CP-26 (0153, 0221): `staff` (every pre-existing row) or `customer`. A customer row names one
    // customer organisation and the `customer` role and carries a hash-only accept credential derived from
    // `id` + `generation` under a dedicated HKDF sub-key (D-N); resending increments `generation`.
    scope: text("scope").default("staff").notNull(),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      { onDelete: "cascade", onUpdate: "cascade" },
    ),
    credentialHash: text("credential_hash"),
    validatedProjectIds: jsonb("validated_project_ids").$type<string[]>(),
    generation: integer("generation").default(1).notNull(),
    lastSentAt: timestamp("last_sent_at", { mode: "date", withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { mode: "date", withTimezone: true }),
    acceptedPersonId: text("accepted_person_id").references(
      () => personTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
  },
  (table) => [
    index("invitation_workspaceId_idx").on(table.workspaceId),
    index("invitation_email_idx").on(table.email),
    index("invitation_inviterId_idx").on(table.inviterId),
    check(
      "invitation_scope_allowed",
      sql.raw("scope IN ('staff', 'customer')"),
    ),
    check("invitation_generation_positive", sql.raw("generation >= 1")),
    check(
      "invitation_scope_shape",
      sql.raw(
        "(scope = 'staff' AND organisation_id IS NULL AND credential_hash IS NULL) OR (scope = 'customer' AND organisation_id IS NOT NULL AND role = 'customer' AND team_id IS NULL)",
      ),
    ),
    uniqueIndex("invitation_credential_hash_unique")
      .on(table.credentialHash)
      .where(sql.raw("credential_hash IS NOT NULL")),
    index("invitation_organisation_idx")
      .on(table.organisationId)
      .where(sql.raw("organisation_id IS NOT NULL")),
    uniqueIndex("invitation_customer_pending_unique")
      .on(table.organisationId, sql.raw("lower(email)"))
      .where(sql.raw("scope = 'customer' AND status = 'pending'")),
  ],
);

export const workspaceRoleTable = pgTable(
  "workspace_role",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    role: text("role").notNull(),
    permission: text("permission").notNull(),
    // Issue #318 (security). `true` only for the rows `seed-default-workspace-roles.ts`'s
    // backfill and `create-workspace.ts`'s creation-time seed insert for the three default
    // role names (`viewer`/`member`/`admin`) — the only rows this codebase's own code ever
    // marks genuine. Every row `create-workspace-role.ts` inserts for an administrator's
    // custom role is `false` (the column default), including one that happens to share a
    // `BUILT_IN_ROLES` name such as `manager` or `lead` — before this column existed,
    // `require-workspace-capability.ts` and `resolve-identity.ts` granted the FULL built-in
    // capability set to any `workspace_member.role` string that merely matched a
    // `BUILT_IN_ROLES` key, with no way to tell a genuine seeded row from a custom one
    // (Opus review of PR #315, S2). `owner` is the one built-in name that never gets a row
    // at all (retrofit plan R5) — both resolvers special-case it rather than querying this
    // column. See `docs/01-architecture/rbac.md` § "Built-in roles and their capabilities".
    isSystem: boolean("is_system").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    // `workspace_role_workspaceId_idx` (plain index on workspace_id alone) was removed in
    // #135: migration 0051 (issue #118) added `UNIQUE (workspace_id, role)`, whose own
    // composite index already has workspace_id as the leading column, so the plain index was
    // redundant storage/maintenance cost with no query it uniquely served.
    index("workspace_role_role_idx").on(table.role),
    // Issue #251: tracks the constraint hand-written migration `0051` (issue #118) already
    // added to the live database (`ALTER TABLE ... ADD CONSTRAINT
    // workspace_role_workspace_id_role_unique UNIQUE (workspace_id, role)`), and that
    // `seedDefaultWorkspaceRoles`'s `onConflictDoNothing` target (issue #134) depends on.
    // Declaring it here brings it under `drizzle-kit check`'s schema-drift detection; the name
    // and columns must match `0051` exactly so `drizzle-kit generate` produces no new
    // migration.
    unique("workspace_role_workspace_id_role_unique").on(
      table.workspaceId,
      table.role,
    ),
  ],
);

export const projectTable = pgTable(
  "project",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      {
        onDelete: "restrict",
        onUpdate: "no action",
      },
    ),
    kind: text("kind").notNull().default("project"),
    health: text("health"),
    supportLevel: text("support_level"),
    serviceCalendarId: text("service_calendar_id"),
    // #261's mandatory Opus security review, F1 (decision log 2026-09-22 "#261's
    // mandatory Opus review F1: `project.slug` becomes globally unique"): this column
    // carries a real, instance-wide unique constraint (`project_slug_unique` below,
    // migration 0064), not merely a per-`(workspace_id, id)` one. Before that migration
    // this column had NO uniqueness of any kind, DB- or application-level, even though
    // `work_item.key` (`{project.slug}-{number}`) already assumed a globally unique slug
    // and carries its own global unique index on that assumption (`work_item.key`'s own
    // comment) -- two different workspaces could slug a project identically and
    // permanently collide on their first work-item key, reproduced live by the review.
    // `apps/api/src/project/schema.ts`'s `createProjectBody`/`updateProjectBody` reject a
    // duplicate slug with a clean 409 at the application layer too (see
    // `ProjectSlugTakenError` in `create-project.ts`) -- the DB constraint here is the
    // backstop, not the only gate.
    slug: text("slug").notNull(),
    icon: text("icon").default("Layout"),
    name: text("name").notNull(),
    description: text("description"),
    slaPolicyId: text("sla_policy_id"),
    slaPolicyMode: text("sla_policy_mode").notNull().default("inherit"),
    serviceCalendarMode: text("service_calendar_mode")
      .notNull()
      .default("inherit"),
    stateSetMode: text("state_set_mode").notNull().default("inherit"),
    projectSettingsVersion: integer("project_settings_version")
      .notNull()
      .default(1),
    // P1 PR-1 (projects-and-engagements.md): a project may have one parent, depth capped at
    // 4 (enforced by the ownership write path, `project/hierarchy.ts`, under a workspace
    // advisory lock -- no CHECK can see ancestors). The parent must live in the SAME
    // workspace: composite FK `project_workspace_parent_fk` below, `ON UPDATE NO ACTION`
    // (data-model.md O1: never CASCADE through a mutable composite key) and `ON DELETE
    // RESTRICT` (a parent is archived/soft-deleted, never row-deleted from under children).
    // Written ONLY by `PATCH /api/projects/{id}/ownership`, never by the general update.
    parentId: text("parent_id"),
    // TM-4: reach step 5 -- every active member of this team reaches the project. Reach only,
    // never a capability. Same-workspace composite FK `project_workspace_owner_team_fk` below
    // (`ON DELETE NO ACTION`: TM-7 refuses deleting an owning team, while a workspace deletion that
    // cascades to the team and its projects together still passes). Written ONLY by
    // `PATCH /api/projects/{id}/ownership`.
    ownerTeamId: text("owner_team_id"),
    // P1 PR-6: "exactly one project manager" -> person. Nullable (a project without one is
    // a composition WARNING, not a refusal). Active-roster membership is validated by the
    // write path; people are deactivated, never deleted, so RESTRICT mirrors
    // `work_item.assignee_id`.
    managerId: text("manager_id").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // P1 PR-10: calendar dates (no time-of-day); `end_date` optional. A project without a
    // start date is a composition WARNING.
    startDate: date("start_date", { mode: "string" }),
    endDate: date("end_date", { mode: "string" }),
    // P1 AS-11: applied to work items created with no assignee; must be an active person on
    // the roster when applied (an inactive default leaves the item unassigned, edge-case
    // table). Same FK shape as `request_type.default_assignee_id`.
    defaultAssigneeId: text("default_assignee_id").references(
      () => personTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    defaultCommentVisibility: text("default_comment_visibility")
      .$type<"public" | "internal">()
      .notNull()
      .default("internal"),
    // TC-3 (0149): the `billable` default for time logged on this project.
    defaultBillable: boolean("default_billable").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    // Decision log 2026-10-14 "A project's creator holds a project-lead membership": the
    // staff `person` who created the project, written by `createProjectRow` from now on.
    // NULL for every project created before this column (no record of the creator exists,
    // so no backfill), and set null again if the person row is ever erased. Same actor
    // convention as the other `created_by` columns (`person.id`, `ON DELETE SET NULL`).
    createdBy: text("created_by").references(() => personTable.id, {
      onDelete: "set null",
    }),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    // Durable restore fence, advanced by the database on archive/delete writes.
    archiveVersion: bigint("archive_version", { mode: "number" })
      .notNull()
      .default(0),
    organisationDeletionOperationId: text("organisation_deletion_operation_id"),
    // #187: soft delete. `deletedAt`/`purgeAfter` mirror `organisationTable`'s own pair
    // (PR #179) -- nullable, no default, set together by the delete route
    // (`purgeAfter` = delete time + 30 days, `docs/03-features/projects-and-engagements.md`
    // PR-16). Independent of `archivedAt`: archiving does not start this timer, and a
    // project need not be archived before it can be deleted. Nothing purges on
    // `purgeAfter` yet -- that job is #198, tracked separately, same as the still-unbuilt
    // purge for `organisationTable`'s columns.
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    purgeAfter: timestamp("purge_after", { mode: "date" }),
    lastTaskNumber: integer("last_task_number").notNull().default(0),
    position: integer("position").notNull().default(0),
    // 0213 (feature-contracts-p1 "Engagement structure"): the project summary shown on the
    // Overview. Free text, nullable. `statusNoteAt` is stamped by the server whenever
    // `statusNote` changes (PATCH /api/project/{id}/summary), never by a client.
    objective: text("objective"),
    inScope: text("in_scope"),
    outOfScope: text("out_of_scope"),
    successCriteria: text("success_criteria"),
    statusNote: text("status_note"),
    statusNoteAt: timestamp("status_note_at", {
      mode: "date",
      withTimezone: true,
    }),
    // 0213, decision D1 (product decision, 31 Oct 2026): lifecycle status, information only. It does not
    // archive, freeze or hide the project; `archived_at`/`deleted_at` keep those meanings.
    status: text("status").notNull().default("active"),
  },
  (table) => [
    check(
      "project_status_allowed",
      sql.raw(
        "status = ANY (ARRAY['planning'::text, 'active'::text, 'on_hold'::text, 'closed'::text])",
      ),
    ),
    check(
      "project_sla_policy_mode_allowed",
      sql`${table.slaPolicyMode} IN ('inherit', 'override')`,
    ),
    check(
      "project_service_calendar_mode_allowed",
      sql`${table.serviceCalendarMode} IN ('inherit', 'override')`,
    ),
    check(
      "project_state_set_mode_allowed",
      sql`${table.stateSetMode} IN ('inherit', 'override')`,
    ),
    check(
      "project_settings_version_positive",
      sql`${table.projectSettingsVersion} > 0`,
    ),
    check(
      "project_archive_version_safe",
      sql.raw("archive_version >= 0 AND archive_version <= 9007199254740991"),
    ),
    unique("project_workspace_id_id_unique").on(table.workspaceId, table.id),
    foreignKey({
      name: "project_workspace_service_calendar_fk",
      columns: [table.workspaceId, table.serviceCalendarId],
      foreignColumns: [
        serviceCalendarTable.workspaceId,
        serviceCalendarTable.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_workspace_sla_policy_fk",
      columns: [table.workspaceId, table.slaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_workspace_parent_fk",
      columns: [table.workspaceId, table.parentId],
      foreignColumns: [table.workspaceId, table.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    index("project_workspace_parent_idx").on(table.workspaceId, table.parentId),
    foreignKey({
      name: "project_workspace_owner_team_fk",
      columns: [table.workspaceId, table.ownerTeamId],
      foreignColumns: [teamTable.workspaceId, teamTable.id],
    })
      .onDelete("no action")
      .onUpdate("no action"),
    index("project_owner_team_idx")
      .on(table.ownerTeamId)
      .where(sql.raw('"project"."owner_team_id" IS NOT NULL')),
    check(
      "project_parent_not_self",
      sql.raw("(parent_id IS NULL) OR (parent_id <> id)"),
    ),
    check(
      "project_dates_ordered",
      sql.raw(
        "(start_date IS NULL) OR (end_date IS NULL) OR (end_date >= start_date)",
      ),
    ),
    index("project_organisation_id_idx").on(table.organisationId),
    index("project_workspace_service_calendar_idx").on(
      table.workspaceId,
      table.serviceCalendarId,
    ),
    check(
      "project_default_comment_visibility_allowed",
      sql.raw(
        "default_comment_visibility = ANY (ARRAY['public'::text, 'internal'::text])",
      ),
    ),
    check(
      "project_kind_allowed",
      sql.raw("kind = ANY (ARRAY['project'::text, 'managed_service'::text])"),
    ),
    check(
      "project_health_allowed",
      sql.raw(
        "(health IS NULL) OR (health = ANY (ARRAY['red'::text, 'amber'::text, 'green'::text]))",
      ),
    ),
    check(
      "project_support_level_allowed",
      sql.raw(
        "(support_level IS NULL) OR (support_level = ANY (ARRAY['L1'::text, 'L2'::text, 'L3'::text]))",
      ),
    ),
    check(
      "project_managed_service_complete",
      sql.raw(
        "(kind <> 'managed_service'::text) OR ((support_level IS NOT NULL) AND ((service_calendar_id IS NOT NULL) OR (service_calendar_mode = 'inherit')))",
      ),
    ),
    // #261 F1: instance-wide, not scoped to workspace -- see the `slug` column's own
    // comment above for why. Migration 0064 resolves any pre-existing collision by
    // deterministically suffixing the later-created duplicate(s) before adding this.
    unique("project_slug_unique").on(table.slug),
    index("project_workspaceId_position_idx").on(
      table.workspaceId,
      table.position,
    ),
  ],
);

export const instancePluginConfigTable = pgTable(
  "instance_plugin_config",
  {
    id: text("id").primaryKey(),
    pluginId: text("plugin_id").notNull(),
    instanceKey: text("instance_key").notNull(),
    displayName: text("display_name").notNull(),
    enabled: boolean("enabled").notNull(),
    config: jsonb("config").notNull(),
    secrets: bytea("secrets"),
    scope: text("scope").notNull(),
    workspaceId: text("workspace_id").references(() => workspaceTable.id, {
      onDelete: "cascade",
    }),
    portalScope: text("portal_scope"),
    configVersion: integer("config_version").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
  },
  (table) => [
    unique("instance_plugin_config_instance_unique").on(
      table.pluginId,
      table.instanceKey,
    ),
    check(
      "instance_plugin_config_scope_check",
      sql.raw("scope = ANY (ARRAY['instance'::text, 'workspace'::text])"),
    ),
    check(
      "instance_plugin_config_workspace_scope_check",
      sql.raw(
        "((scope = 'instance'::text) AND (workspace_id IS NULL)) OR ((scope = 'workspace'::text) AND (workspace_id IS NOT NULL))",
      ),
    ),
    check(
      "instance_plugin_config_portal_scope_check",
      sql.raw(
        "(portal_scope IS NULL) OR (portal_scope = ANY (ARRAY['agent'::text, 'customer'::text, 'both'::text]))",
      ),
    ),
    check(
      "instance_plugin_config_auth_portal_scope_required",
      sql.raw("(plugin_id !~~ 'auth.%'::text) OR (portal_scope IS NOT NULL)"),
    ),
    check(
      "instance_plugin_config_non_auth_portal_scope_null",
      sql.raw("(plugin_id ~~ 'auth.%'::text) OR (portal_scope IS NULL)"),
    ),
    check(
      "instance_plugin_config_version_positive",
      sql.raw("config_version > 0"),
    ),
    index("instance_plugin_config_auth_version_idx")
      .on(table.configVersion)
      .where(sql.raw("(plugin_id ~~ 'auth.%'::text)")),
  ],
);

// Feature flags are persisted at each inheritance level. The closed key set and
// built-in defaults live in packages/permissions/src/features.ts; SQL checks repeat
// that same closed enum so invalid stored values fail at the database boundary.
export const instanceFeatureFlagTable = pgTable(
  "instance_feature_flag",
  {
    featureKey: text("feature_key").primaryKey(),
    enabled: boolean("enabled").notNull(),
    locked: boolean("locked").notNull().default(false),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (_table) => [
    check(
      "instance_feature_flag_key_check",
      sql.raw(
        "feature_key = ANY (ARRAY['feature.cycles'::text, 'feature.modules'::text, 'feature.estimates'::text, 'feature.intake'::text, 'feature.sla'::text, 'feature.approvals'::text, 'feature.time_tracking'::text, 'feature.cost_tracking'::text, 'feature.knowledge_base'::text, 'feature.service_catalogue'::text, 'feature.customer_portal'::text, 'feature.reports'::text, 'feature.automations'::text, 'feature.timeline'::text, 'feature.calendar'::text, 'feature.pages'::text, 'feature.mcp'::text, 'feature.scim'::text, 'feature.import'::text, 'feature.public_boards'::text, 'feature.dev_links'::text, 'feature.security_confirmation'::text])",
      ),
    ),
    check("instance_feature_flag_version_positive", sql.raw("version > 0")),
  ],
);

export const workspaceFeatureFlagTable = pgTable(
  "workspace_feature_flag",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, { onDelete: "cascade" }),
    featureKey: text("feature_key").notNull(),
    enabled: boolean("enabled").notNull(),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.featureKey] }),
    check(
      "workspace_feature_flag_key_check",
      sql.raw(
        "feature_key = ANY (ARRAY['feature.cycles'::text, 'feature.modules'::text, 'feature.estimates'::text, 'feature.intake'::text, 'feature.sla'::text, 'feature.approvals'::text, 'feature.time_tracking'::text, 'feature.cost_tracking'::text, 'feature.knowledge_base'::text, 'feature.service_catalogue'::text, 'feature.customer_portal'::text, 'feature.reports'::text, 'feature.automations'::text, 'feature.timeline'::text, 'feature.calendar'::text, 'feature.pages'::text, 'feature.mcp'::text, 'feature.scim'::text, 'feature.import'::text, 'feature.public_boards'::text, 'feature.dev_links'::text, 'feature.security_confirmation'::text])",
      ),
    ),
    check("workspace_feature_flag_version_positive", sql.raw("version > 0")),
  ],
);

export const projectFeatureFlagTable = pgTable(
  "project_feature_flag",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, { onDelete: "cascade" }),
    featureKey: text("feature_key").notNull(),
    enabled: boolean("enabled").notNull(),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.featureKey] }),
    check(
      "project_feature_flag_key_check",
      sql.raw(
        "feature_key = ANY (ARRAY['feature.cycles'::text, 'feature.modules'::text, 'feature.estimates'::text, 'feature.intake'::text, 'feature.sla'::text, 'feature.approvals'::text, 'feature.time_tracking'::text, 'feature.cost_tracking'::text, 'feature.knowledge_base'::text, 'feature.service_catalogue'::text, 'feature.customer_portal'::text, 'feature.reports'::text, 'feature.automations'::text, 'feature.timeline'::text, 'feature.calendar'::text, 'feature.pages'::text, 'feature.mcp'::text, 'feature.scim'::text, 'feature.import'::text, 'feature.public_boards'::text, 'feature.dev_links'::text, 'feature.security_confirmation'::text])",
      ),
    ),
    check("project_feature_flag_version_positive", sql.raw("version > 0")),
  ],
);

// #261 F1's Opus delta-confirmation review (D1, 2026-09-22): `project_slug_unique` above
// only constrains the set of slugs held by rows CURRENTLY in `project`. `work_item.key`
// (`{project.slug}-{number}`) is generated from `project.slug` but claimed permanently in
// `work_item_key_claim`, which -- by explicit, deliberate design (that table's own comment)
// -- NEVER releases a claim, even after the work item or its project is gone. So a slug
// that is merely unique among LIVE rows can still be freed (by renaming the project that
// holds it, or by hard-deleting its workspace, which cascades the project away with no FK
// stopping it) and handed to an unrelated later tenant, who then collides on a key range
// the first slug-holder already burned -- the exact cross-tenant permanent DoS D1
// reproduced twice, by both release paths, against the fix that added only the
// live-uniqueness constraint.
//
// THE FIX: a permanent claim registry for `project.slug`, mirroring `work_item_key_claim`'s
// own lifetime semantics EXACTLY -- once a slug is claimed here, by ANY project, it is
// claimed forever, independent of whether that project is later renamed away from it,
// soft-deleted, or hard-deleted via its workspace. This makes the generator namespace
// (`project.slug`) exactly as durable as the namespace it feeds (`work_item_key_claim.key`),
// closing both release paths with one mechanism -- neither depends on any row's current
// state.
//
// `project_id` here is deliberately NOT a foreign key, for the identical reason
// `work_item_key_claim.work_item_id` is not one (see that table's own comment): a real FK
// to `project.id` would need `ON DELETE CASCADE` (which would silently free the slug the
// instant its project is hard-deleted -- exactly what this table exists to prevent) or
// `ON DELETE RESTRICT` (which would make a workspace's cascade-delete of its own projects
// fail outright, a behaviour change to a P0-deliberate hard-delete path this migration does
// not own). So: no FK. `project_id` is populated once at claim time and is not load-bearing
// after that -- the uniqueness guarantee is `slug`'s PRIMARY KEY, not this column.
//
// POPULATED AT THE APPLICATION LAYER, not by a trigger (unlike `work_item_key_claim`,
// which needs one because `work_item` has no single, small set of writers). `project` has
// exactly two: `create-project.ts` (claims the new slug in the same transaction as the
// project insert) and `update-project.ts` (claims the NEW slug on rename, in the same
// transaction as the update -- the OLD slug is never released, by design: see this table's
// own "claimed forever" rule above). Both check this table before writing, for a clean 409
// (`ProjectSlugTakenError`) rather than a raw constraint violation; the PRIMARY KEY here is
// the backstop for the race between that check and the write, same idiom as
// `project_slug_unique` itself.
export const projectSlugClaimTable = pgTable("project_slug_claim", {
  slug: text("slug").primaryKey(),
  projectId: text("project_id").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
});

export const columnTable = pgTable(
  "column",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    position: integer("position").notNull().default(0),
    icon: text("icon"),
    color: text("color"),
    isFinal: boolean("is_final").default(false).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("column_projectId_idx").on(table.projectId)],
);

// ── Issue #25's bounded slice: milestone, prerequisite, stakeholder, document_link ──────
// (`docs/03-features/projects-and-engagements.md`, `docs/01-architecture/data-model.md`
// §3). Purely additive project sub-resources -- each carries only `project_id` plus the
// exact columns data-model.md §3 names, and nothing in the existing project surface
// references any of these tables. Project ownership (`parent_id`/`owner_team_id`,
// PR-1..PR-5) and `project.health`/`kind` are NOT part of this slice -- see the PR
// description for why those are a separate, larger piece of work.

export const milestoneTable = pgTable(
  "milestone",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    date: timestamp("date", { mode: "date" }).notNull(),
    // Non-null once reached. "The current milestone is derived as the first not yet
    // reached" (projects-and-engagements.md) -- computed at read time from this column,
    // never stored redundantly.
    reachedAt: timestamp("reached_at", { mode: "date" }),
    // The customer portal shows the milestone (and counts it for go-live) only while true.
    // The column default kept old rows visible on upgrade; the create route always writes a
    // value and starts new milestones private.
    customerVisible: boolean("customer_visible").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("milestone_projectId_idx").on(table.projectId)],
);

export const prerequisiteTable = pgTable(
  "prerequisite",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    title: text("title").notNull(),
    // `us` | `customer` | `both` -- projects-and-engagements.md's "Prerequisites" list.
    ownerSide: text("owner_side").notNull(),
    dueDate: timestamp("due_date", { mode: "date" }),
    isBlocking: boolean("is_blocking").default(false).notNull(),
    // Non-null once ticked off. `PR-11`: a customer cannot tick this off -- there is no
    // portal route onto this table at all (customer sessions never carry a workspace
    // membership `workspaceAccess.fromProject()` can find), so this is structural, the
    // same way `PR-8`'s own reasoning is: nothing here needs an application-level check.
    completedAt: timestamp("completed_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("prerequisite_projectId_idx").on(table.projectId),
    index("prerequisite_project_id_id_idx").on(table.projectId, table.id),
    check(
      "prerequisite_owner_side_allowed",
      sql.raw(
        "owner_side = ANY (ARRAY['us'::text, 'customer'::text, 'both'::text])",
      ),
    ),
  ],
);

export const stakeholderTable = pgTable(
  "stakeholder",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // Always a `person` row -- a placeholder (no-login) person covers "with or without a
    // login" (projects-and-engagements.md's own Concepts table), so this is NOT NULL,
    // same idiom `membershipTable.personId` already uses.
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    role: text("role").notNull(),
    escalationOrder: integer("escalation_order").notNull(),
    escalationWaitMinutes: integer("escalation_wait_minutes")
      .default(0)
      .notNull(),
    // `PR-12`: "A stakeholder may be stood down without deletion, removing them from
    // counts and pickers while preserving history." Never deleted by this API -- the
    // stand-down route only flips this.
    active: boolean("active").default(true).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("stakeholder_projectId_idx").on(table.projectId),
    index("stakeholder_project_id_id_idx").on(table.projectId, table.id),
    index("stakeholder_personId_idx").on(table.personId),
  ],
);

export const documentLinkTable = pgTable(
  "document_link",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    url: text("url").notNull(),
    title: text("title").notNull(),
    // 0216 (U-15, decision of 3 Nov 2026): the register's type and an optional note.
    kind: text("kind", {
      enum: ["contract", "sow", "design", "handover", "other"],
    })
      .default("other")
      .notNull(),
    description: text("description"),
    // Customer visibility is off by default (projects-and-engagements.md, "Documents").
    customerVisible: boolean("customer_visible").default(false).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("document_link_projectId_idx").on(table.projectId),
    index("document_link_project_id_id_idx").on(table.projectId, table.id),
    check(
      "document_link_kind_check",
      sql`${table.kind} IN ('contract', 'sow', 'design', 'handover', 'other')`,
    ),
    check(
      "document_link_description_check",
      sql`char_length(${table.description}) <= 2000`,
    ),
  ],
);

/**
 * 0213, decision D2 (product decision, 31 Oct 2026): the project's contract and hour bank, at most one per
 * project (the primary key is the project), deleted with the project. Written only by
 * `PUT /api/project/{id}/contract` (`project:manage_settings`, audited as `project_contract.set`).
 * Hours used are never stored: they are the billable `time_entry` minutes on the project dated
 * inside `[start_date, end_date]`, summed at read time.
 */
export const projectContractTable = pgTable(
  "project_contract",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    contractedMinutes: integer("contracted_minutes").notNull(),
    coverage: text("coverage").notNull(),
    kickoffStatus: text("kickoff_status").notNull().default("pending"),
    kickoffDate: date("kickoff_date", { mode: "string" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  () => [
    check("project_contract_dates_ordered", sql.raw("end_date >= start_date")),
    check(
      "project_contract_minutes_allowed",
      sql.raw("(contracted_minutes > 0) AND (contracted_minutes <= 60000000)"),
    ),
    check(
      "project_contract_coverage_allowed",
      sql.raw(
        "coverage = ANY (ARRAY['9x5'::text, '12x5'::text, '24x7'::text])",
      ),
    ),
    check(
      "project_contract_kickoff_status_allowed",
      sql.raw(
        "kickoff_status = ANY (ARRAY['pending'::text, 'scheduled'::text, 'completed'::text])",
      ),
    ),
  ],
);

export const workflowRuleTable = pgTable(
  "workflow_rule",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    integrationType: text("integration_type").notNull(),
    eventType: text("event_type").notNull(),
    columnId: text("column_id")
      .notNull()
      .references(() => columnTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("workflow_rule_projectId_idx").on(table.projectId),
    index("workflow_rule_columnId_idx").on(table.columnId),
  ],
);

export const taskTable = pgTable(
  "task",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    position: integer("position").default(0),
    number: integer("number").default(1),
    userId: text("assignee_id").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").notNull().default("to-do"),
    columnId: text("column_id").references(() => columnTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    priority: text("priority").default("low").notNull(),
    startDate: timestamp("start_date", { mode: "date" }),
    dueDate: timestamp("due_date", { mode: "date" }),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("task_projectId_idx").on(table.projectId),
    index("task_dueDate_idx").on(table.dueDate),
    index("task_assigneeId_idx").on(table.userId),
    index("task_columnId_idx").on(table.columnId),
    unique("task_project_number_unique").on(table.projectId, table.number),
  ],
);

export const jobLeaseTable = pgTable("job_lease", {
  name: text("name").primaryKey(),
  owner: text("owner").notNull(),
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
});

// Singleton row (`id` is always the literal "singleton" -- there is exactly one).
// Only the columns issue #18 (the setup-token flow) needs are defined here.
// data-model.md documents a much larger `instance_setting` row (branding, session
// policy, retention, health thresholds, ...) that belongs to the P4 God Mode work;
// that lane ALTERs this same table to add its columns rather than defining a
// second one -- do not redefine `instance_setting` elsewhere.
export const instanceSettingTable = pgTable(
  "instance_setting",
  {
    id: text("id").primaryKey().default("singleton"),
    staffSelfRegistrationEnabled: boolean("staff_self_registration_enabled")
      .notNull()
      .default(false),
    // Durable first-run marker (auth-and-identity.md § Break-glass). Non-null means
    // the instance has been claimed: the zero-user bootstrap bypass in auth.ts and
    // the TASKDESK_BOOTSTRAP_ADMIN_EMAIL headless path are both permanently inert
    // from this point on, even if every admin is later deleted and the user count
    // returns to zero -- there is no way to re-open this by deleting rows.
    setupCompletedAt: timestamp("setup_completed_at", { mode: "date" }),
    // SHA-256 hex digest of the current setup token; never the raw token (same
    // hash-only-at-rest convention as invitation tokens and API keys). Null once
    // consumed, expired-and-regenerated, or once setup_completed_at is set.
    setupTokenHash: text("setup_token_hash"),
    setupTokenExpiresAt: timestamp("setup_token_expires_at", { mode: "date" }),
    approvalDefaultExpiryDays: integer("approval_default_expiry_days")
      .notNull()
      .default(7),
    // IQ-15 (data-model.md `instance_setting`): a submission `clarifying` for longer than this
    // many days is auto-declined by `reminder-scan`. Default 14.
    clarificationWindowDays: integer("clarification_window_days")
      .notNull()
      .default(14),
    // CP-8 / WF-21 (data-model.md `instance_setting`): how long after resolution a customer may
    // reopen a request (reopen, reply to a closed request, upload to a resolved one). Default 14.
    reopenWindowDays: integer("reopen_window_days").notNull().default(14),
    // NO-17 (data-model.md `instance_setting`): read notifications older than this many days
    // are purged by `session-cleanup`. Default 90; unread rows are never eligible.
    notificationRetentionDays: integer("notification_retention_days")
      .notNull()
      .default(90),
    // Optional rollout watermark (migration 0266) separating pre-parity pending immediate-email
    // rows from newly created rows without relying on process start or an extra env var.
    immediateEmailParityCutoffAt: timestamp(
      "immediate_email_parity_cutoff_at",
      { mode: "date", withTimezone: true },
    ),
    // Transport/header policy: fresh installs enforce; instances created before 0237 keep the stored value.
    cspMode: text("csp_mode").notNull().default("enforce"),
    // CP-22/26: shared lifetime and customer creation/resend limits, configured at runtime.
    invitationLifetimeHours: integer("invitation_lifetime_hours")
      .notNull()
      .default(48),
    customerInvitationCreateWindowMinutes: integer(
      "customer_invitation_create_window_minutes",
    )
      .notNull()
      .default(60),
    customerInvitationPerInviterLimit: integer(
      "customer_invitation_per_inviter_limit",
    )
      .notNull()
      .default(20),
    customerInvitationPerOrganisationLimit: integer(
      "customer_invitation_per_organisation_limit",
    )
      .notNull()
      .default(50),
    customerInvitationResendCooldownSeconds: integer(
      "customer_invitation_resend_cooldown_seconds",
    )
      .notNull()
      .default(60),
    // CP-26/IP-29: shared pre-authentication rate window and request ceiling.
    anonymousRateLimitWindowMs: integer("anonymous_rate_limit_window_ms")
      .notNull()
      .default(600_000),
    anonymousRateLimitMax: integer("anonymous_rate_limit_max")
      .notNull()
      .default(100),
    mcpWriteCeilingPerMinute: integer("mcp_write_ceiling_per_minute")
      .notNull()
      .default(30),
    apiKeyBurstThreshold: integer("api_key_burst_threshold")
      .notNull()
      .default(300),
    // Free-form portal tickets: how many requests one customer may submit per UTC day (0241).
    portalSubmissionDailyCap: integer("portal_submission_daily_cap")
      .notNull()
      .default(20),
    // The instance IANA time zone: the NO-5/NO-6 digest-window fallback when a person has no
    // `quiet_hours_timezone`.
    timezone: text("timezone").notNull().default("UTC"),
    localFactorPolicy: jsonb("local_factor_policy")
      .$type<{ mode: string; requiredRoleId: string | null }>()
      .notNull()
      .default(sql`'{"mode":"optional","requiredRoleId":null}'::jsonb`),
    // Staff session absolute lifetime (days, 1-90): a staff session older than this by its
    // creation time is revoked on use, whatever sliding refresh did to `expires_at`.
    staffSessionMaxDays: integer("staff_session_max_days")
      .notNull()
      .default(30),
    // Workspace managers may create customer organisations (default off) and how many each
    // workspace may create (1-1000).
    workspaceManagersMayCreateOrganisations: boolean(
      "workspace_managers_may_create_organisations",
    )
      .notNull()
      .default(false),
    workspaceOrganisationCap: integer("workspace_organisation_cap")
      .notNull()
      .default(25),
    observabilityLogLevels: jsonb("observability_log_levels")
      .$type<{ default: string; modules: Record<string, string> }>()
      .notNull()
      .default(sql`'{"default":"info","modules":{}}'::jsonb`),
    observabilityConfigVersion: integer("observability_config_version")
      .notNull()
      .default(1),
    metricsTokenHash: bytea("metrics_token_hash"),
    metricsTokenRotatedAt: timestamp("metrics_token_rotated_at", {
      mode: "date",
      withTimezone: true,
    }),
    // Issue #28 (attachments). God Mode-configurable defaults, `attachments.md` §
    // Limits — additive columns on the existing singleton row, so every pre-existing
    // instance simply gets these three defaults applied via DEFAULT on migration, no
    // backfill logic needed.
    attachmentMaxBytes: integer("attachment_max_bytes")
      .notNull()
      .default(25 * 1024 * 1024),
    attachmentMaxPerItem: integer("attachment_max_per_item")
      .notNull()
      .default(100),
    // Judgment call on the exact default list (attachments.md says "images,
    // documents, text, archives by default" without enumerating extensions) --
    // flagged in the PR body. SVG and every archive format are deliberately excluded:
    // attachments.md's own Limits section blocks SVG by default (a script vector) and
    // treats archives as an instance-configurable opt-in, not a default member.
    attachmentAllowedExtensions: text("attachment_allowed_extensions")
      .array()
      .notNull()
      .default(
        sql.raw(`ARRAY[
        'jpg','jpeg','png','gif','webp','heic','heif','bmp','tiff',
        'pdf','doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp',
        'txt','csv','md','json','log','rtf'
      ]::text[]`),
      ),
    // Remote MCP with OAuth sign-in (`docs/superpowers/specs/2026-11-29-mcp-oauth-design.md`).
    // Default off; the lifetime caps can be lowered, never raised past these defaults.
    mcpRemoteEnabled: boolean("mcp_remote_enabled").notNull().default(false),
    mcpOauthAllowedOrigins: text("mcp_oauth_allowed_origins")
      .array()
      .notNull()
      .default(sql.raw("ARRAY[]::text[]")),
    mcpOauthAccessTtlSec: integer("mcp_oauth_access_ttl_sec")
      .notNull()
      .default(900),
    mcpOauthRefreshIdleSec: integer("mcp_oauth_refresh_idle_sec")
      .notNull()
      .default(604_800),
    mcpOauthAbsoluteSec: integer("mcp_oauth_absolute_sec")
      .notNull()
      .default(2_592_000),
    mcpOauthDcrAllowedHosts: text("mcp_oauth_dcr_allowed_hosts")
      .array()
      .notNull()
      .default(
        sql.raw(
          "ARRAY['chatgpt.com','chat.openai.com','claude.ai','perplexity.ai','*.perplexity.ai','perplexity.com','*.perplexity.com','pplx.ai','*.pplx.ai','global.consent.azure-apim.net','*.consent.azure-apim.net','token.botframework.com','localhost','127.0.0.1','[::1]']::text[]",
        ),
      ),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (_table) => [
    // #18 security review (F3): `id`'s DEFAULT makes "singleton" the row every
    // writer here intends, but a bare PRIMARY KEY never actually forbids a second
    // row with a different id -- and every read in setup-token.ts is a `LIMIT 1`
    // with no WHERE, so a second row (e.g. a future P4 God Mode write that
    // forgets the id) can silently become the one this code reads, with no test
    // going red. This CHECK makes the single-row invariant the comment above
    // already claims into something Postgres actually enforces.
    check("instance_setting_id_singleton", sql.raw("id = 'singleton'::text")),
    check(
      "instance_setting_mcp_oauth_lifetimes_range",
      sql.raw(
        "mcp_oauth_access_ttl_sec BETWEEN 1 AND 900 AND mcp_oauth_refresh_idle_sec BETWEEN 1 AND 604800 AND mcp_oauth_absolute_sec BETWEEN 1 AND 2592000",
      ),
    ),
    check(
      "instance_setting_clarification_window_days_positive",
      sql.raw("clarification_window_days >= 1"),
    ),
    check(
      "instance_setting_reopen_window_days_positive",
      sql.raw("reopen_window_days >= 1"),
    ),
    check(
      "instance_setting_notification_retention_days_positive",
      sql.raw("notification_retention_days >= 1"),
    ),
    check(
      "instance_setting_portal_submission_daily_cap_range",
      sql.raw(
        "portal_submission_daily_cap >= 1 AND portal_submission_daily_cap <= 1000",
      ),
    ),
    check(
      "instance_setting_csp_mode_allowed",
      sql.raw("csp_mode IN ('report_only', 'enforce')"),
    ),
    check(
      "instance_setting_invitation_lifetime_hours_range",
      sql.raw(
        "invitation_lifetime_hours >= 1 AND invitation_lifetime_hours <= 720",
      ),
    ),
    check(
      "instance_setting_customer_invitation_create_window_minutes_range",
      sql.raw(
        "customer_invitation_create_window_minutes >= 1 AND customer_invitation_create_window_minutes <= 1440",
      ),
    ),
    check(
      "instance_setting_customer_invitation_per_inviter_limit_range",
      sql.raw(
        "customer_invitation_per_inviter_limit >= 1 AND customer_invitation_per_inviter_limit <= 10000",
      ),
    ),
    check(
      "instance_setting_customer_invitation_per_organisation_limit_range",
      sql.raw(
        "customer_invitation_per_organisation_limit >= 1 AND customer_invitation_per_organisation_limit <= 10000",
      ),
    ),
    check(
      "instance_setting_customer_invitation_resend_cooldown_seconds_range",
      sql.raw(
        "customer_invitation_resend_cooldown_seconds >= 1 AND customer_invitation_resend_cooldown_seconds <= 86400",
      ),
    ),
    check(
      "instance_setting_anonymous_rate_limit_window_ms_range",
      sql.raw(
        "anonymous_rate_limit_window_ms >= 60000 AND anonymous_rate_limit_window_ms <= 86400000",
      ),
    ),
    check(
      "instance_setting_anonymous_rate_limit_max_range",
      sql.raw(
        "anonymous_rate_limit_max >= 1 AND anonymous_rate_limit_max <= 10000",
      ),
    ),
    check(
      "instance_setting_mcp_write_ceiling_range",
      sql.raw(
        "mcp_write_ceiling_per_minute >= 1 AND mcp_write_ceiling_per_minute <= 100",
      ),
    ),
    check(
      "instance_setting_api_key_burst_threshold_range",
      sql.raw(
        "api_key_burst_threshold >= 1 AND api_key_burst_threshold <= 100000",
      ),
    ),
    check(
      "instance_setting_observability_version_positive",
      sql.raw("observability_config_version >= 1"),
    ),
    check(
      "instance_setting_metrics_token_pair",
      sql.raw(
        "(metrics_token_hash IS NULL) = (metrics_token_rotated_at IS NULL)",
      ),
    ),
    check(
      "instance_setting_metrics_token_hash_length",
      sql.raw(
        "(metrics_token_hash IS NULL) OR (octet_length(metrics_token_hash) = 32)",
      ),
    ),
    check(
      "instance_setting_observability_log_levels_shape",
      sql.raw(
        "CHECK (\nCASE\n    WHEN (jsonb_typeof(observability_log_levels) = 'object'::text) THEN ((observability_log_levels ?& ARRAY['default'::text, 'modules'::text]) AND ((observability_log_levels - ARRAY['default'::text, 'modules'::text]) = '{}'::jsonb) AND (jsonb_typeof((observability_log_levels -> 'default'::text)) = 'string'::text) AND ((observability_log_levels ->> 'default'::text) = ANY (ARRAY['error'::text, 'warn'::text, 'info'::text, 'debug'::text])) AND (jsonb_typeof((observability_log_levels -> 'modules'::text)) = 'object'::text) AND (NOT (((observability_log_levels -> 'modules'::text) - ARRAY['http'::text, 'auth'::text, 'database'::text, 'jobs'::text, 'audit'::text, 'plugins'::text, 'realtime'::text]) <> '{}'::jsonb)) AND (NOT jsonb_path_exists(observability_log_levels, '$.\"modules\".*?(((@ != \"error\" && @ != \"warn\") && @ != \"info\") && @ != \"debug\")'::jsonpath)))\n    ELSE false\nEND)",
      ),
    ),
    check(
      "instance_setting_local_factor_policy_shape",
      sql.raw(
        "(jsonb_typeof(local_factor_policy) = 'object'::text) AND (local_factor_policy ?& ARRAY['mode'::text, 'requiredRoleId'::text]) AND ((local_factor_policy - ARRAY['mode'::text, 'requiredRoleId'::text]) = '{}'::jsonb) AND ((local_factor_policy ->> 'mode'::text) = ANY (ARRAY['off'::text, 'optional'::text, 'required_staff'::text, 'required_role'::text, 'required_everyone'::text])) AND ((((local_factor_policy ->> 'mode'::text) = 'required_role'::text) AND (jsonb_typeof((local_factor_policy -> 'requiredRoleId'::text)) = 'string'::text) AND (length((local_factor_policy ->> 'requiredRoleId'::text)) > 0)) OR (((local_factor_policy ->> 'mode'::text) <> 'required_role'::text) AND (jsonb_typeof((local_factor_policy -> 'requiredRoleId'::text)) = 'null'::text)))",
      ),
    ),
    check(
      "instance_setting_staff_session_max_days_range",
      sql.raw(
        "(staff_session_max_days >= 1) AND (staff_session_max_days <= 90)",
      ),
    ),
    check(
      "instance_setting_workspace_organisation_cap_range",
      sql.raw(
        "(workspace_organisation_cap >= 1) AND (workspace_organisation_cap <= 1000)",
      ),
    ),
  ],
);

/** #1294: one row per work item and reminder type; the scheduler's duplicate guard. */
export const workItemReminderSentTable = pgTable(
  "work_item_reminder_sent",
  {
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    reminderType: text("reminder_type").notNull(),
    sentAt: timestamp("sent_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      name: "work_item_reminder_sent_pkey",
      columns: [table.workItemId, table.reminderType],
    }),
  ],
);

export const prerequisiteReminderSentTable = pgTable(
  "prerequisite_reminder_sent",
  {
    prerequisiteId: text("prerequisite_id")
      .primaryKey()
      .references(() => prerequisiteTable.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { mode: "date" })
      .default(sql`now() AT TIME ZONE 'UTC'`)
      .notNull(),
  },
);

export const taskReminderSentTable = pgTable(
  "task_reminder_sent",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    reminderType: text("reminder_type").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("task_reminder_sent_taskId_idx").on(table.taskId),
    unique("task_reminder_sent_task_type_unique").on(
      table.taskId,
      table.reminderType,
    ),
  ],
);

// Kaneo's original legacy time-entry table, renamed `task_time_entry` (SQL name and index/constraint
// names only -- migration 0149, the 0066 `task_activity` precedent) so the canonical work-item
// `time_entry` (schema-p5-time.ts: integer minutes, person, activity, billable, snapshotted rate)
// can use the name `time_entry`. Columns and data remain keyed on `task_id`/`user_id`,
// stored as seconds between start and end. Legacy writes now use canonical time-entry
// capabilities, persisted ownership and the project time-tracking feature gate (29 Oct 2026).
export const taskTimeEntryTable = pgTable(
  "task_time_entry",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    userId: text("user_id").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    description: text("description"),
    startTime: timestamp("start_time", { mode: "date" }).notNull(),
    endTime: timestamp("end_time", { mode: "date" }),
    duration: integer("duration").default(0),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("task_time_entry_taskId_idx").on(table.taskId),
    index("task_time_entry_userId_idx").on(table.userId),
  ],
);

// Kaneo's original legacy activity/comment table, renamed `task_activity` (SQL name and
// index/constraint names only -- migration 0066, decision log 2026-09-23 "Work-item
// activity gets its own `activity` table; kaneo's becomes `task_activity`) so the new
// work-item `activity` table below (data-model.md S4, CA-6/CA-7) can use the name
// `activity` without colliding. Columns, data and every legacy task/comment route are
// unchanged -- this table is still keyed on `task_id`, not `work_item_id`, and is not
// part of the new work-item journal.
export const taskActivityTable = pgTable(
  "task_activity",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    type: text("type").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    userId: text("user_id").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    content: text("content"),
    eventData: jsonb("event_data"),
    externalUserName: text("external_user_name"),
    externalUserAvatar: text("external_user_avatar"),
    externalSource: text("external_source"),
    externalUrl: text("external_url"),
  },
  (table) => [
    index("task_activity_task_id_idx").on(table.taskId),
    index("task_activity_userId_idx").on(table.userId),
    unique("task_activity_task_external_source_external_url_unique").on(
      table.taskId,
      table.externalSource,
      table.externalUrl,
    ),
  ],
);

export const assetTable = pgTable(
  "asset",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    taskId: text("task_id").references(() => taskTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    activityId: text("activity_id").references(() => taskActivityTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    objectKey: text("object_key").notNull().unique(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    kind: text("kind").notNull().default("image"),
    surface: text("surface").notNull().default("description"),
    createdBy: text("created_by").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    /** P0R1-01: set when no content references the asset any more; `attachment-gc` removes it after the recovery window. */
    detachedAt: timestamp("detached_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    index("asset_workspaceId_idx").on(table.workspaceId),
    index("asset_projectId_idx").on(table.projectId),
    index("asset_taskId_idx").on(table.taskId),
    index("asset_activityId_idx").on(table.activityId),
    index("asset_createdBy_idx").on(table.createdBy),
  ],
);

export const labelTable = pgTable(
  "label",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    key: text("key"),
    name: text("name").notNull(),
    color: text("color").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    taskId: text("task_id").references(() => taskTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id"),
  },
  (table) => [
    check(
      "label_key_shape",
      sql`${table.key} IS NULL OR ${table.key} ~ '^[a-z0-9][a-z0-9_-]{0,63}$'`,
    ),
    check(
      "label_workspace_key_required",
      sql`${table.taskId} IS NOT NULL OR ${table.projectId} IS NOT NULL OR ${table.key} IS NOT NULL`,
    ),
    uniqueIndex("label_workspace_key_unique")
      .on(table.workspaceId, table.key)
      .where(sql`task_id IS NULL AND project_id IS NULL`),
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    }).onDelete("cascade"),
    check(
      "label_catalogue_or_task",
      sql`${table.taskId} IS NULL OR ${table.projectId} IS NULL`,
    ),
    index("label_project_id_idx").on(table.projectId),
    uniqueIndex("label_project_name_unique")
      .on(table.projectId, table.name)
      .where(sql.raw("(project_id IS NOT NULL)")),
    index("label_task_id_idx").on(table.taskId),
    index("label_workspace_id_idx").on(table.workspaceId),
    unique("label_task_name_unique").on(table.taskId, table.name),
    uniqueIndex("label_workspace_name_unique")
      .on(table.workspaceId, table.name)
      .where(sql.raw("(task_id IS NULL AND project_id IS NULL)")),
  ],
);

export const workItemLabelTable = pgTable(
  "work_item_label",
  {
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, { onDelete: "cascade" }),
    labelId: text("label_id")
      .notNull()
      .references(() => labelTable.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.workItemId, table.labelId] }),
    index("work_item_label_label_id_idx").on(table.labelId),
  ],
);

export const notificationTable = pgTable(
  "notification",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    title: text("title"),
    content: text("content"),
    type: text("type").notNull().default("info"),
    eventData: jsonb("event_data"),
    isRead: boolean("is_read").default(false),
    resourceId: text("resource_id"),
    resourceType: text("resource_type"),
    // Canonical event-derived inbox identity. Legacy rows may keep this null until
    // their old user-based source can be resolved to a person.
    personId: text("person_id").references(() => personTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    eventId: text("event_id"),
    kind: text("kind"),
    body: text("body"),
    readAt: timestamp("read_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("notification_userId_idx").on(table.userId),
    index("notification_person_id_idx").on(table.personId),
    uniqueIndex("notification_event_person_unique")
      .on(table.eventId, table.personId)
      .where(sql.raw("(event_id IS NOT NULL)")),
  ],
);

export const outboxTable = pgTable(
  "outbox",
  {
    eventId: text("event_id").primaryKey(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
    dedupeKey: text("dedupe_key"),
    workspaceId: text("workspace_id"),
    organisationId: text("organisation_id"),
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      mode: "date",
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "outbox_state_check",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'delivered'::text, 'dead'::text])",
      ),
    ),
    check(
      "outbox_scope_check",
      sql.raw(
        "(workspace_id IS NOT NULL) OR ((organisation_id IS NULL) AND (kind = ANY (ARRAY['pending_action.requested'::text, 'pending_action.decided'::text, 'pending_action.executed'::text, 'identity.deprovisioned'::text, 'identity.provisioned'::text, 'api_key.auto_disabled'::text, 'import.chunk_completed'::text])))",
      ),
    ),
    check("outbox_attempts_nonnegative", sql.raw("attempts >= 0")),
    // Parent key for the tenant-composite FK from notification_delivery (0119). A row
    // with a NULL workspace_id (the allowed instance event kinds) can never be matched.
    unique("outbox_event_id_workspace_id_unique").on(
      table.eventId,
      table.workspaceId,
    ),
    index("outbox_state_next_attempt_idx")
      .on(table.state, table.nextAttemptAt)
      .where(sql.raw("(state = 'pending'::text)")),
    index("outbox_workspace_state_idx").on(table.workspaceId, table.state),
    index("outbox_dedupe_key_idx")
      .on(table.dedupeKey)
      .where(sql.raw("(dedupe_key IS NOT NULL)")),
  ],
);

export const userNotificationPreferenceTable = pgTable(
  "user_notification_preference",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    userId: text("user_id")
      .notNull()
      .unique()
      .references(() => userTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    emailEnabled: boolean("email_enabled").default(false).notNull(),
    ntfyEnabled: boolean("ntfy_enabled").default(false).notNull(),
    ntfyServerUrl: text("ntfy_server_url"),
    ntfyTopic: text("ntfy_topic"),
    ntfyToken: text("ntfy_token"),
    gotifyEnabled: boolean("gotify_enabled").default(false).notNull(),
    gotifyServerUrl: text("gotify_server_url"),
    gotifyToken: text("gotify_token"),
    webhookEnabled: boolean("webhook_enabled").default(false).notNull(),
    webhookUrl: text("webhook_url"),
    webhookSecret: text("webhook_secret"),
    taskAssignmentEnabled: boolean("task_assignment_enabled")
      .default(true)
      .notNull(),
    taskCommentEnabled: boolean("task_comment_enabled").default(true).notNull(),
    taskStatusChangeEnabled: boolean("task_status_change_enabled")
      .default(true)
      .notNull(),
    dueDateReminderEnabled: boolean("due_date_reminder_enabled")
      .default(true)
      .notNull(),
    dueDateReminderLeadTimeMinutes: integer(
      "due_date_reminder_lead_time_minutes",
    )
      .default(1440)
      .notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
);

export const userNotificationWorkspaceRuleTable = pgTable(
  "user_notification_workspace_rule",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    isActive: boolean("is_active").default(true).notNull(),
    emailEnabled: boolean("email_enabled").default(false).notNull(),
    ntfyEnabled: boolean("ntfy_enabled").default(false).notNull(),
    gotifyEnabled: boolean("gotify_enabled").default(false).notNull(),
    webhookEnabled: boolean("webhook_enabled").default(false).notNull(),
    projectMode: text("project_mode").default("all").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("user_notification_workspace_rule_userId_idx").on(table.userId),
    index("user_notification_workspace_rule_workspaceId_idx").on(
      table.workspaceId,
    ),
    unique("user_notification_workspace_rule_user_workspace_unique").on(
      table.userId,
      table.workspaceId,
    ),
    unique("user_notification_workspace_rule_workspace_id_id_unique").on(
      table.workspaceId,
      table.id,
    ),
  ],
);

export const userNotificationWorkspaceProjectTable = pgTable(
  "user_notification_workspace_project",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workspaceRuleId: text("workspace_rule_id").notNull(),
    projectId: text("project_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.workspaceRuleId],
      foreignColumns: [
        userNotificationWorkspaceRuleTable.workspaceId,
        userNotificationWorkspaceRuleTable.id,
      ],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    index("user_notification_workspace_project_ruleId_idx").on(
      table.workspaceRuleId,
    ),
    index("user_notification_workspace_project_projectId_idx").on(
      table.projectId,
    ),
    index("user_notification_workspace_project_workspaceId_projectId_idx").on(
      table.workspaceId,
      table.projectId,
    ),
    index("unwp_workspaceId_workspaceRuleId_idx").on(
      table.workspaceId,
      table.workspaceRuleId,
    ),
    unique("user_notification_workspace_project_rule_project_unique").on(
      table.workspaceRuleId,
      table.projectId,
    ),
  ],
);

export const externalLinkTable = pgTable(
  "external_link",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Kaneo's task link. Null for an entity provenance row (0198, P6 import), which anchors to a
    // work item through `workspace_id` + `work_item_id` instead (data-model.md section 11).
    taskId: text("task_id").references(() => taskTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    resourceType: text("resource_type").notNull(),
    externalId: text("external_id").notNull(),
    url: text("url"),
    title: text("title"),
    metadata: text("metadata"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // 0198 provenance columns. Imported rows carry the source system, id and URL of a work item,
    // comment or attachment, the SOURCE times, and a stale marker for a source record that vanished.
    workspaceId: text("workspace_id"),
    workItemId: text("work_item_id"),
    entityType: text("entity_type").$type<
      "work_item" | "comment" | "attachment"
    >(),
    entityId: text("entity_id"),
    system: text("system"),
    // 0200: the import plugin that wrote the row; part of the provenance namespace with `system`.
    pluginId: text("plugin_id"),
    projectId: text("project_id"),
    organisationId: text("organisation_id"),
    origin: text("origin").$type<"imported">(),
    importRunId: text("import_run_id"),
    sourceCreatedAt: timestamp("source_created_at", { mode: "date" }),
    sourceUpdatedAt: timestamp("source_updated_at", { mode: "date" }),
    sourceResolvedAt: timestamp("source_resolved_at", { mode: "date" }),
    lastSeenAt: timestamp("last_seen_at", { mode: "date" }),
    staleAt: timestamp("stale_at", { mode: "date" }),
    deferredLinks: jsonb("deferred_links").$type<Record<
      string,
      unknown
    > | null>(),
  },
  (table) => [
    index("external_link_taskId_idx").on(table.taskId),
    index("external_link_externalId_idx").on(table.externalId),
    index("external_link_resourceType_idx").on(table.resourceType),
    check(
      "external_link_anchor_check",
      sql`${table.taskId} IS NOT NULL OR (${table.workspaceId} IS NOT NULL AND ${table.workItemId} IS NOT NULL AND ${table.entityType} IS NOT NULL AND ${table.entityId} IS NOT NULL AND ${table.system} IS NOT NULL)`,
    ),
    check(
      "external_link_entity_type_allowed",
      sql`${table.entityType} IN ('work_item', 'comment', 'attachment')`,
    ),
    check("external_link_origin_allowed", sql`${table.origin} IN ('imported')`),
    check(
      "external_link_deferred_shape",
      sql`${table.deferredLinks} IS NULL OR jsonb_typeof(${table.deferredLinks}) = 'object'`,
    ),
    foreignKey({
      name: "external_link_work_item_fk",
      columns: [table.workspaceId, table.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    check(
      "external_link_imported_plugin_check",
      sql`${table.origin} IS NULL OR ${table.pluginId} IS NOT NULL`,
    ),
    uniqueIndex("external_link_imported_source_plugin_unique")
      .on(
        table.workspaceId,
        table.pluginId,
        table.system,
        table.entityType,
        table.externalId,
      )
      .where(sql`${table.origin} = 'imported'`),
    index("external_link_work_item_idx")
      .on(table.workItemId)
      .where(sql`${table.workItemId} IS NOT NULL`),
    index("external_link_entity_idx")
      .on(table.workspaceId, table.entityType, table.entityId)
      .where(sql`${table.workspaceId} IS NOT NULL`),
    index("external_link_deferred_idx")
      .on(table.workspaceId, table.system)
      .where(sql`${table.deferredLinks} IS NOT NULL`),
  ],
);

// Kaneo's original, unmodified task/comment table -- renamed off the `comment` name
// (issue #27, following the `activity`/`task_activity` precedent set by decision log
// 2026-09-23 and migration 0066) so the new work-item-scoped `comment` table below can
// be created under the name `data-model.md` §4 actually gives it. Still keyed on
// `task_id`, not `work_item_id`; still backs every legacy task/comment route
// (`apps/api/src/comment/`, `apps/api/src/activity/`). Not part of the work-item
// journal, and not documented further here -- inherited-and-frozen, matching
// `data-model.md`'s own `task_activity` row.
export const taskCommentTable = pgTable(
  "task_comment",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("task_comment_task_idx").on(table.taskId),
    index("task_comment_user_idx").on(table.userId),
  ],
);

export const taskRelationTable = pgTable(
  "task_relation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    sourceTaskId: text("source_task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    targetTaskId: text("target_task_id")
      .notNull()
      .references(() => taskTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    relationType: text("relation_type").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("task_relation_source_idx").on(table.sourceTaskId),
    index("task_relation_target_idx").on(table.targetTaskId),
  ],
);

export const apikeyTable = pgTable(
  "apikey",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    configId: text("config_id").default("default").notNull(),
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id"),
    prefix: text("prefix"),
    key: text("key").notNull(),
    userId: text("user_id").references(() => userTable.id, {
      onDelete: "cascade",
    }),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at", { mode: "date" }),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(true),
    rateLimitTimeWindow: integer("rate_limit_time_window").default(86400000),
    rateLimitMax: integer("rate_limit_max").default(10),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request", { mode: "date" }),
    expiresAt: timestamp("expires_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (table) => [
    index("apikey_configId_idx").on(table.configId),
    index("apikey_key_idx").on(table.key),
    index("apikey_start_idx").on(table.start),
    index("apikey_referenceId_idx").on(table.referenceId),
    index("apikey_userId_idx").on(table.userId),
  ],
);

// P1 foundational identity schema (`data-model.md` §2: organisation, organisation_quota,
// person, membership, role) — decision log 2026-09-16 "P1's foundational identity schema".
// Purely additive: new tables only, ahead of #23/#25, which both need `person` to exist.
// Deliberately NOT wired to any route/policy/resolveIdentity yet (out of scope here), and
// deliberately NOT reconciling `workspace`/`team`/`invitation`/`workspace_role` with this
// shape (#173, tracked separately).

export const organisationTable = pgTable(
  "organisation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    isInternal: boolean("is_internal").default(false).notNull(),
    domain: text("domain").array(),
    active: boolean("active").default(true).notNull(),
    portalAccess: boolean("portal_access").default(true).notNull(),
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    purgeAfter: timestamp("purge_after", { mode: "date" }),
    deletionGeneration: bigint("deletion_generation", { mode: "number" })
      .notNull()
      .default(0),
    defaultCustomerVisibility: text("default_customer_visibility")
      .default("organisation")
      .notNull(),
    // The workspace whose manager created this row; null means instance-created (admin only).
    createdByWorkspaceId: text("created_by_workspace_id").references(
      (): AnyPgColumn => workspaceTable.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("organisation_created_by_workspace_idx").on(
      table.createdByWorkspaceId,
    ),
    check(
      "organisation_deletion_generation_safe",
      sql.raw(
        "deletion_generation >= 0 AND deletion_generation <= 9007199254740991",
      ),
    ),
    // multi-tenancy.md: "Exactly one organisation is marked `is_internal`" — a partial
    // unique index enforces at most one; the seed is what makes it exactly one.
    uniqueIndex("organisation_is_internal_unique")
      .on(table.isInternal)
      .where(sql.raw("(is_internal = true)")),
    // #181 S5: closed vocabulary (data-model.md: `private`|`organisation`).
    check(
      "organisation_default_customer_visibility_check",
      sql.raw(
        "default_customer_visibility = ANY (ARRAY['private'::text, 'organisation'::text])",
      ),
    ),
  ],
);

// One active deletion operation; the audit log retains completed lifecycle history.
export const organisationDeletionSnapshotTable = pgTable(
  "organisation_deletion_snapshot",
  {
    organisationId: text("organisation_id")
      .primaryKey()
      .references(() => organisationTable.id, { onDelete: "restrict" }),
    operationId: text("operation_id").notNull().unique(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    deletedAt: timestamp("deleted_at", { mode: "date" }).notNull(),
    purgeAfter: timestamp("purge_after", { mode: "date" }).notNull(),
    priorActive: boolean("prior_active").notNull(),
    priorPortalAccess: boolean("prior_portal_access").notNull(),
  },
  (table) => [
    check(
      "organisation_deletion_snapshot_generation_safe",
      sql.raw("generation > 0 AND generation <= 9007199254740991"),
    ),
    unique("organisation_deletion_snapshot_operation_org_unique").on(
      table.operationId,
      table.organisationId,
    ),
  ],
);

export const organisationDeletionProjectSnapshotTable = pgTable(
  "organisation_deletion_project_snapshot",
  {
    operationId: text("operation_id").notNull(),
    organisationId: text("organisation_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, { onDelete: "restrict" }),
    priorArchivedAt: timestamp("prior_archived_at", { mode: "date" }),
    priorArchiveVersion: bigint("prior_archive_version", {
      mode: "number",
    }).notNull(),
    expectedArchiveVersion: bigint("expected_archive_version", {
      mode: "number",
    }).notNull(),
    archivedByOperation: boolean("archived_by_operation").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.operationId, table.projectId] }),
    foreignKey({
      name: "organisation_deletion_project_snapshot_operation_org_fk",
      columns: [table.operationId, table.organisationId],
      foreignColumns: [
        organisationDeletionSnapshotTable.operationId,
        organisationDeletionSnapshotTable.organisationId,
      ],
    }).onDelete("restrict"),
    check(
      "organisation_deletion_project_snapshot_versions_safe",
      sql.raw(
        "prior_archive_version >= 0 AND prior_archive_version <= 9007199254740991 AND expected_archive_version >= prior_archive_version AND expected_archive_version <= 9007199254740991",
      ),
    ),
    index("organisation_deletion_project_snapshot_org_idx").on(
      table.organisationId,
    ),
  ],
);

// Organisation defaults are copied into a new project's workspace-local settings.
// They are never an additional level of runtime SLA resolution.
export const organisationProjectDefaultTable = pgTable(
  "organisation_project_default",
  {
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, { onDelete: "cascade" }),
    serviceCalendarId: text("service_calendar_id"),
    slaPolicyId: text("sla_policy_id"),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.workspaceId] }),
    foreignKey({
      name: "organisation_project_default_calendar_workspace_fk",
      columns: [table.workspaceId, table.serviceCalendarId],
      foreignColumns: [
        serviceCalendarTable.workspaceId,
        serviceCalendarTable.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "organisation_project_default_sla_workspace_fk",
      columns: [table.workspaceId, table.slaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
    check(
      "organisation_project_default_has_value",
      sql`${table.serviceCalendarId} IS NOT NULL OR ${table.slaPolicyId} IS NOT NULL`,
    ),
  ],
);

// data-model.md §2: "An **open** row (`lifted_at is null`) suspends `audit-purge`, the
// soft-delete purge in `session-cleanup`, `attachment-gc` and every hard delete for that
// scope." `data-protection.md` § Legal hold is the operator-facing account of the same
// thing (the God Mode *Place on hold* action).
//
// Read today, by `apps/api/src/scheduler/session-cleanup.ts`; not yet written, because
// placing a hold is specified as audited (`legal_hold.placed` / `legal_hold.lifted`) and
// this repository has no audit-log write path yet -- there is no `audit_log` table and no
// appender anywhere in `apps/api`. The table lands first so the purge is correct by
// construction rather than being patched to honour holds later; placing and lifting follow
// the audit-log writer (issue #37's remaining scope), tracked on #198. A hold inserted
// directly by SQL is already honoured, which is what its integration test does.
//
// Columns are exactly `data-model.md` §2's list for this table. That list does not name
// `created_at`/`updated_at`, which the same document's Conventions section asks of tables
// generally, so the two readings disagree and this follows the per-table one: it is the more
// specific statement, and do-not 11 makes `data-model.md` the authority for a table's columns.
// `placed_at`/`lifted_at` are the timestamps that carry meaning here (`lifted_at IS NULL` is
// what "open" means). Recorded as a choice rather than left as an unexplained omission — an
// independent review of #208 asked, and the document does not settle it.
export const legalHoldTable = pgTable(
  "legal_hold",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // `organisation` | `person` -- a CHECK rather than free text, per data-model.md's
    // "never free text" convention for closed vocabularies. Restricted here and nowhere
    // else, because both the purge and (later) the placement route branch on it.
    scope: text("scope").notNull(),
    // The `organisation.id` or `person.id` the hold applies to. Deliberately NOT a foreign
    // key: one column cannot reference two tables, and data-model.md specifies a single
    // polymorphic `scope_id`. The purge resolves it per scope, and a scope_id naming a row
    // that no longer exists simply matches nothing.
    scopeId: text("scope_id").notNull(),
    // The acting user's id. Not yet an FK to `person`: `resolveIdentity` -- the thing that
    // turns a session into a person -- does not exist in `apps/api` yet, so there is no
    // reliable person id to store at the point this is written.
    placedBy: text("placed_by").notNull(),
    placedAt: timestamp("placed_at", { mode: "date" }).defaultNow().notNull(),
    reason: text("reason").notNull(),
    liftedBy: text("lifted_by"),
    liftedAt: timestamp("lifted_at", { mode: "date" }),
  },
  (table) => [
    // data-model.md § Indexing: "create unique index on legal_hold (scope, scope_id) where
    // lifted_at is null" -- at most one OPEN hold per scope. Lifting and re-placing is
    // therefore always possible; two simultaneous open holds on one scope never are.
    uniqueIndex("legal_hold_scope_scope_id_open_unique")
      .on(table.scope, table.scopeId)
      .where(sql.raw("(lifted_at IS NULL)")),
    check(
      "legal_hold_scope_check",
      sql.raw("scope = ANY (ARRAY['organisation'::text, 'person'::text])"),
    ),
  ],
);

export const personTable = pgTable(
  "person",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Nullable: a placeholder person (import-created, no login) has none yet, and a
    // person whose user account is later hard-deleted through the elevated
    // erasure/anonymisation process (auth-and-identity.md) keeps their authored history
    // with this column nulled rather than the row disappearing.
    userId: text("user_id").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    // "person.organisation_id is fixed at creation and never changes" (data-model.md §2) --
    // an application-level invariant (no route/mutation exists to change it, out of scope
    // here); cascade on delete because a person only ever exists in the context of its
    // organisation, the same as every other organisation-scoped row security-model.md's
    // "Organisation hard delete purges" list names.
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    side: text("side").notNull(),
    displayName: text("display_name"),
    jobTitle: text("job_title"),
    active: boolean("active").default(true).notNull(),
    isPlaceholder: boolean("is_placeholder").default(false).notNull(),
    locale: text("locale"),
    quietHoursStart: text("quiet_hours_start"),
    quietHoursEnd: text("quiet_hours_end"),
    quietHoursTimezone: text("quiet_hours_timezone"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("person_userId_idx").on(table.userId),
    index("person_organisationId_idx").on(table.organisationId),
    // Global, not scoped per organisation: one `user_id` may back at most one `person`
    // row anywhere. multi-tenancy.md names two `person` rows reachable from the same
    // login as the exact ambiguity this schema exists to prevent -- resolveIdentity
    // (auth-and-identity.md) is keyed and cached by `user_id` and returns a single
    // `personId`/`organisationId`/`side`, so a second row behind the same `user_id` would
    // resolve arbitrarily. A person who genuinely needs both a staff and a customer
    // identity gets two separate `user` rows (multi-tenancy.md's "two person rows, never
    // linked"), not two `person` rows sharing one `user_id`. This does not conflict with
    // data-model.md's "two person rows in different organisations may carry the same
    // address" -- that sentence is about the `user.email` attribute being shared across
    // two DIFFERENT `user` rows, not about one `user_id` appearing in two `person` rows.
    uniqueIndex("person_user_unique")
      .on(table.userId)
      .where(sql.raw("(user_id IS NOT NULL)")),
    // #181 S5: closed vocabulary (data-model.md: `staff`|`customer`).
    check(
      "person_side_check",
      sql.raw("side = ANY (ARRAY['staff'::text, 'customer'::text])"),
    ),
  ],
);

export const notificationPreferenceTable = pgTable(
  "notification_preference",
  {
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    scopeId: text("scope_id"),
    channel: text("channel").notNull(),
    eventKind: text("event_kind").notNull(),
    enabled: boolean("enabled").notNull(),
    digest: text("digest").notNull().default("off"),
  },
  (table) => [
    check(
      "notification_preference_scope_check",
      sql.raw(
        "((scope = 'global'::text) AND (scope_id IS NULL)) OR ((scope = ANY (ARRAY['workspace'::text, 'project'::text])) AND (scope_id IS NOT NULL))",
      ),
    ),
    check(
      "notification_preference_channel_check",
      sql.raw("(channel = 'in_app'::text) OR (channel ~~ 'notify.%'::text)"),
    ),
    check(
      "notification_preference_digest_check",
      sql.raw(
        "digest = ANY (ARRAY['off'::text, 'hourly'::text, 'daily'::text])",
      ),
    ),
    unique("notification_preference_person_scope_channel_event_unique")
      .on(
        table.personId,
        table.scope,
        table.scopeId,
        table.channel,
        table.eventKind,
      )
      .nullsNotDistinct(),
    index("notification_preference_person_event_idx").on(
      table.personId,
      table.eventKind,
    ),
  ],
);

export const idempotencyKeyTable = pgTable(
  "idempotency_key",
  {
    id: text("id").primaryKey(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    key: text("key").notNull(),
    route: text("route").notNull(),
    requestHash: text("request_hash").notNull(),
    state: text("state").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
  },
  (t) => [
    check(
      "idempotency_key_actor_type_check",
      sql.raw("actor_type = ANY (ARRAY['api_key'::text, 'user'::text])"),
    ),
    check(
      "idempotency_key_state_check",
      sql.raw("state = ANY (ARRAY['in_flight'::text, 'done'::text])"),
    ),
    check(
      "idempotency_key_request_hash_check",
      sql.raw("request_hash ~ '^[0-9a-f]{64}$'::text"),
    ),
    check(
      "idempotency_key_done_response_check",
      sql.raw(
        "((state = 'done'::text) = ((response_status IS NOT NULL) AND (response_body IS NOT NULL)))",
      ),
    ),
    uniqueIndex("idempotency_key_actor_key_unique").on(
      t.actorType,
      t.actorId,
      t.key,
    ),
    index("idempotency_key_expires_idx").on(t.expiresAt),
  ],
);

export const checklistTemplateTable = pgTable(
  "checklist_template",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    unique("checklist_template_workspace_id_id_unique").on(t.workspaceId, t.id),
    uniqueIndex("checklist_template_workspace_name_unique")
      .on(t.workspaceId, sql`lower(${t.name})`)
      .where(sql`archived_at IS NULL`),
  ],
);

export const workItemTemplateTable = pgTable(
  "work_item_template",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    typeId: text("type_id").notNull(),
    name: text("name").notNull(),
    title: text("title").notNull(),
    description: jsonb("description"),
    labels: jsonb("labels").notNull().default(sql`'[]'::jsonb`),
    customFieldValues: jsonb("custom_field_values")
      .notNull()
      .default(sql`'{}'::jsonb`),
    checklistTemplateId: text("checklist_template_id"),
    recurrence: jsonb("recurrence"),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: "work_item_template_workspace_type_fk",
      columns: [t.workspaceId, t.typeId],
      foreignColumns: [workItemTypeTable.workspaceId, workItemTypeTable.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "work_item_template_workspace_checklist_fk",
      columns: [t.workspaceId, t.checklistTemplateId],
      foreignColumns: [
        checklistTemplateTable.workspaceId,
        checklistTemplateTable.id,
      ],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    uniqueIndex("work_item_template_workspace_name_unique")
      .on(t.workspaceId, sql`lower(${t.name})`)
      .where(sql`archived_at IS NULL`),
    index("work_item_template_workspaceId_idx").on(t.workspaceId),
    check(
      "work_item_template_labels_array",
      sql`jsonb_typeof(labels) = 'array'`,
    ),
    check(
      "work_item_template_custom_fields_object",
      sql`jsonb_typeof(custom_field_values) = 'object'`,
    ),
  ],
);

export const checklistItemTable = pgTable(
  "checklist_item",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    workItemId: text("work_item_id"),
    templateId: text("template_id"),
    releaseId: text("release_id"),
    position: integer("position").notNull(),
    text: text("text").notNull(),
    doneAt: timestamp("done_at", { mode: "date" }),
    doneBy: text("done_by").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      name: "checklist_item_workspace_work_item_fk",
      columns: [t.workspaceId, t.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    foreignKey({
      name: "checklist_item_workspace_template_fk",
      columns: [t.workspaceId, t.templateId],
      foreignColumns: [
        checklistTemplateTable.workspaceId,
        checklistTemplateTable.id,
      ],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    check(
      "checklist_item_one_owner",
      sql`num_nonnulls(work_item_id, template_id, release_id) = 1`,
    ),
    index("checklist_item_workItem_position_idx")
      .on(t.workItemId, t.position)
      .where(sql`work_item_id IS NOT NULL`),
    index("checklist_item_template_position_idx")
      .on(t.templateId, t.position)
      .where(sql`template_id IS NOT NULL`),
  ],
);

/**
 * Object keys of attachments whose rows were removed by a cascading workspace deletion,
 * queued in the same transaction so `attachment-gc` can still remove the stored objects
 * (no foreign key on purpose: the queue must outlive the workspace).
 */
export const attachmentObjectGcTable = pgTable(
  "attachment_object_gc",
  {
    objectKey: text("object_key").primaryKey(),
    sourceWorkspaceId: text("source_workspace_id"),
    queuedAt: timestamp("queued_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    attempts: integer("attempts").default(0).notNull(),
    // PTM-06 durable completion intent. All three are NULL on a legacy row; on an intent or
    // tombstone row they are all set. `attachment_id` has no foreign key on purpose: the
    // locator must outlive the attachment row (F1). `storage_driver` holds the backend
    // fingerprint (`<driver>:<16 hex>`), a change detector and not a volume identity.
    attachmentId: text("attachment_id"),
    storageDriver: text("storage_driver"),
    // Due time of an intent row, whose `queued_at` is the 'infinity' fence against an old
    // collector. Never select `queued_at` through Drizzle: infinity does not decode.
    retryAt: timestamp("retry_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    check(
      "attachment_object_gc_intent_shape",
      sql.raw(`(
  "attachment_id" IS NULL AND "storage_driver" IS NULL AND "retry_at" IS NULL
) OR (
  "attachment_id" IS NOT NULL
  AND "storage_driver" IS NOT NULL
  AND "retry_at" IS NOT NULL
  AND "source_workspace_id" IS NOT NULL
  AND "storage_driver" ~ '^(filesystem|s3):[0-9a-f]{16}$'
  AND "queued_at" = 'infinity'::timestamptz
)`),
    ),
    index("attachment_object_gc_attachment_id_idx")
      .on(table.attachmentId)
      .where(sql.raw('"attachment_id" IS NOT NULL')),
  ],
);

export const auditChainAnchorTable = pgTable("audit_chain_anchor", {
  id: text("id").primaryKey(),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
    .defaultNow()
    .notNull(),
  purgedThroughAt: timestamp("purged_through_at", {
    mode: "date",
    withTimezone: true,
  }).notNull(),
  lastPurgedRowHash: text("last_purged_row_hash").notNull(),
  firstPurgedCreatedAt: timestamp("first_purged_created_at", {
    mode: "date",
    withTimezone: true,
  }).notNull(),
  purgedCount: integer("purged_count").notNull(),
  nextRowHash: text("next_row_hash"),
});

export const notificationPreferenceHandoffTable = pgTable(
  "notification_preference_handoff",
  {
    handleHash: bytea("handle_hash").primaryKey(),
    audience: text("audience").notNull(),
    recipientPersonId: text("recipient_person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    eventKind: text("event_kind").notNull(),
    channel: text("channel").notNull(),
    scope: text("scope").notNull(),
    scopeId: text("scope_id"),
    createdAt: timestamp("created_at", { mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  },
  (t) => [
    check(
      "notification_preference_handoff_hash_check",
      sql`octet_length(${t.handleHash}) = 32`,
    ),
    check(
      "notification_preference_handoff_audience_check",
      sql`${t.audience} IN ('agent', 'customer')`,
    ),
    check(
      "notification_preference_handoff_scope_check",
      sql`(${t.scope} = 'global' AND ${t.scopeId} IS NULL) OR (${t.scope} IN ('workspace', 'project') AND ${t.scopeId} IS NOT NULL)`,
    ),
    check(
      "notification_preference_handoff_expiry_check",
      sql`${t.expiresAt} = ${t.createdAt} + interval '10 minutes'`,
    ),
    index("notification_preference_handoff_expiry_idx").on(t.expiresAt),
  ],
);

export const notificationDeliveryTable = pgTable(
  "notification_delivery",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Tenant-anchored by notification_delivery_workspace_event_fk (0119) on
    // (event_id, workspace_id) -> outbox(event_id, workspace_id).
    eventId: text("event_id").notNull(),
    recipientPersonId: text("recipient_person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    channel: text("channel").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      {
        onDelete: "cascade",
        onUpdate: "cascade",
      },
    ),
    dedupeKey: text("dedupe_key").notNull(),
    digestId: text("digest_id").references(() => notificationDigestTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    state: text("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date" })
      .defaultNow()
      .notNull(),
    deliveredAt: timestamp("delivered_at", { mode: "date" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    check(
      "notification_delivery_channel_check",
      sql.raw("channel ~~ 'notify.%'::text"),
    ),
    check(
      "notification_delivery_state_check",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'delivered'::text, 'dead'::text, 'suppressed'::text])",
      ),
    ),
    check("notification_delivery_attempts_check", sql.raw("attempts >= 0")),
    foreignKey({
      name: "notification_delivery_workspace_event_fk",
      columns: [table.eventId, table.workspaceId],
      foreignColumns: [outboxTable.eventId, outboxTable.workspaceId],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    unique("notification_delivery_event_recipient_channel_unique").on(
      table.eventId,
      table.recipientPersonId,
      table.channel,
    ),
    index("notification_delivery_state_next_attempt_idx")
      .on(table.state, table.nextAttemptAt)
      .where(sql.raw("((state = 'pending'::text) AND (digest_id IS NULL))")),
    index("notification_delivery_workspace_state_idx").on(
      table.workspaceId,
      table.state,
    ),
    index("notification_delivery_digest_idx").on(table.digestId),
    index("notification_delivery_recent_success_idx")
      .on(
        table.recipientPersonId,
        table.channel,
        table.dedupeKey,
        table.deliveredAt,
      )
      .where(sql.raw("(delivered_at IS NOT NULL)")),
  ],
);

export const notificationDigestTable = pgTable(
  "notification_digest",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    recipientPersonId: text("recipient_person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    channel: text("channel").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      {
        onDelete: "cascade",
        onUpdate: "cascade",
      },
    ),
    cadence: text("cadence").notNull(),
    timezone: text("timezone").notNull(),
    windowStartAt: timestamp("window_start_at", { mode: "date" }).notNull(),
    windowEndAt: timestamp("window_end_at", { mode: "date" }).notNull(),
    state: text("state").notNull().default("collecting"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date" })
      .defaultNow()
      .notNull(),
    deliveredAt: timestamp("delivered_at", { mode: "date" }),
    lastError: text("last_error"),
    payloadHash: text("payload_hash"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    check(
      "notification_digest_channel_check",
      sql.raw("channel ~~ 'notify.%'::text"),
    ),
    check(
      "notification_digest_cadence_check",
      sql.raw("cadence = ANY (ARRAY['hourly'::text, 'daily'::text])"),
    ),
    check(
      "notification_digest_state_check",
      sql.raw(
        "state = ANY (ARRAY['collecting'::text, 'pending'::text, 'delivered'::text, 'dead'::text, 'suppressed'::text])",
      ),
    ),
    check("notification_digest_attempts_check", sql.raw("attempts >= 0")),
    unique("notification_digest_partition_unique")
      .on(
        table.recipientPersonId,
        table.channel,
        table.workspaceId,
        table.organisationId,
        table.cadence,
        table.windowStartAt,
        table.windowEndAt,
      )
      .nullsNotDistinct(),
    index("notification_digest_due_idx")
      .on(table.state, table.nextAttemptAt)
      .where(
        sql.raw("(state = ANY (ARRAY['collecting'::text, 'pending'::text]))"),
      ),
  ],
);

export const outboxDedupeReservationTable = pgTable(
  "outbox_dedupe_reservation",
  {
    reservationKey: bytea("reservation_key").primaryKey(),
    recipientPersonId: text("recipient_person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    channel: text("channel").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    ownerDeliveryId: text("owner_delivery_id")
      .notNull()
      .references(() => notificationDeliveryTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    leaseToken: uuid("lease_token").notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date" }).notNull(),
  },
  (table) => [
    check(
      "outbox_dedupe_reservation_key_length",
      sql.raw("octet_length(reservation_key) = 32"),
    ),
    unique("outbox_dedupe_reservation_tuple_unique").on(
      table.recipientPersonId,
      table.channel,
      table.dedupeKey,
    ),
    index("outbox_dedupe_reservation_expiry_idx").on(table.leaseExpiresAt),
  ],
);

export const organisationQuotaTable = pgTable(
  "organisation_quota",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    organisationId: text("organisation_id")
      .notNull()
      .unique("organisation_quota_organisation_id_unique")
      .references(() => organisationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    maxProjects: integer("max_projects").default(200).notNull(),
    maxWorkItems: integer("max_work_items").default(500_000).notNull(),
    // 20 GiB in bytes exceeds Postgres `integer`'s ~2.1B range, hence bigint.
    maxStorageBytes: bigint("max_storage_bytes", { mode: "number" })
      .default(sql.raw("21474836480"))
      .notNull(),
    maxPortalUsers: integer("max_portal_users").default(500).notNull(),
    maxApiRequestsPerMinute: integer("max_api_requests_per_minute")
      .default(600)
      .notNull(),
    maxWebhooks: integer("max_webhooks").default(10).notNull(),
    // Nullable, set-null on delete: who last changed the limits is bookkeeping, never a
    // reason to block deleting that person.
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("organisation_quota_organisationId_idx").on(table.organisationId),
  ],
);

export const roleTable = pgTable(
  "role",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    scope: text("scope").notNull(),
    // Null when scope is `instance` or `organisation`; set when scope is `workspace` or
    // `project` (a project lives inside a workspace, so a project-scoped role definition
    // is still anchored to one workspace).
    workspaceId: text("workspace_id").references(() => workspaceTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    rank: integer("rank").notNull(),
    capabilities: jsonb("capabilities").notNull().default(sql`'[]'::jsonb`),
    isSystem: boolean("is_system").default(false).notNull(),
    isEditable: boolean("is_editable").default(true).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("role_workspaceId_idx").on(table.workspaceId),
    // data-model.md §2: "key ... unique per (scope, workspace_id)". A plain
    // `unique(scope, workspace_id, key)` would NOT actually enforce this for
    // `instance`/`organisation`-scoped roles: standard SQL unique constraints treat two
    // NULL `workspace_id`s as distinct, so two `instance`-scoped roles could otherwise
    // collide on the same `key` undetected. `coalesce` to a sentinel no real CUID2 id can
    // ever equal closes that gap -- confirmed by a regression test that a plain composite
    // unique constraint does not (found while writing this PR's own tests).
    uniqueIndex("role_scope_workspace_key_unique").on(
      sql.raw("scope"),
      sql.raw("COALESCE(workspace_id, ''::text)"),
      sql.raw("key"),
    ),
    // #181 S3: target of `membership_role_scope_fk`, so a membership's scope must equal its
    // role's scope.
    unique("role_id_scope_unique").on(table.id, table.scope),
    // #181 S5: closed vocabulary (data-model.md §2).
    check(
      "role_scope_check",
      sql.raw(
        "scope = ANY (ARRAY['instance'::text, 'organisation'::text, 'workspace'::text, 'project'::text])",
      ),
    ),
  ],
);

export const membershipTable = pgTable(
  "membership",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    // Polymorphic: an organisation.id, workspace.id or project.id depending on `scope`.
    // No DB-level FK is possible across three target tables, so this is a plain column,
    // the same shape as `legal_hold.scope_id` elsewhere in data-model.md §2.
    scopeId: text("scope_id").notNull(),
    roleId: text("role_id")
      .notNull()
      .references(() => roleTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    seesAll: boolean("sees_all").default(false).notNull(),
    // Records the ancestor project a membership was inherited from (OpenProject's model).
    // Not a DB FK: data-model.md does not state which table this points at closely enough
    // to constrain it, and getting that wrong would be worse than leaving it unconstrained.
    inheritedFrom: text("inherited_from"),
    // `scim_group_member.id` when SCIM group sync created this membership. Not a DB FK:
    // the reference runs from `scim_group_member.membership_id` to this table (0090), and
    // this column is a soft back-pointer that is not constrained.
    derivedFrom: text("derived_from"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("membership_roleId_idx").on(table.roleId),
    // data-model.md's Indexing section names exactly this composite --
    // `create index on membership (person_id, scope, scope_id);` -- as the shape
    // `resolveIdentity` actually queries by (fetch this person's memberships, then narrow
    // by scope). It leading-prefix-covers the old person-id-only lookup, so that index is
    // dropped as redundant; `membership_scope_scopeId_idx` is kept alongside it because it
    // serves the reverse lookup (all memberships for a scope/scope_id, independent of
    // person) that this composite's column order can't serve.
    uniqueIndex("membership_person_scope_scope_id_unique").on(
      table.personId,
      table.scope,
      table.scopeId,
    ),
    index("membership_scope_scopeId_idx").on(table.scope, table.scopeId),
    index("membership_roster_page_idx")
      .on(table.scopeId, table.personId)
      .where(sql`${table.scope} = 'project'`),
    // #181 S3: a membership's scope must equal its role's scope. Kept beside the plain
    // `role_id` FK above (same RESTRICT/CASCADE rules).
    foreignKey({
      name: "membership_role_scope_fk",
      columns: [table.roleId, table.scope],
      foreignColumns: [roleTable.id, roleTable.scope],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    // #181 S5: closed vocabulary (data-model.md §2).
    check(
      "membership_scope_check",
      sql.raw(
        "scope = ANY (ARRAY['instance'::text, 'organisation'::text, 'workspace'::text, 'project'::text])",
      ),
    ),
  ],
);

export const identityConnectionTable = pgTable(
  "identity_connection",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    providerType: text("provider_type").notNull(),
    portalScope: text("portal_scope").notNull(),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    defaultWorkspaceId: text("default_workspace_id").references(
      () => workspaceTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    displayName: text("display_name").notNull(),
    issuer: text("issuer").notNull(),
    tenantId: text("tenant_id"),
    clientId: text("client_id").notNull(),
    clientSecret: bytea("client_secret").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    scopes: text("scopes").array().notNull(),
    claimMapping: jsonb("claim_mapping").notNull(),
    domainBindings: text("domain_bindings")
      .array()
      .notNull()
      .default(sql.raw("'{}'::text[]")),
    jitPolicy: jsonb("jit_policy").notNull(),
    maxRoleRank: integer("max_role_rank"),
    mfaUpstreamMode: text("mfa_upstream_mode").notNull().default("off"),
    enabled: boolean("enabled").notNull().default(false),
    deletedAt: timestamp("deleted_at", { mode: "date", withTimezone: true }),
    configVersion: integer("config_version").notNull().default(1),
    healthState: text("health_state").notNull().default("unknown"),
    healthCheckedAt: timestamp("health_checked_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdBy: text("created_by").references(() => personTable.id, {
      onDelete: "set null",
    }),
    updatedBy: text("updated_by").references(() => personTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "identity_connection_deleted_disabled",
      sql`${table.deletedAt} IS NULL OR ${table.enabled} = false`,
    ),
    check(
      "identity_connection_provider_type_check",
      sql.raw("provider_type = 'entra'::text"),
    ),
    check(
      "identity_connection_portal_scope_check",
      sql.raw("portal_scope = ANY (ARRAY['agent'::text, 'customer'::text])"),
    ),
    check(
      "identity_connection_portal_organisation_check",
      sql.raw(
        "((portal_scope = 'customer'::text) AND (organisation_id IS NOT NULL)) OR ((portal_scope = 'agent'::text) AND (organisation_id IS NULL))",
      ),
    ),
    check(
      "identity_connection_customer_default_workspace_check",
      sql.raw(
        "(portal_scope <> 'customer'::text) OR (default_workspace_id IS NULL)",
      ),
    ),
    check(
      "identity_connection_rank_check",
      sql.raw(
        "((portal_scope = 'customer'::text) AND (max_role_rank IS NULL)) OR ((portal_scope = 'agent'::text) AND (max_role_rank >= 0))",
      ),
    ),
    check(
      "identity_connection_config_version_check",
      sql.raw("config_version >= 1"),
    ),
    check(
      "identity_connection_mfa_mode_check",
      sql.raw(
        "mfa_upstream_mode = ANY (ARRAY['claim'::text, 'static'::text, 'off'::text])",
      ),
    ),
    check(
      "identity_connection_health_state_check",
      sql.raw(
        "health_state = ANY (ARRAY['unknown'::text, 'healthy'::text, 'degraded'::text, 'invalid'::text])",
      ),
    ),
    uniqueIndex("identity_connection_organisation_unique")
      .on(table.organisationId)
      .where(sql.raw("(organisation_id IS NOT NULL AND deleted_at IS NULL)")),
    index("identity_connection_portal_enabled_idx").on(
      table.portalScope,
      table.enabled,
    ),
  ],
);

export const scimConnectionTable = pgTable(
  "scim_connection",
  {
    identityConnectionId: text("identity_connection_id")
      .primaryKey()
      .references(() => identityConnectionTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    tokenHash: bytea("token_hash"),
    tokenPrefix: text("token_prefix"),
    tokenCreatedAt: timestamp("token_created_at", {
      mode: "date",
      withTimezone: true,
    }),
    tokenRotatedAt: timestamp("token_rotated_at", {
      mode: "date",
      withTimezone: true,
    }),
    allowedResources: text("allowed_resources")
      .array()
      .notNull()
      .default(sql.raw("ARRAY['users']::text[]")),
    attributeMapping: jsonb("attribute_mapping"),
    matchAttributes: text("match_attributes")
      .array()
      .notNull()
      .default(sql.raw("ARRAY['externalId', 'userName']::text[]")),
    lifecyclePolicy: text("lifecycle_policy")
      .notNull()
      .default("end_memberships"),
    enabled: boolean("enabled").notNull().default(false),
    lastSyncAt: timestamp("last_sync_at", { mode: "date", withTimezone: true }),
    lastSyncOutcome: text("last_sync_outcome"),
    lastFailure: jsonb("last_failure"),
  },
  (_table) => [
    check(
      "scim_connection_token_hash_shape",
      sql.raw("(token_hash IS NULL) OR (octet_length(token_hash) = 32)"),
    ),
    check(
      "scim_connection_token_pair_shape",
      sql.raw(
        "((token_hash IS NULL) AND (token_prefix IS NULL)) OR ((token_hash IS NOT NULL) AND (token_prefix IS NOT NULL))",
      ),
    ),
    check(
      "scim_connection_enabled_token_check",
      sql.raw("(NOT enabled) OR (token_hash IS NOT NULL)"),
    ),
    check(
      "scim_connection_allowed_resources_check",
      sql.raw(
        "('users'::text = ANY (allowed_resources)) AND (allowed_resources <@ ARRAY['users'::text, 'groups'::text])",
      ),
    ),
    check(
      "scim_connection_lifecycle_policy_check",
      sql.raw(
        "lifecycle_policy = ANY (ARRAY['end_memberships'::text, 'keep_memberships'::text])",
      ),
    ),
    check(
      "scim_connection_match_attributes_check",
      sql.raw(
        "(array_lower(match_attributes, 1) = 1) AND (match_attributes[1:2] = ARRAY['externalId'::text, 'userName'::text]) AND (match_attributes <@ ARRAY['externalId'::text, 'userName'::text, 'displayName'::text, 'name.formatted'::text, 'title'::text, 'preferredLanguage'::text]) AND (cardinality(array_positions(match_attributes, 'displayName'::text)) <= 1) AND (cardinality(array_positions(match_attributes, 'name.formatted'::text)) <= 1) AND (cardinality(array_positions(match_attributes, 'title'::text)) <= 1) AND (cardinality(array_positions(match_attributes, 'preferredLanguage'::text)) <= 1) AND ((array_position(match_attributes, 'displayName'::text) IS NULL) OR (array_position(match_attributes, 'name.formatted'::text) IS NULL) OR (array_position(match_attributes, 'displayName'::text) < array_position(match_attributes, 'name.formatted'::text))) AND ((array_position(match_attributes, 'name.formatted'::text) IS NULL) OR (array_position(match_attributes, 'title'::text) IS NULL) OR (array_position(match_attributes, 'name.formatted'::text) < array_position(match_attributes, 'title'::text))) AND ((array_position(match_attributes, 'title'::text) IS NULL) OR (array_position(match_attributes, 'preferredLanguage'::text) IS NULL) OR (array_position(match_attributes, 'title'::text) < array_position(match_attributes, 'preferredLanguage'::text)))",
      ),
    ),
  ],
);

export const scimGroupTable = pgTable(
  "scim_group",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    scimConnectionId: text("scim_connection_id")
      .notNull()
      .references(() => scimConnectionTable.identityConnectionId, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    externalId: text("external_id").notNull(),
    displayName: text("display_name").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    deactivatedAt: timestamp("deactivated_at", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "scim_group_active_timestamp_shape",
      sql.raw(
        "(active AND (deactivated_at IS NULL)) OR ((NOT active) AND (deactivated_at IS NOT NULL))",
      ),
    ),
    unique("scim_group_connection_id_unique").on(
      table.scimConnectionId,
      table.id,
    ),
    unique("scim_group_connection_external_id_unique").on(
      table.scimConnectionId,
      table.externalId,
    ),
    index("scim_group_connection_active_idx").on(
      table.scimConnectionId,
      table.active,
    ),
  ],
);

export const externalIdentityTable = pgTable(
  "external_identity",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    identityConnectionId: text("identity_connection_id")
      .notNull()
      .references(() => identityConnectionTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    userId: text("user_id").references(() => userTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    scimExternalId: text("scim_external_id"),
    userNameSnapshot: text("user_name_snapshot"),
    emailSnapshot: text("email_snapshot"),
    active: boolean("active").notNull().default(true),
    provisionedVia: text("provisioned_via").notNull(),
    firstSeenAt: timestamp("first_seen_at", {
      mode: "date",
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    lastLoginAt: timestamp("last_login_at", {
      mode: "date",
      withTimezone: true,
    }),
    orphanedAt: timestamp("orphaned_at", { mode: "date", withTimezone: true }),
    deactivatedAt: timestamp("deactivated_at", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "external_identity_provisioned_via_check",
      sql.raw(
        "provisioned_via = ANY (ARRAY['jit'::text, 'scim'::text, 'invite'::text, 'linked'::text])",
      ),
    ),
    uniqueIndex("external_identity_connection_id_unique").on(
      table.identityConnectionId,
      table.id,
    ),
    uniqueIndex("external_identity_connection_subject_unique").on(
      table.identityConnectionId,
      table.subject,
    ),
    uniqueIndex("external_identity_connection_scim_external_id_unique")
      .on(table.identityConnectionId, table.scimExternalId)
      .where(sql.raw("(scim_external_id IS NOT NULL)")),
    index("external_identity_person_active_idx").on(
      table.personId,
      table.active,
    ),
  ],
);

export const scimGroupDirectoryMemberTable = pgTable(
  "scim_group_directory_member",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    scimConnectionId: text("scim_connection_id")
      .notNull()
      .references(() => scimConnectionTable.identityConnectionId, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    scimGroupId: text("scim_group_id").notNull(),
    externalIdentityId: text("external_identity_id").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    removedAt: timestamp("removed_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    check(
      "scim_group_directory_member_active_timestamp_shape",
      sql.raw(
        "(active AND (removed_at IS NULL)) OR ((NOT active) AND (removed_at IS NOT NULL))",
      ),
    ),
    foreignKey({
      name: "scim_group_directory_member_group_same_connection_fk",
      columns: [table.scimConnectionId, table.scimGroupId],
      foreignColumns: [scimGroupTable.scimConnectionId, scimGroupTable.id],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    foreignKey({
      name: "scim_group_directory_member_identity_same_connection_fk",
      columns: [table.scimConnectionId, table.externalIdentityId],
      foreignColumns: [
        externalIdentityTable.identityConnectionId,
        externalIdentityTable.id,
      ],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    uniqueIndex("scim_group_directory_member_active_unique")
      .on(table.scimGroupId, table.externalIdentityId)
      .where(sql.raw("(active IS TRUE)")),
    index("scim_group_directory_member_connection_group_idx").on(
      table.scimConnectionId,
      table.scimGroupId,
      table.active,
    ),
  ],
);

export const oidcGroupMappingTable = pgTable(
  "oidc_group_mapping",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    identityConnectionId: text("identity_connection_id")
      .notNull()
      .references(() => identityConnectionTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    externalGroupId: text("external_group_id").notNull(),
    externalGroupNameSnapshot: text("external_group_name_snapshot"),
    roleId: text("role_id")
      .notNull()
      .references(() => roleTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by").references(() => personTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "oidc_group_mapping_scope_check",
      sql.raw("scope = ANY (ARRAY['organisation'::text, 'workspace'::text])"),
    ),
    unique("oidc_group_mapping_connection_group_unique").on(
      table.identityConnectionId,
      table.externalGroupId,
    ),
    index("oidc_group_mapping_role_idx").on(table.roleId),
  ],
);

export const scimGroupMappingTable = pgTable(
  "scim_group_mapping",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    scimConnectionId: text("scim_connection_id")
      .notNull()
      .references(() => scimConnectionTable.identityConnectionId, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    externalGroupId: text("external_group_id").notNull(),
    externalGroupNameSnapshot: text("external_group_name_snapshot"),
    roleId: text("role_id")
      .notNull()
      .references(() => roleTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by").references(() => personTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "scim_group_mapping_scope_check",
      sql.raw("scope = ANY (ARRAY['organisation'::text, 'workspace'::text])"),
    ),
    unique("scim_group_mapping_connection_group_unique").on(
      table.scimConnectionId,
      table.externalGroupId,
    ),
    index("scim_group_mapping_role_idx").on(table.roleId),
  ],
);

export const membershipGrantTable = pgTable(
  "membership_grant",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    membershipId: text("membership_id").references(() => membershipTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull(),
    roleId: text("role_id")
      .notNull()
      .references(() => roleTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    sourceKind: text("source_kind").notNull(),
    externalIdentityId: text("external_identity_id").references(
      () => externalIdentityTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    identityConnectionId: text("identity_connection_id").references(
      () => identityConnectionTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    oidcGroupMappingId: text("oidc_group_mapping_id").references(
      () => oidcGroupMappingTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    scimGroupMappingId: text("scim_group_mapping_id").references(
      () => scimGroupMappingTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    seesAll: boolean("sees_all").notNull().default(false),
    directOrigin: text("direct_origin"),
    grantedByPersonId: text("granted_by_person_id").references(
      () => personTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    lastConfirmedAt: timestamp("last_confirmed_at", {
      mode: "date",
      withTimezone: true,
    }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
    revocationReason: text("revocation_reason"),
  },
  (table) => [
    check(
      "membership_grant_source_kind_check",
      sql.raw(
        "source_kind = ANY (ARRAY['direct'::text, 'jit_default'::text, 'oidc_group'::text, 'scim_group'::text])",
      ),
    ),
    check(
      "membership_grant_direct_origin_check",
      sql.raw(
        "(direct_origin IS NULL) OR (direct_origin = ANY (ARRAY['admin'::text, 'system_backfill'::text, 'project_creator'::text]))",
      ),
    ),
    check(
      "membership_grant_revocation_reason_check",
      sql.raw(
        "(revocation_reason IS NULL) OR (revocation_reason = ANY (ARRAY['claim_removed'::text, 'claim_missing'::text, 'claim_overage'::text, 'admission_failed'::text, 'mapping_disabled'::text, 'mapping_changed'::text, 'role_deleted'::text, 'connection_disabled'::text, 'scim_group_removed'::text, 'scim_deactivated'::text, 'direct_removed'::text, 'person_deactivated'::text]))",
      ),
    ),
    check(
      "membership_grant_source_shape_check",
      sql.raw(
        "((source_kind = 'direct'::text) AND (direct_origin IS NOT NULL) AND (((direct_origin = 'admin'::text) AND (granted_by_person_id IS NOT NULL)) OR ((direct_origin = ANY (ARRAY['system_backfill'::text, 'project_creator'::text])) AND (granted_by_person_id IS NULL))) AND (external_identity_id IS NULL) AND (identity_connection_id IS NULL) AND (oidc_group_mapping_id IS NULL) AND (scim_group_mapping_id IS NULL)) OR ((source_kind = 'jit_default'::text) AND (direct_origin IS NULL) AND (granted_by_person_id IS NULL) AND (external_identity_id IS NOT NULL) AND (identity_connection_id IS NOT NULL) AND (oidc_group_mapping_id IS NULL) AND (scim_group_mapping_id IS NULL) AND (sees_all = false)) OR ((source_kind = 'oidc_group'::text) AND (direct_origin IS NULL) AND (granted_by_person_id IS NULL) AND (external_identity_id IS NOT NULL) AND (identity_connection_id IS NOT NULL) AND (oidc_group_mapping_id IS NOT NULL) AND (scim_group_mapping_id IS NULL) AND (sees_all = false)) OR ((source_kind = 'scim_group'::text) AND (direct_origin IS NULL) AND (granted_by_person_id IS NULL) AND (external_identity_id IS NOT NULL) AND (identity_connection_id IS NOT NULL) AND (oidc_group_mapping_id IS NULL) AND (scim_group_mapping_id IS NOT NULL) AND (sees_all = false))",
      ),
    ),
    index("membership_grant_person_scope_idx")
      .on(table.personId, table.scope, table.scopeId)
      .where(sql.raw("(revoked_at IS NULL)")),
    uniqueIndex("membership_grant_direct_active_unique")
      .on(table.personId, table.scope, table.scopeId)
      .where(
        sql.raw("((revoked_at IS NULL) AND (source_kind = 'direct'::text))"),
      ),
    uniqueIndex("membership_grant_jit_active_unique")
      .on(table.externalIdentityId, table.scope, table.scopeId)
      .where(
        sql.raw(
          "((revoked_at IS NULL) AND (source_kind = 'jit_default'::text))",
        ),
      ),
    uniqueIndex("membership_grant_oidc_active_unique")
      .on(table.externalIdentityId, table.oidcGroupMappingId)
      .where(
        sql.raw(
          "((revoked_at IS NULL) AND (source_kind = 'oidc_group'::text))",
        ),
      ),
    uniqueIndex("membership_grant_scim_active_unique")
      .on(table.externalIdentityId, table.scimGroupMappingId)
      .where(
        sql.raw(
          "((revoked_at IS NULL) AND (source_kind = 'scim_group'::text))",
        ),
      ),
    index("membership_grant_connection_active_idx")
      .on(table.identityConnectionId)
      .where(sql.raw("(revoked_at IS NULL)")),
    index("membership_grant_role_idx").on(table.roleId),
  ],
);

export const scimGroupMemberTable = pgTable(
  "scim_group_member",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    scimGroupMappingId: text("scim_group_mapping_id")
      .notNull()
      .references(() => scimGroupMappingTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    externalIdentityId: text("external_identity_id")
      .notNull()
      .references(() => externalIdentityTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    membershipId: text("membership_id").references(() => membershipTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    membershipGrantId: text("membership_grant_id")
      .notNull()
      .unique()
      .references(() => membershipGrantTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("scim_group_member_active_unique")
      .on(table.externalIdentityId, table.scimGroupMappingId)
      .where(sql.raw("(revoked_at IS NULL)")),
    index("scim_group_member_mapping_active_idx").on(
      table.scimGroupMappingId,
      table.revokedAt,
    ),
  ],
);

export const provisioningEventTable = pgTable(
  "provisioning_event",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    identityConnectionId: text("identity_connection_id").references(
      () => identityConnectionTable.id,
      {
        onDelete: "restrict",
        onUpdate: "cascade",
      },
    ),
    scimConnectionId: text("scim_connection_id").references(
      () => scimConnectionTable.identityConnectionId,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    externalIdentityId: text("external_identity_id").references(
      () => externalIdentityTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    kind: text("kind").notNull(),
    outcome: text("outcome").notNull(),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    actorType: text("actor_type").notNull(),
    traceId: text("trace_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "provisioning_event_kind_check",
      sql.raw(
        "kind = ANY (ARRAY['user.created'::text, 'user.updated'::text, 'user.deactivated'::text, 'user.reactivated'::text, 'group.directory_changed'::text, 'group.mapping_changed'::text, 'group.member_added'::text, 'group.member_removed'::text, 'request.denied'::text, 'auth.failed'::text, 'token.rotated'::text, 'token.revoked'::text, 'connection.changed'::text, 'sync.failed'::text])",
      ),
    ),
    check(
      "provisioning_event_failure_attribution_check",
      sql`identity_connection_id IS NOT NULL OR (kind IN ('auth.failed', 'request.denied') AND outcome IN ('failed', 'denied') AND scim_connection_id IS NULL AND external_identity_id IS NULL)`,
    ),
    index("provisioning_event_connection_created_idx").on(
      table.identityConnectionId,
      table.createdAt.desc(),
    ),
    index("provisioning_event_scim_created_idx").on(
      table.scimConnectionId,
      table.createdAt.desc(),
    ),
  ],
);

// ── #23's first slice: work_item, work_item_type, state_template, state, ──────────
// work_item_key_alias, watcher (data-model.md §3-§4, decision log 2026-09-17 "#23's
// first slice is narrower than 'all of #23'"). Purely additive: references nothing in
// kaneo's original taskTable/columnTable, and nothing references these tables yet --
// no route, no controller, no policy, no MCP tool. `taskTable`/`columnTable` and their
// routes are completely untouched by this change.

export const workItemTypeTable = pgTable(
  "work_item_type",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    icon: text("icon"),
    category: text("category").notNull(),
    // #31 -- `workflow` (data-model.md §6) now exists, defined below (after `stateTable`,
    // for file-ordering reasons -- see that table's own comment); this is the promised
    // real `.references()`, a genuine forward reference resolved lazily via the
    // `AnyPgColumn`-typed thunk this codebase already established for exactly this shape
    // (see `workItemTable.parentId`'s comment on the old inline self-FK workaround).
    // `onDelete: "restrict"` -- WF-1's "attached to one or more work item types" means a
    // workflow in use by a type cannot vanish out from under it, matching this schema's
    // existing "a referenced entity in active use cannot be deleted" convention
    // (`state.state_template_id`, `membership.role_id`).
    //
    // Nullable source binding; SLA-1 resolves it before project/workspace defaults.
    workflowId: text("workflow_id").references(
      (): AnyPgColumn => workflowTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    slaPolicyId: text("sla_policy_id"),
    isEpic: boolean("is_epic").default(false).notNull(),
    isChange: boolean("is_change").default(false).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("work_item_type_workspaceId_idx").on(table.workspaceId),
    foreignKey({
      name: "work_item_type_workspace_sla_policy_fk",
      columns: [table.workspaceId, table.slaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
    // Not explicitly stated as unique in data-model.md's abbreviated column list --
    // inferred from this codebase's existing key-uniqueness convention
    // (`workspace.slug`, PR #179's `role.key` per (scope, workspace_id)). Flagged as a
    // judgment call in the PR body.
    uniqueIndex("work_item_type_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    // #192 (decision log 2026-09-22 "#192's tenant-attribution decision: Option A+D"):
    // composite-FK target for `work_item.type_id` below, the same `(scope_id, id)`
    // technique `project_workspace_id_id_unique`/`state_project_id_id_unique` already use.
    // `id` alone is already a PK/unique, but Postgres requires an explicit unique
    // constraint on the EXACT column tuple a composite FK targets.
    unique("work_item_type_workspace_id_id_unique").on(
      table.workspaceId,
      table.id,
    ),
    // #189 S7 -- `data-model.md` §4 states `category` (`service`|`delivery`) verbatim,
    // and the document's Conventions section requires "Enumerations are Postgres enums or
    // `CHECK` constraints, never free text". A `CHECK`, not a Postgres enum type, so every
    // vocabulary this migration constrains uses one mechanism.
    check(
      "work_item_type_category_allowed",
      sql.raw("category = ANY (ARRAY['service'::text, 'delivery'::text])"),
    ),
  ],
);

export const stateTemplateTable = pgTable(
  "state_template",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    // data-model.md §3: "`group` is a SQL reserved word and is written `"group"` in the
    // DDL." Drizzle already double-quotes every identifier it generates, so the column
    // name alone (matching the spec's literal name) is enough -- no extra escaping.
    group: text("group").notNull(),
    colour: text("colour"),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("state_template_workspaceId_idx").on(table.workspaceId),
    uniqueIndex("state_template_workspace_key_unique")
      .on(table.workspaceId, table.key)
      .where(sql.raw("(deleted_at IS NULL)")),
    // #189 S7 -- `data-model.md` §3 states the five `group` values verbatim and calls
    // them "the only fixed lifecycle vocabulary" (ADR 0011). Kept in ADR 0011's own
    // order. `group` is a SQL reserved word; Drizzle already double-quotes every
    // identifier it emits, so the literal column name is enough.
    check(
      "state_template_group_allowed",
      sql.raw(
        "\"group\" = ANY (ARRAY['backlog'::text, 'unstarted'::text, 'started'::text, 'completed'::text, 'cancelled'::text])",
      ),
    ),
    check(
      "state_template_deleted_requires_archived",
      sql.raw("(deleted_at IS NULL OR archived_at IS NOT NULL)"),
    ),
  ],
);

export const stateTable = pgTable(
  "state",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // References the EXISTING, native `projectTable` above (kaneo's original table,
    // already reused by the P1 identity/workspace work -- not a new table this PR adds).
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // data-model.md §3: "`ON DELETE RESTRICT`" explicitly -- a template with any `state`
    // row pointing at it is never deleted.
    stateTemplateId: text("state_template_id")
      .notNull()
      .references(() => stateTemplateTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    position: integer("position").notNull().default(0),
    isDefault: boolean("is_default").default(false).notNull(),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("state_projectId_idx").on(table.projectId),
    index("state_stateTemplateId_idx").on(table.stateTemplateId),
    // #186 S2: the composite-FK target `work_item` uses below to pin its own
    // `state_id` to a `state` row that shares its `project_id` -- the same
    // `(scope_id, id)` composite-unique technique `project` already exposes for
    // `user_notification_workspace_project`'s FK. `id` alone is already a PK/unique,
    // but Postgres requires an explicit unique constraint on the exact column pair a
    // composite FK targets, so this is added even though it looks redundant.
    unique("state_project_id_id_unique").on(table.projectId, table.id),
    // #189 S9 -- at most one default `state` per project. Partial unique index, not a
    // plain unique constraint, because it must apply only to the `is_default` rows
    // (`legal_hold`'s `(scope, scope_id) where lifted_at is null` is this codebase's
    // existing precedent for the shape).
    //
    // Authorised by the singular definite: `projects-and-engagements.md` `PR-17` — a
    // project's states have "their own order and default" — and `work-items.md` `WI-4`,
    // "Initial state is the project's own default state (`state.is_default`)". A
    // project's default for new work items is one row, not a set.
    //
    // Judgment call, and the strongest one in this migration: `data-model.md` §3 lists
    // `is_default` as a column without stating the at-most-one invariant itself, and
    // this index is deliberately NOT scoped to `archived_at is null`. Archiving a state
    // is "removing" it (ADR 0011), and a removed state cannot be the initial state a
    // new work item gets (`WI-4`), so the index requires the write path to clear or
    // re-nominate `is_default` when it archives the state that holds it, rather than
    // leaving a dangling default behind. Flagged in the PR body so a reviewer can weigh
    // it against the narrower `and archived_at is null` form.
    uniqueIndex("state_project_default_unique")
      .on(table.projectId)
      .where(sql.raw("is_default")),
  ],
);

// #31 -- Workflow: the lifecycle engine (data-model.md §6, docs/03-features/workflows.md,
// ADR 0011). **Persistence only in this PR** (decision log: option (b) of #31's scope
// question) -- the four tables below match `packages/domain/src/workflow/types.ts`'s own
// already-reviewed shape exactly. This PR also adds just enough admin CRUD to create a
// workflow/version/transition set for testing (`workflow/index.ts`). It deliberately does
// NOT build the state-transition EXECUTION route (`POST /api/work-items/{key}/transition`)
// or `GET /transitions` -- that is a follow-up issue, and depends on the not-yet-built
// `approval` table (#36) for full `requires_approval`/`requires_cab` semantics. This PR's
// `requires_approval`/`approval_policy`/`requires_cab` columns are therefore schema-only:
// persisted correctly, never read or gated on by any code this PR ships.
//
// Defined here, after `stateTable`, deliberately: `workflow_transition` references
// `state_template` (below), and `work_item_type.workflow_id`'s own forward `.references()`
// (above) needs this table to exist by the time drizzle-kit resolves it -- which, being a
// lazily-invoked thunk (`AnyPgColumn`), it does regardless of file order, but keeping the
// workflow tables adjacent to the state tables they reference keeps the file's grouping
// readable.
export const workflowTable = pgTable(
  "workflow",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    // `WF-6`/`WF-7`: a brand-new workflow may exist with only a draft version, so this is
    // nullable. Circular by nature -- `workflow_version.workflow_id` (below) is NOT NULL
    // back to this row -- resolved via the same `AnyPgColumn`-typed lazy thunk this
    // codebase already uses for a genuine forward/circular reference (see
    // `work_item_type.workflow_id`'s comment above), even though `workflowVersionTable`
    // is declared a few tables below: the callback is not invoked until drizzle-kit
    // actually builds the FK, by which point the whole module has finished evaluating.
    // `onDelete: "set null"`: deleting the active version (in practice this should never
    // happen -- versions are immutable, `WF-6` -- but nothing here forbids a hard delete)
    // clears the pointer rather than cascading into deleting the workflow itself.
    activeVersionId: text("active_version_id").references(
      (): AnyPgColumn => workflowVersionTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    // data-model.md §6: "`workflow` ... **v**" -- optimistic concurrency.
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("workflow_workspaceId_idx").on(table.workspaceId),
    uniqueIndex("workflow_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
  ],
);

export const workflowVersionTable = pgTable(
  "workflow_version",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflowTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    number: integer("number").notNull(),
    // `WF-6`: null while still a draft; set the moment it is published.
    publishedAt: timestamp("published_at", { mode: "date" }),
    // data-model.md §6's `published_by` -- "people are deactivated, never deleted"
    // (§4's own convention, applied here for the same reason `work_item.assignee_id`/
    // `requester_id` are RESTRICT): a published version's own record of who published it
    // must not silently disappear.
    publishedBy: text("published_by").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("workflow_version_workflowId_idx").on(table.workflowId),
    // `WF-6`: version numbers are per-workflow, monotonic, never reused (mirrors
    // `work_item.number`'s own per-project sequence -- see that column's comment).
    uniqueIndex("workflow_version_workflow_number_unique").on(
      table.workflowId,
      table.number,
    ),
  ],
);

export const workflowTransitionTable = pgTable(
  "workflow_transition",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    versionId: text("version_id")
      .notNull()
      .references(() => workflowVersionTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // `WF-5`: null means "from any state template" (used for Cancel). `onDelete:
    // "restrict"` -- matches `state.state_template_id`'s own convention: a template a
    // transition still names cannot vanish out from under it.
    fromStateTemplateId: text("from_state_template_id").references(
      () => stateTemplateTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    toStateTemplateId: text("to_state_template_id")
      .notNull()
      .references(() => stateTemplateTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    // `WF-3`: null means all roles.
    roleId: text("role_id").references(() => roleTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // `WF-10`. Default `none`, the least surprising choice for a hand-authored row with
    // no note policy specified.
    notePolicy: text("note_policy").notNull().default("none"),
    // `WF-11`. Default `internal` -- the conservative choice: a note is hidden from a
    // customer unless a workflow designer deliberately marks it `public`. Judgment call,
    // flagged in the PR body (spec states no default for either enum).
    noteVisibility: text("note_visibility").notNull().default("internal"),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    // `WF-13`: meaningful only when `requiresApproval` is true; nullable otherwise.
    approvalPolicy: text("approval_policy"),
    requiresCab: boolean("requires_cab").notNull().default(false),
    // `WF-21`: at most one per workflow version -- see the partial unique index below.
    isReopen: boolean("is_reopen").notNull().default(false),
    // `WF-15`/`WF-19`: closed vocabularies owned by workflows.md, not re-validated by a DB
    // CHECK here -- `validateWorkflowVersion` (packages/domain) is the fail-closed check
    // for both, run by the admin CRUD before a version is ever persisted.
    guards: jsonb("guards").notNull().default(sql`'[]'::jsonb`),
    effects: jsonb("effects").notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("workflow_transition_versionId_idx").on(table.versionId),
    index("workflow_transition_fromStateTemplateId_idx").on(
      table.fromStateTemplateId,
    ),
    index("workflow_transition_toStateTemplateId_idx").on(
      table.toStateTemplateId,
    ),
    // `WF-21`: "at most one per workflow version."
    uniqueIndex("workflow_transition_version_reopen_unique")
      .on(table.versionId)
      .where(sql.raw("is_reopen")),
    check(
      "workflow_transition_note_policy_allowed",
      sql.raw(
        "note_policy = ANY (ARRAY['none'::text, 'optional'::text, 'required'::text])",
      ),
    ),
    check(
      "workflow_transition_note_visibility_allowed",
      sql.raw(
        "note_visibility = ANY (ARRAY['public'::text, 'internal'::text])",
      ),
    ),
    // Nullable -- NULL passes (Postgres treats a NULL CHECK result as passing), matching
    // this schema's existing convention for a nullable enum column (`work_item.priority`).
    check(
      "workflow_transition_approval_policy_allowed",
      sql.raw(
        "(approval_policy IS NULL) OR (approval_policy = ANY (ARRAY['any'::text, 'all'::text]))",
      ),
    ),
  ],
);

/**
 * AP-1..AP-21 durable approval decisions. `created_at` is the request instant used by
 * reminder-window arithmetic (AP-13) and blocked-transition context (AP-17). Work-item
 * deletion is the only lifecycle purge that removes approvals; deleting a referenced
 * published transition or person is restricted so an approval fact is not silently
 * rewritten or discarded.
 */
export const approvalTable = pgTable(
  "approval",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Tenant anchor (0120). Backfilled from the work item, then pinned to it by
    // approval_workspace_work_item_fk below, so an approval's workspace always equals its
    // work item's workspace. `transition_id` stays a single-column FK: workflow_transition
    // carries no workspace_id, so it cannot be tenant-anchored without a design change
    // (migration-ledger.md, "Open forward items after 0120").
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // Tenant-anchored by approval_workspace_work_item_fk (0120) on
    // (workspace_id, work_item_id) -> work_item (workspace_id, id).
    workItemId: text("work_item_id").notNull(),
    transitionId: text("transition_id")
      .notNull()
      .references(() => workflowTransitionTable.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(),
    requestedBy: text("requested_by")
      .notNull()
      .references(() => personTable.id, { onDelete: "restrict" }),
    approverId: text("approver_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "restrict" }),
    state: text("state").notNull().default("pending"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
    reminder50SentAt: timestamp("reminder_50_sent_at", { mode: "date" }),
    reminder90SentAt: timestamp("reminder_90_sent_at", { mode: "date" }),
    decidedAt: timestamp("decided_at", { mode: "date" }),
    decisionNote: text("decision_note"),
  },
  (table) => [
    index("approval_workspaceId_idx").on(table.workspaceId),
    foreignKey({
      name: "approval_workspace_work_item_fk",
      columns: [table.workspaceId, table.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    index("approval_work_item_created_idx").on(
      table.workItemId,
      table.createdAt,
    ),
    index("approval_approver_state_expiry_idx").on(
      table.approverId,
      table.state,
      table.expiresAt,
    ),
    index("approval_requester_state_idx").on(table.requestedBy, table.state),
    index("approval_transition_state_idx").on(table.transitionId, table.state),
    check(
      "approval_kind_allowed",
      sql.raw("kind = ANY (ARRAY['customer'::text, 'cab'::text])"),
    ),
    check(
      "approval_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'withdrawn'::text])",
      ),
    ),
  ],
);

// `WF-19`'s `schedule_transition` effect -- the "pending until" pattern. Carries a
// denormalised `project_id` (from the work item's own `project_id` at write time) purely
// so `from_state_id`/`to_state_id` can be composite-FK'd to `state(project_id, id)` --
// the same "a state reference must share its work item's own project" guarantee
// `work_item.state_id` itself enforces (see that column's comment; #186 S2 proved a plain
// single-column FK to `state.id` cannot see which project a state belongs to). Both
// concrete, project-scoped rows: `from_state_id` is the item's state at the moment the
// effect fired, `to_state_id` is the effect's own `to_state_template_id` already resolved
// against the item's project when the row was written (`WF-19`, `WF-2`'s resolution
// reused verbatim) -- `reminder-scan` never does a template lookup at fire time.
export const scheduledTransitionTable = pgTable(
  "scheduled_transition",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // See the table comment: denormalised from `work_item.project_id`, used only to pin
    // the two composite FKs below to the same project as `workItemId`.
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workItemId: text("work_item_id").notNull(),
    transitionId: text("transition_id")
      .notNull()
      .references(() => workflowTransitionTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    fromStateId: text("from_state_id").notNull(),
    toStateId: text("to_state_id").notNull(),
    dueAt: timestamp("due_at", { mode: "date" }).notNull(),
    state: text("state").notNull().default("pending"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    // data-model.md §6: "Index on `(due_at) where state = 'pending'`" -- `reminder-scan`'s
    // own scan predicate.
    index("scheduled_transition_dueAt_pending_idx")
      .on(table.dueAt)
      .where(sql.raw("(state = 'pending'::text)")),
    index("scheduled_transition_workItemId_idx").on(table.workItemId),
    check(
      "scheduled_transition_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'fired'::text, 'cancelled'::text])",
      ),
    ),
    // #186 S2's own lesson, applied here: a plain single-column FK on `from_state_id`/
    // `to_state_id` alone cannot see which project a `state` row belongs to, so it cannot
    // stop this row from naming a state that belongs to a DIFFERENT project than
    // `workItemId`'s own. Composite FK, same `(project_id, state_id) -> state(project_id,
    // id)` technique `work_item.state_id` itself uses -- see that column's comment for
    // the full incident this pattern was proven against. `onUpdate: "no action"` for the
    // identical #191 O1 reason: the referenced column set includes `state.project_id`,
    // which is mutable.
    foreignKey({
      columns: [table.projectId, table.fromStateId],
      foreignColumns: [stateTable.projectId, stateTable.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      columns: [table.projectId, table.toStateId],
      foreignColumns: [stateTable.projectId, stateTable.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    // Same technique, pinning `workItemId` to a work item that shares this row's own
    // `projectId` -- `workItemTable` is declared much later in this file, but (like every
    // other extra-config array in this schema) this whole callback is stored and invoked
    // lazily by drizzle, not evaluated at this `pgTable()` call, so the forward reference
    // resolves fine once the module has fully loaded. `onDelete: "cascade"` -- a deleted
    // work item takes its own pending scheduled transitions with it.
    foreignKey({
      columns: [table.projectId, table.workItemId],
      foreignColumns: [workItemTable.projectId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
  ],
);

// #191 O2 (Opus review of #186's own S5 fix) -- replaces the hand-written
// `work_item_key_alias_reject_live_collision` TRIGGER entirely. That trigger did a plain
// `SELECT ... WHERE key = NEW.old_key` EXISTS check with no lock: two ordinary concurrent
// transactions (T1 inserts `work_item.key = 'X'`, uncommitted; T2 inserts
// `work_item_key_alias.old_key = 'X'` before T1 commits) both passed the check and both
// committed -- proven live under plain READ COMMITTED, and Opus additionally proved
// SERIALIZABLE does not save it either (only one rw-antidependency edge exists, so
// Postgres's SSI has no dangerous structure to detect). A check-then-act trigger against
// another table's data can never be race-free no matter what SELECT it runs; only a real
// index can be.
//
// DESIGN: `work_item.key` and `work_item_key_alias.old_key` draw from two independent
// namespaces today, which is the root cause -- a plain UNIQUE index on either column only
// sees its own table. This table is the ONE shared home both namespaces route through, so
// Postgres's own real UNIQUE/PRIMARY KEY index -- atomic and race-free by construction, no
// application-level lock required -- is what actually enforces cross-table uniqueness:
//
//   - `key` is the PRIMARY KEY: a string is claimed here EXACTLY ONCE, ever, for the life
//     of the system. Claims are never released and never reassigned, even after the work
//     item that claimed one is deleted -- a key that has ever been live, or ever become an
//     alias, can never be reused by anyone else. This is deliberately stricter than "unique
//     at every instant": it is what closes the ALREADY-KNOWN, separately-flagged reverse
//     direction gap too (#186's own "Not done", Opus's O4) as a side effect of the same
//     mechanism, not a second fix -- a work item that reuses a retired key would need a
//     second claim row for the same `key` value, which the PRIMARY KEY simply refuses.
//   - `work_item_id` records WHICH work item originally claimed a key. Combined with the
//     `unique(key, work_item_id)` target below, this is what lets `work_item_key_alias`
//     reference a claim WITHOUT being able to reference someone else's: the composite FK
//     `work_item_key_alias(old_key, work_item_id) -> work_item_key_claim(key, work_item_id)`
//     (below) only ever matches a row where THIS SAME work_item_id is the one on record as
//     having claimed that exact key. An alias trying to claim `old_key = 'X'` while 'X' is
//     still a DIFFERENT work item's live key -- the exact scenario #186 S5 and this table
//     exist to prevent -- has no matching `(key, work_item_id)` row to reference (the only
//     row for `key = 'X'` names the OTHER work item), so the FK rejects it outright, with
//     no race window at all: existence is checked against a row that must already be
//     committed, not raced against one that might not be yet.
//
// POPULATING a claim row is the one piece that still needs code beyond a plain FK
// reference (Postgres has no way to declare "insert into this OTHER table too, but only
// once, as part of validating this row") -- `work_item`'s own hand-written trigger below
// does exactly that, and ONLY that: it performs the actual claiming INSERT directly, with
// no preceding SELECT/EXISTS check of its own, so the claim table's real PRIMARY KEY is
// still the sole arbiter of any conflict (a colliding claim insert fails with a genuine
// Postgres `unique_violation`, atomically, however many transactions race for it
// simultaneously). This is NOT the check-then-act shape the old trigger had: there is no
// check step to race against. `work_item_key_alias` gets no trigger at all -- an alias
// never mints a NEW claim, it only ever references one that must already exist from when
// its `old_key` value was originally live as SOME work item's `work_item.key` (see the
// `oldKey` column comment below).
//
// #191 N1/N2 (latent findings from the delta-confirmation pass on this same PR, closed
// here): the claiming INSERT is `ON CONFLICT ("key", work_item_id) DO NOTHING`, so
// re-inserting the EXACT SAME (key, work_item_id) pair a previous trigger run already
// committed is a no-op, not a `unique_violation` -- a conflict on `key` ALONE against a
// DIFFERENT work_item_id is a different unique index and still fails, unchanged.
//   - N2: `BEFORE ... UPDATE OF "key"` fires whenever `key` is MENTIONED in `SET`, not
//     when its value changes -- an ordinary whole-row ORM update that re-sends `key`'s
//     own current value used to re-trip this trigger's unconditional insert and fail
//     outright. Now it no-ops.
//   - N1: if the caller's own `INSERT ... ON CONFLICT DO NOTHING` on `work_item` (already
//     used elsewhere in this codebase) skips a row AFTER this BEFORE trigger already ran,
//     the claim it inserted is not rolled back by that skip -- see the migration SQL for
//     the exact mechanism. That claim permanently squats its key string either way (by
//     design: this table never un-claims anything), but before this clause even the
//     work_item_id it names could never legitimately claim that same key later, because
//     doing so would re-trip the identical unconditional insert. With this clause, that
//     one work_item_id can still take it later; a different one still can't.
export const workItemKeyClaimTable = pgTable(
  "work_item_key_claim",
  {
    key: text("key").primaryKey(),
    // Deliberately NO `.references()` here. A real FK back to `work_item.id` would make
    // this table and `work_item` reference each other in both directions (`work_item.key`
    // -> this table, this table.`work_item_id` -> `work_item.id`), and -- because every
    // `work_item` unconditionally gets a claim row via the trigger below the moment it is
    // created -- an `ON DELETE RESTRICT` here would make EVERY work item permanently
    // un-hard-deletable (you could never delete the claim first, since `work_item.key`
    // still points at it; you could never delete the work item first if this FK also
    // pointed back with RESTRICT). `ON DELETE CASCADE` would silently free a key for reuse
    // the instant its work item is hard-deleted -- exactly the "forever claimed" guarantee
    // above says this table must NOT do. So: no FK. `work_item_id` here is populated only
    // by the trigger below (always a real, just-validated work_item.id at insert time),
    // and its accuracy is not load-bearing after that -- the actual uniqueness guarantee
    // is `key`'s PRIMARY KEY, not this column. A hard-deleted work item simply leaves its
    // claim rows in place, permanently retiring those key strings -- consistent with this
    // table's whole reason for existing.
    workItemId: text("work_item_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    // FK target for both `work_item(key, id)` and `work_item_key_alias(old_key,
    // work_item_id)` below. Logically implied by `key`'s own PRIMARY KEY, but Postgres
    // requires an explicit unique constraint on the EXACT column tuple a composite FK
    // targets (the same reason `state_project_id_id_unique`/`work_item_project_id_id_unique`
    // above exist alongside their tables' own single-column PKs).
    unique("work_item_key_claim_key_work_item_id_unique").on(
      table.key,
      table.workItemId,
    ),
    index("work_item_key_claim_workItemId_idx").on(table.workItemId),
  ],
);

export const workItemTable = pgTable(
  "work_item",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // #192 (decision log 2026-09-22 "#192's tenant-attribution decision: Option A+D"):
    // denormalised from `project.workspace_id` at row-creation time (that write path is
    // #23's, not built here -- this migration only gives it the column, the shape and
    // the constraints to write into). Closes the gap the long comment previously on
    // `typeId` here described at length: `work_item` used to carry no `workspace_id` of
    // its own, so nothing could pin `type_id` to a `work_item_type` row in the SAME
    // workspace as this item's own `project_id` -- the cross-TENANT half of #186 S2,
    // which #191's Opus review judged more security-relevant than the cross-PROJECT
    // halves (`state_id`/`parent_id`) that PR already closed, because it crosses a
    // workspace boundary rather than only a project boundary within one workspace.
    //
    // Two composite FKs below both anchor on this column ("the same double-composite-FK
    // technique `state`/`parent_id` use", as this column's own removed comment put it,
    // now applied twice over):
    //
    //   1. `(workspace_id, project_id) -> project(workspace_id, id)` pins this column to
    //      the TRUE workspace of this item's own `project_id`, so the denormalised value
    //      can never drift from the project it was copied from -- without this, a
    //      trustworthy `workspace_id` would depend entirely on the write path getting it
    //      right, which is exactly the "not enforced against direct SQL, a bulk import,
    //      or any future write path that forgets to call it" gap the removed comment
    //      flagged. Intentionally redundant with the plain `project_id -> project.id` FK
    //      above (both must hold; Postgres allows both), rather than removing that
    //      existing FK -- narrower diff, and matches this migration's scope exactly.
    //   2. `(workspace_id, type_id) -> work_item_type(workspace_id, id)` is the fix #192
    //      itself asks for -- replaces the plain single-column `type_id ->
    //      work_item_type.id` FK this column used to carry (see `typeId` below), the
    //      same way `state_id`/`parent_id` replaced their own plain FKs with composite
    //      ones for #186 S2.
    //
    // Both FKs' `onUpdate` is `"no action"`, never `"cascade"` -- #191's O1 finding
    // (`state_id`'s own comment below has the full incident) proved a composite FK whose
    // referenced column set includes a mutable, non-PK column can silently cascade a
    // work item across a tenant/project boundary if that keyword is `"cascade"`. Both
    // FKs here reference `project.workspace_id` / `work_item_type.workspace_id`, which
    // are exactly that shape of column, so the same defensive default applies.
    workspaceId: text("workspace_id").notNull(),
    // #192: still `ON DELETE RESTRICT` (unchanged), but no longer a plain single-column
    // `.references()` -- see the `workspaceId` column comment above and the two
    // composite `foreignKey()` calls below for the full design. Judgment call, carried
    // over unchanged from before this migration: RESTRICT is not stated explicitly in
    // data-model.md §4, but matches this schema's existing "a referenced entity in
    // active use cannot vanish out from under its dependents" pattern
    // (`state.state_template_id`, `membership.role_id`) -- a work item type cannot be
    // deleted while items of that type still exist.
    typeId: text("type_id").notNull(),
    number: integer("number").notNull(),
    // Stored once at insert from `{project.slug}-{number}`, never regenerated for the
    // same project (data-model.md §4). A cross-project move re-keys the item -- the old
    // value moves to `work_item_key_alias` -- so `key` DOES change over the item's
    // lifetime under that one condition, which is exactly why a global unique index is
    // needed here (not stated as its own line in data-model.md's "## Indexing" list,
    // which only names `(project_id, number)`). `project_slug_unique` (migration 0064)
    // enforces uniqueness among current project rows. `project_slug_claim` (migration 0065)
    // permanently claims slugs, including after project rename or workspace hard-delete;
    // see "BACKFILL, AND ITS HONEST LIMITATION" in drizzle/0065_project_slug_claim.sql for the pre-0065 history limitation. Numbers are unique per
    // project, so the key and alias mechanism rely on both guarantees.
    //
    // #191 O2: also composite-FK'd to `work_item_key_claim(key, work_item_id)` below (see
    // that table's own comment for the full design) -- every value this column ever holds
    // must be claimed, exactly once and forever, in that shared registry, which is what
    // makes this column's uniqueness hold against `work_item_key_alias.old_key` too, not
    // just against itself.
    key: text("key").notNull(),
    title: text("title").notNull(),
    description: jsonb("description"),
    // data-model.md §4: "`ON DELETE RESTRICT` -- states are archived, never deleted out
    // from under an item."
    //
    // #186 S2: no plain `.references()` here -- deliberately. A single-column FK to
    // `state.id` alone would let this item's `state_id` point at a `state` row that
    // belongs to a DIFFERENT project than this item's own `project_id` (proven live by
    // the Opus review of PR #185). The composite `foreignKey()` in this table's extra
    // config below (`(project_id, state_id) -> state(project_id, id)`, the same
    // `user_notification_workspace_project` technique this codebase already uses for
    // pinning one row's FK target to the caller's own scope) both enforces existence
    // AND pins the state to this item's own project, so a second, narrower
    // single-column FK on top of it would be redundant, matching the precedent (which
    // gives its own scoped columns no separate single-column FK either).
    stateId: text("state_id").notNull(),
    priority: text("priority"),
    // data-model.md §4: "`ON DELETE RESTRICT` -- people are deactivated, never deleted."
    assigneeId: text("assignee_id").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // Judgment call: also RESTRICT, not spelled out in data-model.md §4. The same
    // "people are deactivated, never deleted" rule applies regardless of which role a
    // person occupies on a work item; RESTRICT keeps who filed an item from silently
    // disappearing (SET NULL was considered and rejected -- that would erase audit-
    // relevant history without an explicit decision, unlike the always-available
    // reassignment path RESTRICT forces instead). Flagged in the PR body.
    requesterId: text("requester_id").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // Judgment call: RESTRICT, not spelled out in data-model.md §4 either. Consistent
    // with the same "a referenced row cannot vanish out from under its dependents"
    // pattern used throughout this schema -- CASCADE would silently delete a
    // potentially large, unbounded subtree of children; SET NULL would silently break
    // the parent/child relationship with no signal. Work items are soft-deleted via
    // `deleted_at` in normal operation, so a real SQL DELETE here should be rare and
    // deliberate -- RESTRICT forces that to be an explicit choice (re-parent or delete
    // children first). Flagged in the PR body.
    //
    // #186 S2: no plain self-referencing `.references()` here either -- deliberately,
    // same reasoning as `state_id` above. A single-column self-FK to `work_item.id`
    // alone would let a work item's `parent_id` point at a work item in a DIFFERENT
    // project (proven live by the Opus review). The composite self-referencing
    // `foreignKey()` below (`(project_id, parent_id) -> work_item(project_id, id)`)
    // pins the parent to the SAME project as the child and subsumes plain existence,
    // so a redundant single-column FK is not added on top of it.
    //
    // #188 -- neither the FK above nor anything else here stops a work item from being
    // made its own ancestor. Two distinct guards close this, at two different
    // granularities a single mechanism cannot cover:
    //
    //   1. Direct self-parent (`parent_id = id` on THIS row) -- `work_item_parent_not_self`
    //      CHECK below. A real, atomic, race-free Postgres CHECK constraint: both columns
    //      it compares live on the one row being written, which is exactly the case a
    //      Postgres CHECK CAN express (CHECK constraints cannot reference other rows).
    //
    //   2. A multi-row cycle (A's parent is B, B's parent is A; or any longer loop) is
    //      NOT expressible as a CHECK or a plain FK -- it requires walking potentially
    //      many rows. Closed by `work_item_reject_parent_cycle`, a hand-written
    //      `BEFORE INSERT OR UPDATE OF parent_id` trigger (migration SQL; see that
    //      trigger's own comment there for the full design) that walks from the proposed
    //      new parent upward and rejects if the walk ever reaches `NEW.id`.
    //
    //   RACE ANALYSIS (matching #191 O2's rigor, since a naive check-then-act trigger is
    //   exactly the shape that broke there): a NAIVE, unlocked chain walk here (plain
    //   `SELECT`, no lock, considered and rejected) would have a REAL race a single-row
    //   check does not -- two concurrent transactions each changing a DIFFERENT row's
    //   `parent_id` (T1: A's parent := B; T2, concurrently: B's parent := A) could each
    //   read the OTHER row's pre-transaction `parent_id` under plain MVCC (neither
    //   transaction's own row lock protects a row it only READS), each conclude "no cycle
    //   from what I can see," and both commit -- producing the cycle A<->B neither one
    //   individually created. This is CLOSED, not merely reduced in probability, by the
    //   trigger actually shipped here taking a `SELECT ... FOR NO KEY UPDATE` row lock on
    //   every ancestor it visits during the walk (not just a plain SELECT): a concurrent
    //   transaction that is itself changing one of those ancestors' own `parent_id`
    //   already holds that row's lock for its own UPDATE's duration, so the walk blocks
    //   on it instead of reading a stale, about-to-change value -- it sees either that
    //   transaction's fully-committed result or, if that transaction rolls back, the true
    //   unchanged value, never a value mid-flight. Proven by a live concurrent
    //   reproduction of exactly this two-row swap in
    //   `work-item-parent-cycle-guard.test.ts`, run under plain READ COMMITTED (no
    //   reliance on the application choosing a stronger isolation level), confirming the
    //   swap is rejected rather than silently forming a cycle. An n-way concurrent
    //   attempt to close a longer cycle this way is closed the same way at each pairwise
    //   step -- and, on the interleavings where every leg ends up mutually waiting on the
    //   next before any of them can commit, becomes a genuine wait-for cycle among the
    //   transactions themselves, which Postgres's own deadlock detector resolves by
    //   aborting exactly one of them -- breaking the attempted cycle by construction, not
    //   by chance. Both outcomes (an explicit cycle rejection once a leg observes a real
    //   committed edge, and a deadlock-detector abort when a full mutual wait forms) are
    //   exercised live by the 3-way ring reproduction in the same test file. This closes
    //   the race under Postgres's DEFAULT isolation (READ COMMITTED); it does not depend
    //   on the application choosing SERIALIZABLE (the two-transaction swap above IS the
    //   classic write-skew pattern SERIALIZABLE's SSI would also catch, but #191 O2
    //   already established that this codebase does not lean on isolation-level choice
    //   for an integrity guarantee, and a longer, 3+-row
    //   cycle attempt is not obviously reducible to the two-transaction pivot SSI is
    //   proven to detect -- explicit locking during the walk is the mechanism actually
    //   relied on here, verified directly rather than assumed from isolation level).
    //
    //   #195 OS1/OS2 (mandatory Opus review) -- two non-blocking refinements to the walk,
    //   both proven live and both covered by regression tests in
    //   `work-item-parent-cycle-guard.test.ts`: (1) the lock is `FOR NO KEY UPDATE`, not
    //   `FOR UPDATE` -- strictly sufficient for the race analysis above (nothing here
    //   relies on excluding `FOR KEY SHARE`), and unlike `FOR UPDATE`, it does not
    //   conflict with the `FOR KEY SHARE` an unrelated foreign key check takes
    //   against one of these ancestors (e.g. a new `watcher` row), so that unrelated work
    //   no longer blocks for the reparent's duration. (2) the trigger now returns
    //   immediately, before the walk, when `TG_OP = 'UPDATE'` and `NEW.parent_id IS NOT
    //   DISTINCT FROM OLD.parent_id` -- the same fix #191 N2 made on the sibling
    //   `work_item_claim_key` trigger, needed because Postgres fires `UPDATE OF
    //   parent_id` on column MENTION, not value change, so an ordinary whole-row ORM
    //   update would otherwise re-run the full locking walk for a write that never
    //   touches `parent_id`.
    parentId: text("parent_id"),
    // work_item_workspace_service_fk is DEFERRABLE INITIALLY DEFERRED via migration 0223
    // so workspace cascades do not depend on FK trigger order (FK added in 0151).
    serviceId: text("service_id"),
    startDate: timestamp("start_date", { mode: "date" }),
    dueDate: timestamp("due_date", { mode: "date" }),
    // data-model.md §4: `numeric(20,10)`, for fractional manual reordering.
    position: numeric("position", { precision: 20, scale: 10 })
      .notNull()
      .default("0"),
    // estimate_point remains a nullable identifier; cycle/module FKs are migration-managed.
    estimatePointId: text("estimate_point_id"),
    // work_item_project_cycle_fk is DEFERRABLE INITIALLY DEFERRED via migration 0223
    // so workspace cascades do not depend on FK trigger order (FK added in 0148).
    cycleId: text("cycle_id"),
    // work_item_project_module_fk is DEFERRABLE INITIALLY DEFERRED via migration 0223
    // so workspace cascades do not depend on FK trigger order (FK added in 0148).
    moduleId: text("module_id"),
    slaStartedAt: timestamp("sla_started_at", { mode: "date" }),
    slaPolicyVersionId: text("sla_policy_version_id"),
    firstResponseAt: timestamp("first_response_at", { mode: "date" }),
    resolvedAt: timestamp("resolved_at", { mode: "date" }),
    // #186 S1: NOT NULL DEFAULT 'private' -- the safe default, matching
    // `organisation.default_customer_visibility`'s own `NOT NULL DEFAULT 'organisation'`
    // pattern (PR #179). Nullable/no-default here meant a naive "hide private items"
    // filter (`customer_visibility IS DISTINCT FROM 'private'`) failed OPEN on NULL or
    // any garbage string -- an item became visible to a customer by accident, not by
    // choice. No existing rows to backfill: this table has never shipped with data.
    customerVisibility: text("customer_visibility")
      .default("private")
      .notNull(),
    archivedAt: timestamp("archived_at", { mode: "date" }),
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    // data-model.md's convention: "Optimistic concurrency via `version integer not null
    // default 1` on every table two people plausibly edit at once" -- `work_item` is
    // marked **v** in data-model.md §4.
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "work_item_workspace_sla_policy_version_fk",
      columns: [table.workspaceId, table.slaPolicyVersionId],
      foreignColumns: [
        slaPolicyVersionTable.workspaceId,
        slaPolicyVersionTable.id,
      ],
    }).onDelete("restrict"),
    // "## Indexing": create index on work_item (project_id, state_id, position);
    index("work_item_projectId_stateId_position_idx").on(
      table.projectId,
      table.stateId,
      table.position,
    ),
    // "## Indexing": create unique index on work_item (project_id, number);
    uniqueIndex("work_item_project_number_unique").on(
      table.projectId,
      table.number,
    ),
    // "## Indexing": create index on work_item (assignee_id) where archived_at is null
    // and deleted_at is null;
    index("work_item_assigneeId_idx")
      .on(table.assigneeId)
      .where(sql.raw("((archived_at IS NULL) AND (deleted_at IS NULL))")),
    // "## Indexing": create index on work_item (due_date) where resolved_at is null;
    index("work_item_dueDate_idx")
      .on(table.dueDate)
      .where(sql.raw("(resolved_at IS NULL)")),
    // Portal work list: items staff shared with the customer organisation, keyset-ordered per
    // project (`CP-16`). Partial, so the private majority never enters the index.
    index("work_item_shared_project_updated_idx")
      .on(table.projectId, table.updatedAt, table.id)
      .where(
        sql.raw(
          "((customer_visibility = 'organisation'::text) AND (deleted_at IS NULL) AND (archived_at IS NULL))",
        ),
      ),
    // Global key uniqueness -- see the `key` column comment above.
    uniqueIndex("work_item_key_unique").on(table.key),
    // SV search: a normalized key prefix can use B-tree pattern matching without the
    // combined search predicate's other branches forcing a work_item scan.
    index("work_item_key_search_idx").on(
      sql`lower(${table.key}) text_pattern_ops`,
    ),
    // SV search: keep this expression byte-for-byte aligned with the plain rich-text
    // description extractor in search/canonical-repository.ts. jsonb_typeof,
    // jsonb_path_query_array and lower are immutable in PostgreSQL, so GIN can index it.
    index("work_item_description_search_idx").using(
      "gin",
      sql`lower(coalesce(case when jsonb_typeof(${table.description}) = 'string' then ${table.description} #>> '{}' else jsonb_path_query_array(${table.description}, 'lax $.**.text')::text end, '')) gin_trgm_ops`,
    ),
    index("work_item_typeId_idx").on(table.typeId),
    index("work_item_stateId_idx").on(table.stateId),
    // #192: RLS-and-purge-backstop lookups (`multi-tenancy.md`'s RLS prototype, #198's
    // purge) filter directly on `work_item.workspace_id` -- see the column's own comment.
    index("work_item_workspaceId_idx").on(table.workspaceId),
    index("work_item_requesterId_idx").on(table.requesterId),
    index("work_item_parentId_idx").on(table.parentId),
    // The frozen 0103 migration already creates this GIN trigram index. Keep it in the
    // generation schema so future Drizzle diffs preserve the existing SQL-owned index;
    // the generated search_vector column remains outside this table definition.
    index("work_item_title_trgm_idx").using(
      "gin",
      table.title.op("gin_trgm_ops"),
    ),

    // #186 S2 -- composite-FK target for the self-referencing `parent_id` composite FK
    // below, same `(scope_id, id)` technique as `state_project_id_id_unique` above and
    // `project_workspace_id_id_unique` (PR #179's `user_notification_workspace_project`
    // precedent).
    unique("work_item_project_id_id_unique").on(table.projectId, table.id),
    // Decision log 2026-09-23 ("Work-item activity gets its own `activity` table") --
    // composite-FK target for `activity.work_item_id` below, same `(scope_id, id)`
    // technique as `work_item_type_workspace_id_id_unique` above. `id` alone is already
    // a PK/unique, but Postgres requires an explicit unique constraint on the EXACT
    // column tuple a composite FK targets.
    unique("work_item_workspace_id_id_unique").on(table.workspaceId, table.id),
    // #186 S2 -- pins `state_id` to a `state` row that shares THIS item's own
    // `project_id`, closing the cross-project state leakage the Opus review proved
    // live (a plain single-column FK on `state_id` cannot see `work_item.project_id`
    // at all, so it could never have caught this).
    //
    // #191 O1 (Opus review of #186's own S2 fix): `onUpdate` is `"no action"`, NOT
    // `"cascade"` -- deliberately different from the single-column FK this replaced.
    // That FK's `ON UPDATE CASCADE` cascaded on `state.id`, which never changes, so the
    // keyword was inert. THIS FK's referenced column set includes `state.project_id`,
    // which is mutable, so the same keyword now means something else entirely: `UPDATE
    // state SET project_id = <a different workspace's project>` would cascade-rewrite
    // `work_item.project_id` too, silently moving a work item across a workspace
    // boundary with no check of its own -- proven live by the Opus review (two work
    // items moved to a different workspace's project as a side effect of a single
    // `UPDATE state` statement, still carrying their original workspace's
    // `work_item_type`). `"no action"` means that `UPDATE` is rejected outright instead
    // (verified live: `update or delete on table "state" violates foreign key
    // constraint ... still referenced from table "work_item"`) -- a state's project is
    // not something this data model has an operation for changing out from under its
    // work items, so refusing it is correct, not merely safe.
    foreignKey({
      columns: [table.projectId, table.stateId],
      foreignColumns: [stateTable.projectId, stateTable.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    // #186 S2 -- pins `parent_id` to a work item that shares THIS item's own
    // `project_id`, closing the cross-project parent leakage the Opus review proved
    // live. Self-referencing composite FK: `table` here is the fully-resolved column
    // proxy (this extra-config callback runs after every column above it is defined),
    // so no `AnyPgColumn` lazy-callback workaround is needed the way the old inline
    // single-column self-FK required.
    //
    // #191 O1: `onUpdate` is `"no action"` for the identical reason as `state_id`
    // above -- this FK's referenced column set also includes a mutable scoping column
    // (`work_item.project_id`, this table's own), so `"cascade"` here would let
    // re-projecting a PARENT work item silently drag every child across a project (and
    // potentially a workspace) boundary too. Opus's own probe found this direction
    // self-limiting in practice (a parent's `project_id` UPDATE trips over the
    // children's OWN `state_id` FK first, since a moved child would then reference a
    // state outside its new project) but flagged the resulting error as confusing
    // rather than correct-by-design; `"no action"` here makes the rejection direct and
    // attributable to the actual constraint being violated, not a side effect of a
    // different one.
    foreignKey({
      columns: [table.projectId, table.parentId],
      foreignColumns: [table.projectId, table.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    // #192 -- anchors the denormalised `workspace_id` column (see its own comment above)
    // to the TRUE workspace of this item's own `project_id`, via `project`'s existing
    // `project_workspace_id_id_unique` target. `onDelete("cascade")` matches the plain
    // `project_id -> project.id` FK above exactly (both fire on the same event; agreeing
    // cascades on the same referencing table are safe -- the second is simply a no-op
    // once the first has already removed the row) -- `"restrict"` here would instead
    // BLOCK an ordinary project deletion the existing FK already permits, which would be
    // a real behaviour regression, not a safety improvement. `onUpdate("no action")`
    // per #191's O1 lesson (this FK's referenced columns include the mutable
    // `project.workspace_id`).
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    // #192 -- the fix issue #192 itself asks for: pins `type_id` to a `work_item_type`
    // row in THIS item's own `workspace_id`, closing the cross-tenant half of #186 S2
    // (see the `workspaceId`/`typeId` column comments above for the full design and the
    // decision-log citation). `onDelete("restrict")` matches the single-column FK this
    // replaces (a work item type cannot be deleted while items of that type still
    // exist). `onUpdate("no action")` per #191's O1 lesson (this FK's referenced columns
    // include the mutable `work_item_type.workspace_id`).
    foreignKey({
      name: "work_item_workspace_type_fk",
      columns: [table.workspaceId, table.typeId],
      foreignColumns: [workItemTypeTable.workspaceId, workItemTypeTable.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    // #188 -- direct self-parenting (`parent_id = id`), case 1 of the two guards
    // described on the `parentId` column above. `IS DISTINCT FROM` (not `<>`) so a NULL
    // `parent_id` (a root item, the common case) is never compared against `id` at all --
    // `NULL IS DISTINCT FROM 'x'` is TRUE, i.e. "not the same value," which is exactly
    // "no self-parent problem here." A plain `<>` would evaluate to NULL (neither true
    // nor false) whenever `parent_id IS NULL`, and Postgres treats a NULL CHECK result as
    // PASSING -- so `<>` would happen to work here too, but `IS DISTINCT FROM` says so
    // directly instead of relying on that NULL-handling subtlety. Case 2 (a multi-row
    // cycle) is NOT expressible here -- a CHECK constraint can only compare columns on
    // the row being written, never walk to another row -- and is closed instead by the
    // `work_item_reject_parent_cycle` trigger (hand-written SQL in the migration).
    check(
      "work_item_parent_not_self",
      sql.raw("parent_id IS DISTINCT FROM id"),
    ),
    // #191 O2 -- the claim-table FK described on `work_item_key_claim` above and the
    // `key` column comment. `onUpdate("no action")`: claim rows are never updated in
    // place (see that table's comment), so this never actually fires, but the O1
    // lesson applies on principle -- never default a composite FK involving an
    // identity-like column to `"cascade"` without a specific reason. `onDelete
    // "restrict"`: a claim row cannot be deleted while a work item's live `key` still
    // points at it (in practice this never fires either, since nothing deletes a claim
    // row directly -- see that table's own comment on why it carries no FK back to
    // `work_item.id`).
    foreignKey({
      columns: [table.key, table.id],
      foreignColumns: [
        workItemKeyClaimTable.key,
        workItemKeyClaimTable.workItemId,
      ],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    // #189 S7 -- `data-model.md` Conventions: "Enumerations are Postgres enums or `CHECK`
    // constraints, never free text. **Priority** is the ordered enum
    // `low < medium < high < urgent` -- ordering is load-bearing for the customer
    // escalate-only rule and for every importer's mapping."
    //
    // The column is nullable (`text("priority")`, no default), and this CHECK keeps it
    // so: `NULL in (...)` evaluates to NULL, and Postgres treats a NULL CHECK result as
    // passing. Any non-NULL value, however, must be one of the four.
    check(
      "work_item_priority_allowed",
      sql.raw(
        "priority = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'urgent'::text])",
      ),
    ),
    // #189 S7 -- `data-model.md` §4 states `customer_visibility`
    // (`private`|`organisation`) verbatim. The column is NOT NULL DEFAULT 'private'
    // (#186 S1); this closes the other half of that finding -- a garbage string used to
    // pass the NOT NULL check and read as neither `private` nor `organisation`.
    check(
      "work_item_customer_visibility_allowed",
      sql.raw(
        "customer_visibility = ANY (ARRAY['private'::text, 'organisation'::text])",
      ),
    ),
    // #189 S9 -- `position numeric(20,10)` accepted `NaN`, which Postgres sorts greater
    // than every non-NaN value, so one bad row would head every `ORDER BY position desc`
    // and tail every `ORDER BY position asc` for ever.
    //
    // NOT the `CHECK (position = position)` the issue suggested: that is an IEEE-754
    // trick and does not work here. Postgres deviates from IEEE for `numeric` precisely
    // to keep `NaN` usable in tree indexes -- `SELECT 'NaN'::numeric = 'NaN'::numeric`
    // returns TRUE (verified live against the project's PostgreSQL 18), so a
    // self-comparison CHECK accepts `NaN` and constrains nothing. The comparison that
    // does reject it is `<> 'NaN'::numeric`.
    check(
      "work_item_position_not_nan",
      sql.raw("\"position\" <> 'NaN'::numeric"),
    ),
    // #189 S9 -- `number` was a bare `integer NOT NULL` with no positivity constraint,
    // and no trigger assigns it yet (`work_item.key`'s assignment trigger is #23's later
    // work; nothing in the schema computes `number` today), so a direct insert could
    // write `0` or a negative. `data-model.md` §4 / `work-items.md` `WI-2`: "`number`
    // comes from `project.last_work_item_number` incremented". No column of that name
    // exists yet -- the live column is `project.last_task_number`
    // (`lastTaskNumber: integer("last_task_number").notNull().default(0)`), inherited
    // from kaneo and still named for the v1 concept; #23 owns introducing the v2 name
    // and the assignment. Either way the first assignment is 1. The rendered key is
    // `{project.key}-{number}`, which must never be `...-0` or `...--1`.
    check("work_item_number_positive", sql.raw("number > 0")),
  ],
);

// The work-item journal (data-model.md S4 `activity` row; decision log 2026-09-23
// "Work-item activity gets its own `activity` table; kaneo's becomes `task_activity`").
// Every field change on a work item writes a row here (CA-6); it is never edited or
// deleted (CA-10), including when the work item is archived. Defined after
// `workItemTable` (not near `taskActivityTable` above, where it was drafted originally)
// because its composite FK below references `workItemTable.workspaceId`/`.id` directly,
// which requires that `const` to already be initialised at this point in module
// evaluation order -- the same reason `workItemTable` itself sits after `projectTable`,
// `workItemTypeTable` and `stateTable`, which its own composite FKs reference.
export const activityTable = pgTable(
  "activity",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // #192-style tenant attribution (decision log 2026-09-23, detail 1): denormalised
    // from the work item's own `workspace_id` at insert, NOT NULL, and anchored below by
    // a composite FK to `work_item (workspace_id, id)` -- the same shape #192 gave
    // `work_item.workspace_id` itself, for the same reason (RLS/purge reach filtering
    // without a join, and now also a DB-level guarantee that this column can never
    // diverge from the work item's own `workspace_id`).
    //
    // `work_item_workspace_id_id_unique` (added on `workItemTable` above, in this same
    // migration, following the `work_item_type_workspace_id_id_unique` precedent) is the
    // composite FK's target -- `work_item` previously carried no `UNIQUE (workspace_id,
    // id)`, only `UNIQUE (project_id, id)` (`work_item_project_id_id_unique`); #192/#191
    // composite-scoped `type_id`/`state_id`/`parent_id` against `project_id` and
    // `work_item_type.workspace_id`, never against a `work_item (workspace_id, id)`
    // target, so this is the first FK to need it.
    workspaceId: text("workspace_id").notNull(),
    workItemId: text("work_item_id").notNull(),
    actorId: text("actor_id"),
    // data-model.md Conventions: "`actor_type` accompanies every `actor_id`: `person |
    // automation | system | api_key`" (events.md).
    actorType: text("actor_type").notNull(),
    verb: text("verb").notNull(),
    field: text("field"),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    payload: jsonb("payload"),
    // CA-7: "An unmapped verb or field is `internal` -- adding a field later fails
    // closed." Default matches that fail-closed rule exactly.
    visibility: text("visibility").notNull().default("internal"),
    // Nullable; no FK. data-model.md S4 names this column `null` with no target table,
    // and `workflow_version` (S6) is not part of this PR's scope -- see "Not done".
    workflowVersionId: text("workflow_version_id"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    // Decision log 2026-09-23, detail 2: an internal tie-break for rows sharing one
    // `created_at`, never a reference, never in an API response, never a primary key --
    // the named exception to "surrogate ids are never sequential" (Conventions).
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    // 0198 (P6 import): `'imported'` marks a row written by an import run, whose `created_at`
    // is the SOURCE system's time (IM-6); `imported_at` is when TaskDesk actually wrote it.
    // Native rows keep both null.
    origin: text("origin"),
    importedAt: timestamp("imported_at", { mode: "date" }),
  },
  (table) => [
    check("activity_origin_allowed", sql`${table.origin} IN ('imported')`),
    check(
      "activity_origin_import_time",
      sql`(${table.origin} IS NULL) = (${table.importedAt} IS NULL)`,
    ),
    // "## Indexing": create index on activity (work_item_id, created_at desc); `seq`
    // added as an explicit tiebreak for rows sharing one `created_at` (decision log
    // 2026-09-23, detail 2).
    index("activity_work_item_id_created_at_idx").on(
      table.workItemId,
      table.createdAt.desc(),
      table.seq.desc(),
    ),
    index("activity_work_item_imported_created_idx")
      .on(table.workItemId, table.createdAt)
      .where(sql`verb = 'created' AND origin = 'imported'`),
    index("activity_workspaceId_idx").on(table.workspaceId),
    unique("activity_seq_unique").on(table.seq),
    check(
      "activity_visibility_allowed",
      sql.raw("visibility = ANY (ARRAY['public'::text, 'internal'::text])"),
    ),
    // Decision log 2026-09-23, "Activity addendum: ON DELETE CASCADE, and Postgres 16
    // stays supported" (S1 of PR #275's mandatory Opus 5.5 security review,
    // `docs/07-planning/security-reviews/275-work-item-activity-table.md`). Pins
    // `work_item_id` to a `work_item` row that shares THIS row's own `workspace_id` --
    // closes the cross-tenant gap a plain single-column FK on `work_item_id` cannot see.
    // Same `(scope_id, id)` composite-FK technique #192/#186 S2 use elsewhere
    // (`work_item.state_id`/`type_id`/`parent_id`). `onUpdate("no action")`, never
    // `"cascade"`, per #191's O1 finding: this FK's referenced column set includes the
    // mutable `work_item.workspace_id`, so `"cascade"` on UPDATE here could silently
    // move an activity row across a tenant boundary if that column were ever updated
    // elsewhere.
    //
    // `onDelete("cascade")` -- CHANGED from `"restrict"` in this PR's first round, which
    // reasoned "work items are soft-deleted, never hard-deleted, so this should never
    // actually fire." That premise was false, proven live by the Opus review: work items
    // ARE hard-deleted today, by cascade, on every existing tenant-deletion path --
    // `delete-workspace.ts` (workspace delete -> project -> work_item), sole-owner
    // `delete-account-data.ts` (same cascade), and #198's future purge of an
    // expired-hold project. With `RESTRICT`, a single activity row made every one of
    // those deletes fail outright (reproduced live: `update or delete on table
    // "work_item" violates ... RESTRICT`), which means any workspace that had ever had a
    // work item could never be deleted again once #271 starts writing rows. `CASCADE`
    // fixes that: deleting a work item's tenant deletes its journal with it.
    // `data-model.md` S4's "activity is the journal, retained forever" means it has no
    // TIME-based purge of its own -- it does not mean the journal outlives the hard
    // deletion of the tenant it belongs to. Legal hold (#198) is the mechanism that stops
    // a deletion outright when data must be kept; this FK is not that mechanism.
    foreignKey({
      columns: [table.workspaceId, table.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
  ],
);

// `data-model.md` §4, issue #27: the work-item-scoped comment stream (`comments-and-
// activity.md`). Created under the name `comment` -- freed by the rename of kaneo's
// original table to `task_comment` immediately above -- following the same "own table,
// own name" precedent `activity`/`task_activity` set (decision log 2026-09-23, migration
// 0066).
//
// `author_id`/`actor_type` carry NO foreign key, deliberately mirroring `activityTable`'s
// own `actor_id`/`actor_type` columns immediately above: `person` (P1's foundational
// identity schema, decision log 2026-09-16) is "deliberately NOT wired to any
// route/policy/resolveIdentity yet", and no route in this codebase resolves a `person`
// row from a request today -- every write path here (`work-item/index.ts`'s
// `resolveActor`) uses the raw `userId` (or, for a system/automation actor, no user at
// all) as the actor identity. Adding a real FK here, before that wiring lands, would
// either force this table to reference `user` instead of `person` (wrong target once
// identity IS wired) or reference `person` for an id that is not actually a `person.id`
// today (a live constraint violation on every insert). Matches the same judgment call
// this codebase already made once, in the same file, for the same reason.
export const commentTable = pgTable(
  "comment",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Same #192-style denormalisation `activityTable.workspaceId` uses immediately
    // above, for the same reason: reach-filtering and purge without a join, and a
    // DB-level guarantee (the composite FK below) that this can never drift from the
    // work item's own `workspace_id`.
    workspaceId: text("workspace_id").notNull(),
    workItemId: text("work_item_id").notNull(),
    authorId: text("author_id"),
    // data-model.md Conventions: "`actor_type` accompanies every `actor_id`" -- same
    // vocabulary as `activity.actor_type` (`person | automation | system | api_key`).
    actorType: text("actor_type").notNull(),
    // CA-18: "Deleting ... clears the body" -- nullable so the delete path can null it
    // out while keeping the row, its author and its position (the tombstone). `NOT NULL`
    // at the application layer for every LIVE (non-deleted) comment; only the delete path
    // is ever allowed to null it.
    body: jsonb("body"),
    // CA-1: "Visibility is chosen explicitly at composition" -- `NOT NULL`, no
    // application-level default (a caller must always say which). The `'internal'`
    // column default is the same fail-closed backstop `activity.visibility` carries for
    // a writer that bypasses the normal application path (e.g. a future raw-SQL import),
    // never a value the normal create-comment path is allowed to rely on.
    visibility: text("visibility").default("internal").notNull(),
    // CA-6: "links a transition note to its transition" -- nullable, no value on an
    // ordinary comment. `ON DELETE SET NULL`: the comment (and the customer-facing text
    // it carries) must survive even if its linked activity row is ever removed (e.g. a
    // future purge of a narrower class of activity row) -- unlike `activity` itself,
    // which cascades with its work item, a comment's own lifecycle is independent of any
    // one activity row it happens to reference.
    activityId: text("activity_id").references(() => activityTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    editedAt: timestamp("edited_at", { mode: "date" }),
    // CA-18's tombstone: the row, its author and its position survive; the body is not
    // rendered once `deletedAt` is set. `deletedBy` carries no FK, same reasoning as
    // `authorId` above.
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    deletedBy: text("deleted_by"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // 0198 (P6 import): same imported-origin marker as `activity`.
    origin: text("origin"),
    importedAt: timestamp("imported_at", { mode: "date" }),
  },
  (table) => [
    check("comment_origin_allowed", sql`${table.origin} IN ('imported')`),
    check(
      "comment_origin_import_time",
      sql`(${table.origin} IS NULL) = (${table.importedAt} IS NULL)`,
    ),
    index("comment_work_item_id_created_at_idx").on(
      table.workItemId,
      table.createdAt,
    ),
    index("comment_workspaceId_idx").on(table.workspaceId),
    // P1R2-8 (0205): trigram index for the work-item search comment branch; the expression
    // and predicate mirror `commentBodyText` in search/canonical-repository.ts. fastupdate is off
    // (0210) so a bulk comment insert (e.g. an import) cannot leave a pending list that slows
    // rare-term searches past SV-5 until autovacuum runs.
    index("comment_body_search_idx")
      .using(
        "gin",
        sql`lower(coalesce(case when jsonb_typeof(${table.body}) = 'string' then ${table.body} #>> '{}' else jsonb_path_query_array(${table.body}, 'lax $.**.text')::text end, '')) gin_trgm_ops`,
      )
      .with({ fastupdate: false })
      .where(sql`${table.deletedAt} IS NULL AND ${table.body} IS NOT NULL`),
    check(
      "comment_visibility_allowed",
      sql.raw("visibility = ANY (ARRAY['public'::text, 'internal'::text])"),
    ),
    // Same composite-FK technique as `activityTable.workspaceId`/`.workItemId` above,
    // for the identical cross-tenant reason (a plain single-column FK on `work_item_id`
    // cannot see a `workspace_id` mismatch). `ON DELETE CASCADE` matches `activity`'s own
    // precedent -- a hard-deleted work item takes its comments with it, the same as its
    // journal.
    foreignKey({
      columns: [table.workspaceId, table.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
  ],
);

// CA-17: one row per edit, rendering the "edited" hover history. `number` is the
// per-comment edit sequence (1, 2, 3, ...), assigned by the writer, not the database --
// no identity/sequence column of its own, unlike `activity.seq`, because this number IS
// meant to be user-facing (edit 1, edit 2, ...), unlike that internal tiebreak.
export const commentVersionTable = pgTable(
  "comment_version",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    commentId: text("comment_id")
      .notNull()
      .references(() => commentTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    number: integer("number").notNull(),
    body: jsonb("body").notNull(),
    editedBy: text("edited_by"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("comment_version_comment_id_idx").on(table.commentId),
    unique("comment_version_comment_id_number_unique").on(
      table.commentId,
      table.number,
    ),
  ],
);

// CA-19/CA-20: reusable composer snippets. Workspace-scoped -- `data-model.md` §4 names
// no project scope for this table.
export const cannedResponseTable = pgTable(
  "canned_response",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    body: jsonb("body").notNull(),
    visibilityDefault: text("visibility_default").default("internal").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("canned_response_workspaceId_idx").on(table.workspaceId),
    unique("canned_response_workspace_id_name_unique").on(
      table.workspaceId,
      table.name,
    ),
    check(
      "canned_response_visibility_default_allowed",
      sql.raw(
        "visibility_default = ANY (ARRAY['public'::text, 'internal'::text])",
      ),
    ),
  ],
);

export const serviceCalendarTable = pgTable(
  "service_calendar",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key")
      .notNull()
      .default(sql`'catalogue_' || replace(gen_random_uuid()::text, '-', '')`),
    name: text("name").notNull(),
    timezone: text("timezone").notNull(),
    windows: jsonb("windows").notNull(),
    holidays: jsonb("holidays").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "service_calendar_key_shape",
      sql`${table.key} ~ '^[a-z0-9][a-z0-9_-]{0,63}$'`,
    ),
    uniqueIndex("service_calendar_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    index("service_calendar_workspace_name_id_idx").on(
      table.workspaceId,
      table.name,
      table.id,
    ),
    unique("service_calendar_workspace_id_id_unique").on(
      table.workspaceId,
      table.id,
    ),
  ],
);

export const slaPolicyTable = pgTable(
  "sla_policy",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key")
      .notNull()
      .default(sql`'catalogue_' || replace(gen_random_uuid()::text, '-', '')`),
    name: text("name").notNull(),
    description: text("description"),
    activeVersionId: text("active_version_id").references(
      (): AnyPgColumn => slaPolicyVersionTable.id,
      { onDelete: "restrict" },
    ),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "sla_policy_key_shape",
      sql`${table.key} ~ '^[a-z0-9][a-z0-9_-]{0,63}$'`,
    ),
    uniqueIndex("sla_policy_workspace_key_unique").on(
      table.workspaceId,
      table.key,
    ),
    unique("sla_policy_workspace_id_id_unique").on(table.workspaceId, table.id),
    foreignKey({
      name: "sla_policy_active_version_workspace_policy_fk",
      columns: [table.workspaceId, table.id, table.activeVersionId],
      foreignColumns: [
        slaPolicyVersionWorkspaceColumn(),
        slaPolicyVersionPolicyIdColumn(),
        slaPolicyVersionIdColumn(),
      ],
    }),
    check("sla_policy_version_positive", sql.raw("version > 0")),
  ],
);

export const slaPolicyVersionTable = pgTable(
  "sla_policy_version",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    policyId: text("policy_id").notNull(),
    number: integer("number").notNull(),
    calendarId: text("calendar_id").notNull(),
    atRiskThresholdPct: integer("at_risk_threshold_pct").notNull(),
    effectiveFrom: timestamp("effective_from", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "sla_policy_version_workspace_policy_fk",
      columns: [table.workspaceId, table.policyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("cascade"),
    foreignKey({
      name: "sla_policy_version_workspace_calendar_fk",
      columns: [table.workspaceId, table.calendarId],
      foreignColumns: [
        serviceCalendarTable.workspaceId,
        serviceCalendarTable.id,
      ],
    }).onDelete("restrict"),
    unique("sla_policy_version_workspace_policy_id_unique").on(
      table.workspaceId,
      table.policyId,
      table.id,
    ),
    unique("sla_policy_version_workspace_id_unique").on(
      table.workspaceId,
      table.id,
    ),
    unique("sla_policy_version_policy_id_unique").on(table.policyId, table.id),
    unique("sla_policy_version_policy_number_unique").on(
      table.policyId,
      table.number,
    ),
    uniqueIndex("sla_policy_version_one_draft_unique")
      .on(table.policyId)
      .where(sql.raw("(effective_from IS NULL)")),
    check("sla_policy_version_number_positive", sql.raw("number > 0")),
    check(
      "sla_policy_version_threshold_allowed",
      sql.raw("(at_risk_threshold_pct >= 1) AND (at_risk_threshold_pct <= 99)"),
    ),
  ],
);

export const slaGoalTable = pgTable(
  "sla_goal",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    versionId: text("version_id").notNull(),
    metric: text("metric", {
      enum: ["first_response", "resolution"],
    }).notNull(),
    workItemTypeId: text("work_item_type_id").notNull(),
    priority: text("priority", {
      enum: ["low", "medium", "high", "urgent"],
    }).notNull(),
    targetMinutes: integer("target_minutes").notNull(),
  },
  (table) => [
    foreignKey({
      name: "sla_goal_workspace_version_fk",
      columns: [table.workspaceId, table.versionId],
      foreignColumns: [
        slaPolicyVersionTable.workspaceId,
        slaPolicyVersionTable.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "sla_goal_workspace_type_fk",
      columns: [table.workspaceId, table.workItemTypeId],
      foreignColumns: [workItemTypeTable.workspaceId, workItemTypeTable.id],
    }).onDelete("restrict"),
    unique("sla_goal_version_metric_type_priority_unique").on(
      table.versionId,
      table.metric,
      table.workItemTypeId,
      table.priority,
    ),
    check("sla_goal_target_minutes_positive", sql.raw("target_minutes > 0")),
    check(
      "sla_goal_metric_allowed",
      sql.raw(
        "metric = ANY (ARRAY['first_response'::text, 'resolution'::text])",
      ),
    ),
    check(
      "sla_goal_priority_allowed",
      sql.raw(
        "priority = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'urgent'::text])",
      ),
    ),
  ],
);

export const workItemKeyAliasTable = pgTable(
  "work_item_key_alias",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Must be unique globally, same reasoning as `work_item.key` above: the redirect
    // this table implements only works if an old key unambiguously resolves to one
    // work item. Not spelled out as "unique" in data-model.md §4's abbreviated column
    // list -- judgment call, flagged in the PR body.
    //
    // #186 S5 / #191 O2: uniqueness within THIS table is not the whole story -- without
    // more, `old_key` and `work_item.key` are independent namespaces, so an alias could
    // be created whose value collides with a currently-live `work_item.key` (proven
    // live by the original #185 Opus review). #186's first attempt at closing this used
    // a hand-written trigger doing a plain `EXISTS` check against `work_item`; a
    // follow-up review (#191) proved that check-then-act shape has an unlocked
    // TOCTOU race that holds even under SERIALIZABLE isolation, and replaced it with
    // the composite FK below, into the shared `work_item_key_claim` registry (see that
    // table's own comment for the full design) -- a real UNIQUE/PRIMARY KEY index,
    // race-free by construction, rather than a trigger racing against another table's
    // uncommitted writes.
    oldKey: text("old_key").notNull(),
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("work_item_key_alias_oldKey_unique").on(table.oldKey),
    // Search aliases case-insensitively; unlike the uniqueness index above, this
    // matches lower(old_key) = the normalized query exactly.
    index("work_item_alias_search_idx").on(sql`lower(${table.oldKey})`),
    index("work_item_key_alias_workItemId_idx").on(table.workItemId),
    // #191 O2 -- `old_key` may only reference a claim ALREADY on record as having been
    // claimed by THIS SAME `work_item_id`. An alias attempting to retire a key that is
    // still a DIFFERENT work item's live key (the exact #186 S5 scenario) has no
    // matching `(key, work_item_id)` row to reference -- the only claim row for that
    // key names the other work item -- so this FK rejects it outright, with no
    // trigger, no lock, and no race window: the composite FK is checked against a
    // committed row that must already exist, never against one raced into existing.
    foreignKey({
      columns: [table.oldKey, table.workItemId],
      foreignColumns: [
        workItemKeyClaimTable.key,
        workItemKeyClaimTable.workItemId,
      ],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
  ],
);

export const watcherTable = pgTable(
  "watcher",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // A person watching a work item is a subscription, not authored history -- cascade
    // on person delete (matching `membership.person_id`'s convention), unlike
    // `work_item.assignee_id`/`requester_id`'s RESTRICT above.
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    source: text("source").notNull(),
    muted: boolean("muted").default(false).notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    // A person watches a work item at most once -- not spelled out in data-model.md §4,
    // but obviously required to prevent duplicate watch rows. Judgment call, flagged in
    // the PR body.
    uniqueIndex("watcher_workItemId_personId_unique").on(
      table.workItemId,
      table.personId,
    ),
    index("watcher_personId_idx").on(table.personId),
    // #189 S7 -- `data-model.md` §4 states `source` (`explicit`|`implicit`) verbatim.
    check(
      "watcher_source_allowed",
      sql.raw("source = ANY (ARRAY['explicit'::text, 'implicit'::text])"),
    ),
  ],
);

// P2 request catalogue and intake persistence (request-types-and-catalogue.md;
// intake-queue.md). The opaque `key` is independent from the database id and unique
// across the instance because it is the portal's stable route identifier.
export const requestTypeGroupOrderTable = pgTable(
  "request_type_group_order",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaceTable.id, { onDelete: "cascade" }),
    orderedGroups: text("ordered_groups").array().notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "request_type_group_order_version_positive",
      sql`${table.version} > 0`,
    ),
  ],
);

export const requestTypeTable = pgTable(
  "request_type",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    key: text("key").notNull().unique("request_type_key_unique"),
    name: text("name").notNull(),
    description: text("description"),
    icon: text("icon"),
    group: text("group").notNull(),
    workItemTypeId: text("work_item_type_id").notNull(),
    defaultProjectId: text("default_project_id"),
    formSchema: jsonb("form_schema").notNull(),
    slaPolicyId: text("sla_policy_id"),
    defaultAssigneeId: text("default_assignee_id").references(
      () => personTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    autoAccept: boolean("auto_accept").notNull().default(false),
    customerVisible: boolean("customer_visible").notNull().default(false),
    forcePrivate: boolean("force_private").notNull().default(false),
    published: boolean("published").notNull().default(false),
    position: integer("position").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "request_type_workspace_default_project_fk",
      columns: [table.workspaceId, table.defaultProjectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "request_type_workspace_work_item_type_fk",
      columns: [table.workspaceId, table.workItemTypeId],
      foreignColumns: [workItemTypeTable.workspaceId, workItemTypeTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "request_type_workspace_sla_policy_fk",
      columns: [table.workspaceId, table.slaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
    index("request_type_workspace_position_idx").on(
      table.workspaceId,
      table.position,
      table.id,
    ),
    unique("request_type_workspace_id_id_unique").on(
      table.workspaceId,
      table.id,
    ),
    check("request_type_version_positive", sql.raw("version > 0")),
    check("request_type_position_nonnegative", sql.raw('"position" >= 0')),
  ],
);

export const requestTypeVersionTable = pgTable(
  "request_type_version",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    requestTypeId: text("request_type_id")
      .notNull()
      .references(() => requestTypeTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    number: integer("number").notNull(),
    formSchema: jsonb("form_schema").notNull(),
    workItemTypeId: text("work_item_type_id").notNull(),
    defaultProjectId: text("default_project_id"),
    slaPolicyId: text("sla_policy_id"),
    autoAccept: boolean("auto_accept").notNull().default(false),
    defaultAssigneeId: text("default_assignee_id").references(
      () => personTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    effectiveFrom: timestamp("effective_from", {
      mode: "date",
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "request_type_version_workspace_request_type_fk",
      columns: [table.workspaceId, table.requestTypeId],
      foreignColumns: [requestTypeTable.workspaceId, requestTypeTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "request_type_version_workspace_default_project_fk",
      columns: [table.workspaceId, table.defaultProjectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "request_type_version_workspace_work_item_type_fk",
      columns: [table.workspaceId, table.workItemTypeId],
      foreignColumns: [workItemTypeTable.workspaceId, workItemTypeTable.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "request_type_version_workspace_sla_policy_fk",
      columns: [table.workspaceId, table.slaPolicyId],
      foreignColumns: [slaPolicyWorkspaceColumn(), slaPolicyIdColumn()],
    }).onDelete("restrict"),
    unique("request_type_version_request_type_number_unique").on(
      table.requestTypeId,
      table.number,
    ),
    unique("request_type_version_request_type_id_unique").on(
      table.requestTypeId,
      table.id,
    ),
    index("request_type_version_effective_idx").on(
      table.requestTypeId,
      table.effectiveFrom.desc(),
    ),
  ],
);

export const organisationRequestTypeTable = pgTable(
  "organisation_request_type",
  {
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    requestTypeId: text("request_type_id")
      .notNull()
      .references(() => requestTypeTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.requestTypeId] }),
    index("organisation_request_type_request_type_idx").on(table.requestTypeId),
  ],
);

/**
 * Which organisations the boot seed has already offered a General request type, so an
 * organisation's unassignment sticks while one onboarded later is still offered it.
 */
export const generalRequestTypeOfferTable = pgTable(
  "general_request_type_offer",
  {
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    requestTypeId: text("request_type_id")
      .notNull()
      .references(() => requestTypeTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    offeredAt: timestamp("offered_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.organisationId, table.requestTypeId] }),
    index("general_request_type_offer_request_type_idx").on(
      table.requestTypeId,
    ),
  ],
);

export const submissionTable = pgTable(
  "submission",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    number: serial("number").notNull().unique("submission_number_unique"),
    organisationId: text("organisation_id")
      .notNull()
      .references(() => organisationTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    requesterId: text("requester_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    requestTypeId: text("request_type_id").notNull(),
    requestTypeVersionId: text("request_type_version_id").notNull(),
    formData: jsonb("form_data").notNull(),
    state: text("state").notNull().default("new"),
    submittedAt: timestamp("submitted_at", {
      mode: "date",
      withTimezone: true,
    }),
    claimedBy: text("claimed_by").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    claimedAt: timestamp("claimed_at", { mode: "date", withTimezone: true }),
    customerVisibility: text("customer_visibility")
      .notNull()
      .default("private"),
    workItemId: text("work_item_id").references(() => workItemTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // Project the customer raised the request in (free-form tickets, 0241). Null on rows from
    // before it existed and on organisation-level types: reach then derives as it always did.
    // RESTRICT: nulling it on a project purge would widen a pending request to the organisation.
    projectId: text("project_id").references(() => projectTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    // IQ-15: when the current `clarifying` period began (the clock `reminder-scan` measures
    // against `instance_setting.clarification_window_days`). Set on every staff clarification
    // and cleared by the customer's reply (IQ-13). `updated_at` cannot serve: a claim or any
    // other write would restart the window.
    clarifyingSince: timestamp("clarifying_since", {
      mode: "date",
      withTimezone: true,
    }),
    // IQ-15: set only by the system's auto-decline. Only an auto-declined submission is
    // reopenable by the customer; a staff decline (IQ-16) leaves this null and is final for
    // them (decision log 2026-09-25). Cleared again when the customer reopens.
    autoDeclinedAt: timestamp("auto_declined_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    version: integer("version").notNull().default(1),
  },
  (table) => [
    foreignKey({
      name: "submission_request_type_version_fk",
      columns: [table.requestTypeId, table.requestTypeVersionId],
      foreignColumns: [
        requestTypeVersionTable.requestTypeId,
        requestTypeVersionTable.id,
      ],
    }).onDelete("restrict"),
    index("submission_organisation_created_idx").on(
      table.organisationId,
      table.createdAt.desc(),
    ),
    index("submission_requester_created_idx").on(
      table.requesterId,
      table.createdAt.desc(),
    ),
    index("submission_state_created_idx").on(
      table.state,
      table.createdAt.desc(),
    ),
    index("submission_project_idx")
      .on(table.projectId)
      .where(sql.raw("(project_id IS NOT NULL)")),
    check("submission_number_positive", sql.raw("number > 0")),
    check(
      "submission_auto_declined_state_consistent",
      sql.raw("(auto_declined_at IS NULL) OR (state = 'declined'::text)"),
    ),
    // `reminder-scan` selects clarifying rows past their window; keeps that scan indexed.
    index("submission_clarifying_since_idx")
      .on(table.clarifyingSince)
      .where(sql.raw("(state = 'clarifying'::text)")),
    check("submission_version_positive", sql.raw("version > 0")),
    check(
      "submission_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['draft'::text, 'new'::text, 'clarifying'::text, 'accepted'::text, 'declined'::text, 'duplicate'::text, 'withdrawn'::text])",
      ),
    ),
    check(
      "submission_submitted_at_state_consistent",
      sql.raw(
        "((state = 'draft'::text) AND (submitted_at IS NULL)) OR ((state <> 'draft'::text) AND (submitted_at IS NOT NULL))",
      ),
    ),
    check(
      "submission_customer_visibility_allowed",
      sql.raw(
        "customer_visibility = ANY (ARRAY['private'::text, 'organisation'::text])",
      ),
    ),
    check(
      "submission_claim_pair",
      sql.raw("(claimed_by IS NULL) = (claimed_at IS NULL)"),
    ),
  ],
);

export const submissionMessageTable = pgTable(
  "submission_message",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    submissionId: text("submission_id")
      .notNull()
      .references(() => submissionTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    // Null only for a `system` message (0207, IQ-15 auto-decline).
    authorId: text("author_id").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    actorType: text("actor_type").notNull(),
    body: text("body").notNull(),
    reasonCode: text("reason_code"),
    reasonParams: jsonb("reason_params").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("submission_message_thread_idx").on(
      table.submissionId,
      table.createdAt,
      table.id,
    ),
    check(
      "submission_message_actor_type_allowed",
      sql.raw(
        "actor_type = ANY (ARRAY['customer'::text, 'triager'::text, 'system'::text])",
      ),
    ),
    check(
      "submission_message_system_author",
      sql.raw("(actor_type = 'system') = (author_id IS NULL)"),
    ),
    check(
      "submission_message_reason_code_allowed",
      sql.raw(
        "(reason_code IS NULL AND reason_params IS NULL) OR (actor_type = 'system' AND reason_code IN ('clarification_window_expired'))",
      ),
    ),
  ],
);

export const requestParticipantTable = pgTable(
  "request_participant",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workItemId: text("work_item_id").references(() => workItemTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    submissionId: text("submission_id").references(() => submissionTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    addedBy: text("added_by")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("request_participant_person_idx").on(table.personId),
    uniqueIndex("request_participant_work_item_person_unique")
      .on(table.workItemId, table.personId)
      .where(sql.raw("(work_item_id IS NOT NULL)")),
    uniqueIndex("request_participant_submission_person_unique")
      .on(table.submissionId, table.personId)
      .where(sql.raw("(submission_id IS NOT NULL)")),
    check(
      "request_participant_one_parent",
      sql.raw("(work_item_id IS NULL) <> (submission_id IS NULL)"),
    ),
  ],
);

// CP-9 (`data-model.md`: `satisfaction_rating`): a customer's rating of a resolution, one per
// `(work_item_id, person_id)`; the portal lets only the requester rate, so it is one per request.
// The rating can be changed (an upsert that advances `updated_at`) within
// `instance_setting.reopen_window_days` of the resolution. The 1..5 scale is the CSAT standard;
// the contract names only "a simple scale", so it is the single decision point for a later change.
export const satisfactionRatingTable = pgTable(
  "satisfaction_rating",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    score: integer("score").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("satisfaction_rating_work_item_person_unique").on(
      table.workItemId,
      table.personId,
    ),
    index("satisfaction_rating_person_idx").on(table.personId),
    check(
      "satisfaction_rating_score_range",
      sql.raw("score >= 1 AND score <= 5"),
    ),
    check(
      "satisfaction_rating_comment_length",
      sql.raw(
        "(comment IS NULL) OR ((char_length(comment) >= 1) AND (char_length(comment) <= 2000))",
      ),
    ),
  ],
);

// Issue #28 (attachments) -- `attachments.md`/`data-model.md` §4. Additive: no existing
// table is altered, so this table carries no data before this migration.
//
// `work_item_id | comment_id | submission_id` is the three-way exclusive attachment
// parent. Each parent is retained with its owning history.
export const attachmentTable = pgTable(
  "attachment",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    // Denormalised at insert, same #192-style shape `work_item.workspace_id` and
    // `activity.workspace_id` already use, for the same reason (attachment-gc's
    // legal-hold check and the per-organisation storage-quota sum both need it without
    // a join). Composite-FK'd to `work_item (workspace_id, id)` below, same technique
    // `activityTable` uses.
    workspaceId: text("workspace_id").notNull(),
    // Null = internal (an internal-only workspace has no customer organisation).
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      { onDelete: "restrict", onUpdate: "cascade" },
    ),
    workItemId: text("work_item_id"),
    commentId: text("comment_id").references(() => commentTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    submissionId: text("submission_id").references(() => submissionTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    submissionFieldKey: text("submission_field_key"),
    objectKey: text("object_key").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    state: text("state").notNull().default("pending"),
    customerVisible: boolean("customer_visible").notNull().default(false),
    uploadedBy: text("uploaded_by").references(() => personTable.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    deletedAt: timestamp("deleted_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("attachment_workItemId_idx").on(table.workItemId),
    index("attachment_workspaceId_idx").on(table.workspaceId),
    // `attachments.md`: "A partial index on `state = 'pending'` backs the hourly
    // cleanup" (`attachment-pending-cleanup`, background-jobs.md).
    index("attachment_pending_idx")
      .on(table.state)
      .where(sql.raw("(state = 'pending'::text)")),
    // `data-model.md`'s own "Indexing" section for `attachment`: a `(workspace_id,
    // state)` composite (workspace-scoped state listing) and `(organisation_id)` partial
    // (the per-organisation storage-quota sum).
    index("attachment_workspaceId_state_idx").on(
      table.workspaceId,
      table.state,
    ),
    index("attachment_organisationId_idx")
      .on(table.organisationId)
      .where(sql.raw("(organisation_id IS NOT NULL)")),
    check(
      "attachment_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'ready'::text, 'deleted'::text])",
      ),
    ),
    // `attachments.md`'s data section: "`work_item_id` | `comment_id` | `submission_id`
    // (CHECK exactly one)".
    check(
      "attachment_exactly_one_parent",
      sql.raw(
        "((\nCASE\n    WHEN (work_item_id IS NOT NULL) THEN 1\n    ELSE 0\nEND +\nCASE\n    WHEN (comment_id IS NOT NULL) THEN 1\n    ELSE 0\nEND) +\nCASE\n    WHEN (submission_id IS NOT NULL) THEN 1\n    ELSE 0\nEND) = 1",
      ),
    ),
    // Tenant-safe composite FK, same `(workspace_id, id)` technique `activityTable`
    // uses against the same target unique index (`work_item_workspace_id_id_unique`).
    // `onUpdate("no action")`, never `"cascade"`, for the identical reason
    // `activityTable`'s own comment gives (a composite FK whose referenced columns
    // include the mutable `work_item.workspace_id` must not cascade an UPDATE across a
    // tenant boundary). `onDelete("cascade")`: a work item's attachments do not
    // survive its own hard delete, matching `activityTable`'s precedent exactly.
    foreignKey({
      columns: [table.workspaceId, table.workItemId],
      foreignColumns: [workItemTable.workspaceId, workItemTable.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
  ],
);

// `audit_log` -- data-model.md S11's row, and its own section "The audit hash chain"
// (issue #37, first slice: table + writer only, no routes/UI, nothing wired into a
// mutation yet). `AU-3`: "Append-only. No API can update or delete a row ... the
// application's own database role holds no UPDATE/DELETE grant on audit_log." That
// grant-based mechanism is NOT expressible in this deployment shape today (disclosed
// in this PR's body, not silently worked around): `compose.yml`/`charts/taskdesk`/
// `deploy/` provision exactly ONE Postgres role (`taskdesk`, `TASKDESK_DATABASE_URL`'s
// user) -- the same role both runs `drizzle-kit migrate` (so it owns every table,
// including this one) and is what the running API process connects as. A Postgres table
// owner always retains full DML privileges on its own table regardless of any REVOKE --
// only `ALTER TABLE ... OWNER TO` a *different*, lesser-privileged role would make a
// grant-based restriction real, and that would require provisioning a second DB role in
// `compose.yml`/the Helm chart/`deploy/` (the `taskdesk_app`/`taskdesk_maint` split
// `docs/technical/operations-and-distribution.md`'s "Append-only tables" section describes) -- out
// of scope for a schema-and-writer slice; tracked as a real gap, not assumed away. The
// migration still issues `REVOKE UPDATE, DELETE, TRUNCATE ... FROM PUBLIC` as harmless
// defense-in-depth for any future lesser-privileged role, but that REVOKE is NOT what
// makes this table append-only today.
//
// The actual, load-bearing mechanism here is two triggers (migration 0067):
// `audit_log_append_only` (`BEFORE UPDATE OR DELETE ... FOR EACH ROW`) that raises for
// every UPDATE/DELETE except ONE carve-out, and `audit_log_append_only_truncate`
// (`BEFORE TRUNCATE ... FOR EACH STATEMENT`) that unconditionally raises for TRUNCATE --
// a SEPARATE trigger because a row-level trigger never fires for TRUNCATE at all
// (confirmed live: TRUNCATE emptied the table with zero rows firing the row-level
// trigger, no error). Both fire against every role, including the table's owner, for an
// ORDINARY UPDATE/DELETE/TRUNCATE statement. **Stated plainly, not overstated** (Opus
// security review of PR #291, S5): the official `postgres` image makes this one
// connecting role a SUPERUSER, so these triggers stop an accidental or buggy
// application query and every non-owner role -- NOT a compromised owner/superuser
// connection, which can disable or drop either trigger outright (`ALTER TABLE ...
// DISABLE TRIGGER`, `DROP TRIGGER`, `SET session_replication_role = replica`, or
// `CREATE RULE ... DO INSTEAD NOTHING`). `AU-15`'s hash chain narrows that residual to
// detecting a NAIVE edit after the fact via `audit-verify`; it does not catch an actor
// who can also recompute the chain forward or delete its newest rows -- see AU-15 and
// `data-model.md`'s "known limit" paragraph for the honest statement of what remains.
//
// The one carve-out: `organisation_id`'s own `ON DELETE SET NULL` FK action below is
// itself implemented by Postgres as an UPDATE against THIS table -- confirmed live,
// deleting a referenced `organisation` row raised straight through this trigger before
// the carve-out existed. The trigger function allows that shape (only `organisation_id`
// changing, only non-null -> NULL, every other column identical to OLD) ONLY when the
// referenced organisation row no longer exists (`NOT EXISTS (SELECT 1 FROM organisation
// WHERE id = OLD.organisation_id)`, migration 0067) -- tightened after Opus security
// review of PR #291, S4, which reproduced a direct `UPDATE ... SET organisation_id =
// NULL` succeeding against a STILL-LIVE organisation's rows under the original,
// column-equality-only carve-out (nothing distinguished the real FK-driven tombstone
// from an ordinary direct update to the same effect). Every other case is rejected,
// including reassigning `organisation_id` to a different non-null value. See the
// trigger function's own comment in migration 0067.
//
// `organisation_id` is `ON DELETE SET NULL` -- `AU-7`'s tombstone, mirroring
// `data-model.md` S11's own words for this exact column. `workspace_id` carries
// deliberately NO foreign key: S11 is silent on its referential action (only
// `organisation_id` is called out), and inventing an undocumented CASCADE or SET NULL
// here would be a guess `AGENTS.md` do-not 17 forbids -- a plain, unconstrained column
// keeps every audit row intact regardless of a workspace's later lifecycle, consistent
// with the whole point of this table (survive the deletion of what it describes).
// Flagged in this PR's body as a genuine spec gap for a `data-model.md` clarification,
// not resolved by this schema alone.
//
// `actor_id`/`api_key_id`/`impersonator_id`/`entity_id` carry NO foreign key, on
// purpose: they reference heterogeneous tables depending on `actor_type`/`entity_type`,
// and per the "Actor deleted" edge case ("Rows retain the id and a tombstoned display
// name"), an audit row must keep working after the entity it names is hard-deleted --
// a hard FK would force a NULL/CASCADE the moment that happened, which is exactly the
// failure this table exists to not have.
//
// `created_at` is `timestamptz`, matching data-model.md S11's "microsecond-precision
// UTC ISO-8601" hash input requirement -- but note that a plain `SELECT created_at`
// through `node-postgres`'s default type parser loses that precision (a JS `Date` is
// millisecond-resolution only). `apps/api/src/audit/audit-writer.ts` never reads this
// column through drizzle's ORM read path for hashing purposes; it always reads it back
// via `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` in the
// same statement, in both the insert and `verifyAuditChain`'s walk, so both call sites
// agree on the exact same microsecond-precision string every time.
//
// `prev_hash`/`row_hash` are CHECK-constrained to exactly 64 lowercase hex characters --
// the same shape `packages/domain/src/audit/audit.ts`'s `PREV_HASH_PATTERN` already
// enforces at the pure-function layer; the DB-level CHECK is redundant-but-cheap
// defense-in-depth against a row ever entering the table any other way.
export const auditLogTable = pgTable(
  "audit_log",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    actorId: text("actor_id"),
    actorType: text("actor_type").notNull(),
    apiKeyId: text("api_key_id"),
    impersonatorId: text("impersonator_id"),
    actorIp: text("actor_ip"),
    userAgent: text("user_agent"),
    traceId: text("trace_id"),
    workspaceId: text("workspace_id"),
    // AU-10 / #344 (product decision, 2026-09-23): the project a project-scoped audit row belongs
    // to, so workspace audit READS can be reach-filtered without a per-entity_type join.
    // Nullable with no FK, following `workspace_id` directly above -- the entity the row
    // describes may outlive its project, and audit rows must never be deleted or
    // rewritten by a cascade. DELIBERATELY NOT PART of the row hash
    // (`canonicalRowHash`/`data-model.md`'s "The audit hash chain") -- NOT because it can
    // change after the row is written (migration 0070's trigger now refuses any change to
    // it, the same as every other non-hashed column except the `organisation_id`
    // tombstone -- corrected after the Opus security review of PR #375, H1-b, found the
    // prior "can legitimately change" reasoning here was now inaccurate). The real reasons
    // are: #344's own acceptance criteria allow leaving `project_id` out of the hash;
    // `organisation_id` is the established precedent for a foreign key excluded this way;
    // and including it would change the hash recipe `packages/domain` shares with every
    // consumer, for a column added after that recipe was fixed. `audit-log.test.ts` pins
    // that old rows still verify. NULL also means "not project-scoped" for the read
    // filter, which is the same answer the filter gives a row written before this column
    // existed.
    projectId: text("project_id"),
    organisationId: text("organisation_id").references(
      () => organisationTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    createdAt: timestamp("created_at", {
      mode: "date",
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    prevHash: text("prev_hash").notNull(),
    rowHash: text("row_hash").notNull(),
    // NOT part of data-model.md S11's column list, and NOT a hash input (row_hash's
    // recipe is a closed, exact list that does not name it) -- a genuine gap this
    // implementation revealed and is disclosed here, the same way migration 0066 added
    // `activity.seq` for an analogous reason (decision log 2026-09-16,
    // "reconstructAt's same-instant tie-break needs a real ordering signal this schema
    // does not yet have"). The writer serialises every insert with
    // `pg_advisory_xact_lock(AUDIT_CHAIN_LOCK_KEY)` and then must find "the current
    // head" to read its `row_hash` as this insert's `prev_hash` -- `created_at` alone
    // cannot do that reliably: two serialized inserts can still read an identical
    // `now()` microsecond value (Postgres timestamps have finite, not infinite,
    // resolution), which would make "the newest row by created_at" ambiguous between
    // them. `seq` is a `GENERATED ALWAYS AS IDENTITY` column assigned in true insertion
    // order -- since the advisory lock guarantees only one INSERT is ever in flight at a
    // time, "the row with the highest seq" is always unambiguous. Never returned in any
    // API response, never referenced by a foreign key, never a primary key -- purely an
    // internal chain-head-finding aid. Flagged in this PR's body as a `data-model.md`
    // correction, not silently added.
    seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity(),
  },
  (table) => [
    // "## Indexing": create index on audit_log (entity_type, entity_id, created_at
    // desc); create index on audit_log (workspace_id, created_at desc).
    index("audit_log_entity_type_entity_id_created_at_idx").on(
      table.entityType,
      table.entityId,
      table.createdAt.desc(),
    ),
    index("audit_log_workspace_id_created_at_idx").on(
      table.workspaceId,
      table.createdAt.desc(),
    ),
    index("audit_log_personal_key_history_idx")
      .on(table.actorId, table.seq.desc().nullsFirst())
      .where(
        sql`actor_type = 'person' AND entity_type = 'api_key' AND action IN ('api_key.created', 'api_key.revoked') AND "after" ->> 'kind' = 'personal' AND impersonator_id IS NULL AND workspace_id IS NULL AND project_id IS NULL`,
      ),
    check(
      "audit_log_prev_hash_shape",
      sql.raw("prev_hash ~ '^[0-9a-f]{64}$'::text"),
    ),
    check(
      "audit_log_row_hash_shape",
      sql.raw("row_hash ~ '^[0-9a-f]{64}$'::text"),
    ),
    unique("audit_log_seq_unique").on(table.seq),
    // Opus security review of PR #291, S3: under an isolation level stronger than the
    // codebase's own default (READ COMMITTED) -- REPEATABLE READ or SERIALIZABLE, which
    // nothing here uses today, per `project/controllers/delete-project.ts`'s own
    // comment, but a future caller could -- a caller transaction can read a stale
    // "current head" (its snapshot predates a concurrent holder's commit), so two rows
    // end up sharing the same `prev_hash` -- the chain silently forks instead of
    // staying linear. `UNIQUE (prev_hash)` turns that fork into a hard INSERT failure
    // (`23505`) the instant it would happen, rather than a fork `verifyAuditChain`
    // might not notice until much later (a fork is NOT automatically a `prev_hash`
    // mismatch from any single row's own point of view -- each forked row's `prev_hash`
    // correctly points at the real predecessor it read; only the two SIBLINGS sharing
    // that same predecessor reveal the fork, which this constraint catches directly
    // instead of relying on it surfacing at verify time at all). The first-ever row's
    // `prev_hash` is `ZERO_HASH` (64 hex `0`s) -- this cannot collide with any later
    // row: after the first successful insert the table is never empty again (append-
    // only), so `appendAuditLog`'s "read the current head" step always finds a REAL row
    // hash to chain from, and can never legitimately read `ZERO_HASH` a second time.
    unique("audit_log_prev_hash_unique").on(table.prevHash),
  ],
);

/**
 * Durable approval record for user initiated deletions. The payload is retained so
 * approval can re-canonicalise and hash the exact operation; summaries are display
 * data only. State transitions are single use and serialized by the service layer.
 */
export const pendingActionTable = pgTable(
  "pending_action",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    requestedByPersonId: text("requested_by_person_id").notNull(),
    credentialType: text("credential_type").notNull(),
    credentialId: text("credential_id"),
    origin: text("origin").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetIds: text("target_ids").array().notNull(),
    targetVersions: jsonb("target_versions"),
    payload: jsonb("payload").notNull(),
    routeKey: text("route_key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    payloadSummary: jsonb("payload_summary").notNull(),
    workspaceId: text("workspace_id"),
    projectId: text("project_id"),
    organisationId: text("organisation_id"),
    confirmationRequired: text("confirmation_required").notNull(),
    confirmationSupplied: jsonb("confirmation_supplied"),
    state: text("state").notNull().default("pending"),
    invalidationReason: text("invalidation_reason"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    decidedByPersonId: text("decided_by_person_id"),
    decisionSessionId: text("decision_session_id"),
    decidedAt: timestamp("decided_at", { mode: "date", withTimezone: true }),
    stepUpTokenId: text("step_up_token_id"),
    executedAt: timestamp("executed_at", { mode: "date", withTimezone: true }),
    error: text("error"),
    traceId: text("trace_id").notNull(),
  },
  (table) => [
    check(
      "pending_action_credential_type_check",
      sql.raw(
        "credential_type = ANY (ARRAY['session'::text, 'api_key'::text])",
      ),
    ),
    check(
      "pending_action_origin_check",
      sql.raw("origin = ANY (ARRAY['web'::text, 'api'::text, 'mcp'::text])"),
    ),
    check(
      "pending_action_action_check",
      sql.raw(
        "action = ANY (ARRAY['delete'::text, 'bulk_delete'::text, 'purge'::text, 'mcp_destructive'::text, 'user_deactivation'::text])",
      ),
    ),
    check(
      "pending_action_confirmation_check",
      sql.raw(
        "confirmation_required = ANY (ARRAY['click'::text, 'typed_name'::text, 'typed_count'::text, 'typed_count_step_up'::text, 'typed_name_step_up'::text])",
      ),
    ),
    check(
      "pending_action_state_check",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'approved'::text, 'denied'::text, 'cancelled'::text, 'expired'::text, 'invalidated'::text, 'executed'::text, 'failed'::text])",
      ),
    ),
    check(
      "pending_action_invalidation_reason_check",
      sql.raw(
        "(invalidation_reason IS NULL) OR (invalidation_reason = ANY (ARRAY['credential_revoked'::text, 'requester_deactivated'::text, 'reach_lost'::text, 'capability_removed'::text, 'version_changed'::text, 'scope_changed'::text]))",
      ),
    ),
    check(
      "pending_action_payload_hash_check",
      sql.raw("payload_hash ~ '^[0-9a-f]{64}$'::text"),
    ),
    check(
      "pending_action_targets_nonempty",
      sql.raw("cardinality(target_ids) > 0"),
    ),
    index("pending_action_requester_state_expires_idx").on(
      table.requestedByPersonId,
      table.state,
      table.expiresAt,
    ),
    index("pending_action_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt.desc().nullsFirst(),
    ),
    index("pending_action_expiry_scoped_idx")
      .on(table.expiresAt, table.id)
      .where(
        sql.raw(
          "state = 'pending' AND (workspace_id IS NOT NULL OR (workspace_id IS NULL AND (project_id IS NULL AND ( (organisation_id IS NULL AND ( (action = 'delete' AND target_type = 'user' AND route_key = 'POST /api/instance/users/{id}/deactivate') OR (action = 'user_deactivation' AND target_type = 'person' AND route_key = 'POST /api/instance/users/{id}/deactivate') OR (action = 'delete' AND target_type = 'identity_connection' AND route_key = 'DELETE /api/instance/identity-connections/{id}' AND cardinality(target_ids) = 1) )) OR (organisation_id IS NOT NULL AND organisation_id = target_ids[1] AND cardinality(target_ids) = 1 AND target_type = 'organisation' AND ( (action = 'delete' AND route_key = 'DELETE /api/instance/organisations/{id}') OR (action = 'purge' AND route_key = 'POST /api/instance/purge') )) ))))",
        ),
      ),
    index("pending_action_expiry_unscoped_probe_idx")
      .on(table.expiresAt)
      .where(
        sql.raw(
          "state = 'pending' AND workspace_id IS NULL AND NOT (project_id IS NULL AND ( (organisation_id IS NULL AND ( (action = 'delete' AND target_type = 'user' AND route_key = 'POST /api/instance/users/{id}/deactivate') OR (action = 'user_deactivation' AND target_type = 'person' AND route_key = 'POST /api/instance/users/{id}/deactivate') OR (action = 'delete' AND target_type = 'identity_connection' AND route_key = 'DELETE /api/instance/identity-connections/{id}' AND cardinality(target_ids) = 1) )) OR (organisation_id IS NOT NULL AND organisation_id = target_ids[1] AND cardinality(target_ids) = 1 AND target_type = 'organisation' AND ( (action = 'delete' AND route_key = 'DELETE /api/instance/organisations/{id}') OR (action = 'purge' AND route_key = 'POST /api/instance/purge') )) ))",
        ),
      ),
    uniqueIndex("pending_action_one_pending_target_unique")
      .on(
        table.requestedByPersonId,
        table.action,
        table.targetType,
        table.routeKey,
        table.targetIds,
        table.state,
      )
      .where(sql.raw("(state = 'pending'::text)")),
  ],
);

export const stepUpConfirmationTable = pgTable(
  "step_up_confirmation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessionTable.id, { onDelete: "cascade" }),
    bindingKind: text("binding_kind").notNull(),
    pendingActionId: text("pending_action_id").references(
      () => pendingActionTable.id,
      { onDelete: "cascade" },
    ),
    operationKey: text("operation_key"),
    routeKey: text("route_key"),
    expectedVersion: integer("expected_version"),
    bodyHash: bytea("body_hash"),
    challengeNonceHash: bytea("challenge_nonce_hash").notNull(),
    state: text("state").notNull(),
    tokenHash: bytea("token_hash"),
    authMethod: text("auth_method"),
    authenticatedAt: timestamp("authenticated_at", {
      mode: "date",
      withTimezone: true,
    }),
    issuedAt: timestamp("issued_at", { mode: "date", withTimezone: true }),
    consumedAt: timestamp("consumed_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    challengeExpiresAt: timestamp("challenge_expires_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    tokenExpiresAt: timestamp("token_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "step_up_binding_shape",
      sql.raw(
        "((binding_kind = 'pending_action'::text) AND (pending_action_id IS NOT NULL) AND (operation_key IS NULL) AND (route_key IS NULL) AND (expected_version IS NULL) AND (body_hash IS NULL)) OR ((binding_kind = 'operation'::text) AND (pending_action_id IS NULL) AND (operation_key IS NOT NULL) AND (route_key IS NOT NULL) AND (expected_version IS NOT NULL) AND (expected_version >= 1) AND (body_hash IS NOT NULL) AND (octet_length(body_hash) = 32))",
      ),
    ),
    check(
      "step_up_operation_route",
      sql.raw(
        "(operation_key IS NULL) OR ((operation_key = 'metrics_token_rotate'::text) AND (route_key = 'POST /api/instance/observability/metrics-token/rotate'::text)) OR ((operation_key = 'identity_connection_create'::text) AND (route_key = 'POST /api/instance/identity-connections'::text)) OR ((operation_key = 'identity_connection_configure'::text) AND (route_key = 'PATCH /api/instance/identity-connections/{id}'::text)) OR ((operation_key = 'oidc_group_mapping_create'::text) AND (route_key = 'POST /api/instance/identity-connections/{id}/oidc-group-mappings'::text)) OR ((operation_key = 'oidc_group_mapping_update'::text) AND (route_key = 'PATCH /api/instance/identity-connections/{id}/oidc-group-mappings/{mappingId}'::text)) OR ((operation_key = 'scim_admin_update'::text) AND (route_key = 'PATCH /api/instance/identity-connections/{id}/scim'::text)) OR ((operation_key = 'scim_token_rotate'::text) AND (route_key = 'POST /api/instance/identity-connections/{id}/scim/rotate-token'::text)) OR ((operation_key = 'scim_token_revoke'::text) AND (route_key = 'POST /api/instance/identity-connections/{id}/scim/revoke-token'::text)) OR ((operation_key = 'mfa_reset'::text) AND (route_key = 'POST /api/instance/users/{id}/reset-mfa'::text)) OR ((operation_key = 'instance_admin_grant'::text) AND (route_key = 'POST /api/instance/users/{id}/grant-admin'::text)) OR ((operation_key = 'instance_admin_suspend'::text) AND (route_key = 'POST /api/instance/users/{id}/suspend'::text)) OR ((operation_key = 'impersonation_start'::text) AND (route_key = 'POST /api/instance/users/{id}/impersonate'::text)) OR ((operation_key = 'secrets_rotate'::text) AND (route_key = 'POST /api/instance/plugins/rotate-secrets'::text)) OR ((operation_key = 'organisation_restore'::text) AND (route_key = 'POST /api/instance/organisations/{id}/restore'::text)) OR ((operation_key = 'webhook_create'::text) AND (route_key = 'POST /api/webhooks'::text)) OR ((operation_key = 'webhook_update_url'::text) AND (route_key = 'PATCH /api/webhooks/{id}'::text)) OR ((operation_key = 'webhook_rotate_secret'::text) AND (route_key = 'POST /api/webhooks/{id}/rotate-secret'::text)) OR ((operation_key = 'webhook_rotate_all'::text) AND (route_key = 'POST /api/instance/webhooks/rotate-secrets'::text)) OR ((operation_key = 'workspace_role_create'::text) AND (route_key = 'POST /api/workspace/{workspaceId}/roles'::text)) OR ((operation_key = 'workspace_role_update'::text) AND (route_key = 'PATCH /api/workspace/{workspaceId}/roles/{roleId}'::text)) OR ((operation_key = 'service_key_create'::text) AND (route_key = 'POST /api/workspaces/{id}/api-keys'::text)) OR ((operation_key = 'service_key_reattest'::text) AND (route_key = 'POST /api/workspaces/{id}/api-keys/{keyId}/re-attest'::text)) OR ((operation_key = 'workspace_ownership_transfer'::text) AND (route_key = 'POST /api/workspace/{workspaceId}/transfer-ownership'::text)) OR ((operation_key = 'change_freeze_override'::text) AND (route_key = 'POST /api/work-items/{key}/change/override-freeze'::text)) OR ((operation_key = 'audit_export'::text) AND (route_key = 'POST /api/instance/audit/export'::text)) OR ((operation_key = 'instance_features_update'::text) AND (route_key = 'PATCH /api/instance/features'::text)) OR ((operation_key = 'auth_local_methods_update'::text) AND (route_key = 'PUT /api/instance/auth/local-methods'::text)) OR ((operation_key = 'storage_config_save'::text) AND (route_key = 'PUT /api/instance/storage/s3-draft'::text)) OR ((operation_key = 'storage_config_test'::text) AND (route_key = 'POST /api/instance/storage/s3-draft/test'::text)) OR ((operation_key = 'notification_provider_save'::text) AND (route_key = 'PATCH /api/instance/notification-providers/email'::text)) OR ((operation_key = 'mcp_oauth_write_consent'::text) AND (route_key = 'POST /api/oauth/consent/{id}'::text)) OR ((operation_key = 'authenticator_enrollment'::text) AND (route_key = 'POST /api/auth/two-factor/enable'::text)) OR ((operation_key = 'initial_password_set'::text) AND (route_key = 'POST /api/me/security/password'::text)) OR ((operation_key = 'identity_link_confirm'::text) AND (route_key = 'POST /api/me/identity-links/intents/{intentId}/confirm'::text))",
      ),
    ),
    check(
      "step_up_state_shape",
      sql.raw(
        "((state = 'challenge'::text) AND (token_hash IS NULL) AND (auth_method IS NULL) AND (authenticated_at IS NULL) AND (issued_at IS NULL) AND (consumed_at IS NULL) AND (token_expires_at IS NULL)) OR ((state = 'issued'::text) AND (token_hash IS NOT NULL) AND (octet_length(token_hash) = 32) AND (auth_method IS NOT NULL) AND (auth_method = ANY (ARRAY['password'::text, 'totp'::text, 'backup_code'::text, 'sso_prompt_login'::text, 'email_otp'::text])) AND (authenticated_at IS NOT NULL) AND (issued_at IS NOT NULL) AND (consumed_at IS NULL) AND (token_expires_at IS NOT NULL)) OR ((state = 'consumed'::text) AND (token_hash IS NOT NULL) AND (octet_length(token_hash) = 32) AND (auth_method IS NOT NULL) AND (auth_method = ANY (ARRAY['password'::text, 'totp'::text, 'backup_code'::text, 'sso_prompt_login'::text, 'email_otp'::text])) AND (authenticated_at IS NOT NULL) AND (issued_at IS NOT NULL) AND (consumed_at IS NOT NULL) AND (token_expires_at IS NOT NULL))",
      ),
    ),
    check(
      "step_up_nonce_hash_length",
      sql.raw("octet_length(challenge_nonce_hash) = 32"),
    ),
    index("step_up_session_state_expiry_idx").on(
      table.sessionId,
      table.state,
      table.challengeExpiresAt,
      table.tokenExpiresAt,
    ),
    index("step_up_pending_action_state_idx").on(
      table.pendingActionId,
      table.state,
    ),
    uniqueIndex("step_up_token_hash_unique")
      .on(table.tokenHash)
      .where(sql.raw("(token_hash IS NOT NULL)")),
  ],
);

export const savedViewTable = pgTable(
  "saved_view",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdBy: text("created_by")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    // The query's own target context -- "a workspace or a project"
    // (search-and-saved-views.md SV-15). `scopeId` is `workspaceId` itself when
    // `scope = 'workspace'`, or a project id (validated to belong to `workspaceId` at
    // write time) when `scope = 'project'`.
    scope: text("scope").notNull(),
    scopeId: text("scope_id").notNull(),
    visibility: text("visibility").notNull().default("private"),
    // TM-7 refuses a direct team deletion while the team owns a shared view. SET NULL
    // would violate saved_view_team_visibility_consistency because a team-visible view
    // must retain its shared team. NO ACTION preserves that view while still allowing a
    // workspace deletion to cascade both the team and its views in one statement.
    // Tenant-anchored by saved_view_workspace_shared_team_fk (0119).
    sharedWithTeamId: text("shared_with_team_id"),
    // `{ entity, filter, sort, groupBy, columns, aggregate }` envelope (SV-14).
    query: jsonb("query").notNull(),
    layout: text("layout").notNull(),
    // IQ19: two saved-view documents share opaque association metadata.
    queuePairId: text("queue_pair_id"),
    queueVersion: bigint("queue_version", { mode: "number" }),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    check(
      "saved_view_queue_pair_shape",
      sql.raw(
        "(queue_pair_id IS NULL AND queue_version IS NULL) OR (queue_pair_id IS NOT NULL AND length(queue_pair_id) BETWEEN 1 AND 128 AND coalesce(query->>'entity', '') IN ('submission', 'work_item') AND queue_version IS NOT NULL AND queue_version >= 1 AND queue_version <= 9007199254740991)",
      ),
    ),
    uniqueIndex("saved_view_queue_pair_entity_unique")
      .on(
        table.workspaceId,
        table.queuePairId,
        sql`(${table.query}->>'entity')`,
      )
      .where(sql`${table.queuePairId} IS NOT NULL`),
    index("saved_view_workspace_id_idx").on(table.workspaceId),
    index("saved_view_created_by_idx").on(table.createdBy),
    index("saved_view_shared_with_team_id_idx").on(table.sharedWithTeamId),
    foreignKey({
      name: "saved_view_workspace_shared_team_fk",
      columns: [table.workspaceId, table.sharedWithTeamId],
      foreignColumns: [teamTable.workspaceId, teamTable.id],
    })
      .onDelete("no action")
      .onUpdate("no action"),
    check(
      "saved_view_scope_allowed",
      sql`${table.scope} in ('workspace', 'project')`,
    ),
    check(
      "saved_view_visibility_allowed",
      sql`${table.visibility} in ('private', 'team', 'workspace')`,
    ),
    check(
      "saved_view_layout_allowed",
      sql`${table.layout} in ('board', 'list', 'table', 'calendar', 'timeline', 'chart')`,
    ),
    // A team-visibility view must name the team it's shared with, and only a
    // team-visibility view may.
    check(
      "saved_view_team_visibility_consistency",
      sql`(${table.visibility} = 'team') = (${table.sharedWithTeamId} is not null)`,
    ),
  ],
);

// data-model.md's `user_preference` row, keyed by `person_id` (this codebase's canonical
// actor identity for organisation-scoped state -- `membership`, `team_member` in the
// target schema -- as opposed to the legacy `user_id` still used by workspace-membership
// tables mid-retrofit). "The per-user UI store: layout per project, density, chosen
// columns, column widths, collapsed groups, pinned views, drafts." Only the pinned-views
// use (SV-20, via `POST /api/views/{id}/pin`) is wired up in this PR; the table itself is
// generic so a later lane can reuse it for layout/column/density persistence without a
// second migration.
export const userPreferenceTable = pgTable(
  "user_preference",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    scope: text("scope").notNull(),
    scopeId: text("scope_id"),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    createdAt: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("user_preference_person_id_idx").on(table.personId),
    check(
      "user_preference_scope_allowed",
      sql`${table.scope} in ('global', 'workspace', 'project')`,
    ),
    // `scope = 'global'` carries no `scope_id` (data-model.md: "`scope_id` null"); the
    // other two scopes require one. Plain `UNIQUE (person_id, scope, scope_id, key)`
    // would not actually enforce "at most one row per key" when `scope_id` is null --
    // Postgres treats NULL as distinct from NULL in a unique constraint -- so the
    // "at most one" rule is split across two partial unique indexes instead, one per
    // nullability of `scope_id`.
    uniqueIndex("user_preference_global_key_unique")
      .on(table.personId, table.scope, table.key)
      .where(sql`${table.scopeId} is null`),
    uniqueIndex("user_preference_scoped_key_unique")
      .on(table.personId, table.scope, table.scopeId, table.key)
      .where(sql`${table.scopeId} is not null`),
  ],
);

// Auth-schema compatible aliases in schema.ts
export const user = userTable;
export const session = sessionTable;
export const account = accountTable;
export const verification = verificationTable;
export const twoFactor = twoFactorTable;
export const workspace = workspaceTable;
export const team = teamTable;
export const teamMember = teamMemberTable;
export const workspace_member = workspaceUserTable;
export const invitation = invitationTable;
export const organizationRole = workspaceRoleTable;
export const apikey = apikeyTable;

// Auth-schema compatible relation exports in schema.ts
// Canonical peer links; same-workspace and immutable endpoint isolation are enforced
// by migration 0127, without copying legacy task records.
export const workItemRelationTable = pgTable(
  "work_item_relation",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    sourceId: text("source_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "no action",
      }),
    targetId: text("target_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "no action",
      }),
    type: text("type").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "work_item_relation_type_check",
      sql`${table.type} in ('relates', 'blocks', 'duplicates', 'precedes', 'requires')`,
    ),
    check(
      "work_item_relation_not_self_check",
      sql`${table.sourceId} <> ${table.targetId}`,
    ),
    uniqueIndex("work_item_relation_directed_unique").on(
      table.sourceId,
      table.targetId,
      table.type,
    ),
    uniqueIndex("work_item_relation_relates_unique")
      .on(
        sql`least(${table.sourceId}, ${table.targetId})`,
        sql`greatest(${table.sourceId}, ${table.targetId})`,
      )
      .where(sql`${table.type} = 'relates'`),
    index("work_item_relation_target_idx").on(table.targetId),
  ],
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  teamMembers: many(teamMember),
  workspace_members: many(workspace_member),
  invitations: many(invitation),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const workspaceRelations = relations(workspace, ({ many }) => ({
  teams: many(team),
  workspace_members: many(workspace_member),
  invitations: many(invitation),
}));

export const teamRelations = relations(team, ({ one, many }) => ({
  workspace: one(workspace, {
    fields: [team.workspaceId],
    references: [workspace.id],
  }),
  teamMembers: many(teamMember),
}));

export const teamMemberRelations = relations(teamMember, ({ one }) => ({
  team: one(team, {
    fields: [teamMember.teamId],
    references: [team.id],
  }),
  user: one(user, {
    fields: [teamMember.userId],
    references: [user.id],
  }),
}));

export const workspace_memberRelations = relations(
  workspace_member,
  ({ one }) => ({
    workspace: one(workspace, {
      fields: [workspace_member.workspaceId],
      references: [workspace.id],
    }),
    user: one(user, {
      fields: [workspace_member.userId],
      references: [user.id],
    }),
  }),
);

export const invitationRelations = relations(invitation, ({ one }) => ({
  workspace: one(workspace, {
    fields: [invitation.workspaceId],
    references: [workspace.id],
  }),
  user: one(user, {
    fields: [invitation.inviterId],
    references: [user.id],
  }),
}));

export const organizationRoleRelations = relations(
  organizationRole,
  ({ one }) => ({
    workspace: one(workspace, {
      fields: [organizationRole.workspaceId],
      references: [workspace.id],
    }),
  }),
);

/** SLA-14/15 edge-detection cache; detail reads always recompute authoritative state. */
export const workItemSlaCacheTable = pgTable(
  "work_item_sla_cache",
  {
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(),
    state: text("state").notNull(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    computedAt: timestamp("computed_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workItemId, table.metric] }),
    check(
      "work_item_sla_cache_metric_check",
      sql` ${table.metric} IN ('first_response', 'resolution') `,
    ),
    check(
      "work_item_sla_cache_state_check",
      sql` ${table.state} IN ('none', 'ok', 'at_risk', 'breached', 'met', 'missed') `,
    ),
    index("work_item_sla_cache_state_due_idx").on(table.state, table.dueAt),
  ],
);

/**
 * SLA-17 / NO-22 escalation walk, one row per (work item, metric, triggering `sla.breached`
 * event). Created in the `sla-scan` transaction that emits the breach (the first stakeholder
 * is notified in that same transaction); `reminder-scan`'s escalation step advances it, so a
 * restart never loses a step. `trigger_event_id` is the `outbox.event_id` of the breach: each
 * stakeholder's inbox row is keyed `(event_id, person_id)` on it, which makes every step
 * idempotent. The three `*_at_start` columns are the NO-22 stop-condition baselines.
 */
export const slaEscalationTable = pgTable(
  "sla_escalation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workItemId: text("work_item_id")
      .notNull()
      .references(() => workItemTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    metric: text("metric").notNull(),
    triggerEventId: text("trigger_event_id").notNull(),
    stateIdAtStart: text("state_id_at_start").notNull(),
    assigneeIdAtStart: text("assignee_id_at_start"),
    // `stakeholder.escalation_order` of the last stakeholder notified. Order, not position,
    // so adding/reordering/standing down stakeholders mid-walk stays correct.
    lastOrder: integer("last_order").notNull(),
    // When the next stakeholder becomes due; null once the walk is no longer active.
    nextDueAt: timestamp("next_due_at", { mode: "date", withTimezone: true }),
    state: text("state").notNull().default("active"),
    stopReason: text("stop_reason"),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("sla_escalation_item_metric_trigger_unique").on(
      table.workItemId,
      table.metric,
      table.triggerEventId,
    ),
    index("sla_escalation_due_idx")
      .on(table.nextDueAt)
      .where(sql.raw("(state = 'active'::text)")),
    check(
      "sla_escalation_metric_allowed",
      sql.raw(
        "metric = ANY (ARRAY['first_response'::text, 'resolution'::text])",
      ),
    ),
    check(
      "sla_escalation_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['active'::text, 'completed'::text, 'stopped'::text])",
      ),
    ),
    check(
      "sla_escalation_active_has_due",
      sql.raw("(state <> 'active'::text) OR (next_due_at IS NOT NULL)"),
    ),
  ],
);

// P4 WH-1..WH-15 (`feature-contracts-p4.md` "Webhooks and API keys"): one outbound endpoint per
// workspace, owned by the person who created it (`created_by` is the WH-14 reach identity).
// `secret`/`secret_previous` hold the encrypted envelope, never plaintext, and no API response
// carries them. `active = false` with `disabled_at` set is the system pause (WH-7 auto-disable,
// owner left); `failing_since` anchors the WH-7 24-hour continuous-failure window.
export const webhookTable = pgTable(
  "webhook",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    secret: text("secret").notNull(),
    secretPrevious: text("secret_previous"),
    secretRotatedAt: timestamp("secret_rotated_at", {
      mode: "date",
      withTimezone: true,
    }),
    events: text("events").array().notNull(),
    active: boolean("active").default(true).notNull(),
    disabledAt: timestamp("disabled_at", { mode: "date", withTimezone: true }),
    disabledReason: text("disabled_reason"),
    failingSince: timestamp("failing_since", {
      mode: "date",
      withTimezone: true,
    }),
    lastError: text("last_error"),
    /**
     * P4R1-H1: when the destination (url) or the owner last changed. A delivery created before
     * this instant was addressed to a different destination or owner, so redelivery refuses it.
     */
    destinationChangedAt: timestamp("destination_changed_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdBy: text("created_by")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    version: integer("version").default(1).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("webhook_workspace_idx").on(table.workspaceId),
    index("webhook_created_by_idx").on(table.createdBy),
    check(
      "webhook_name_length",
      sql.raw("(char_length(name) >= 1) AND (char_length(name) <= 120)"),
    ),
    check(
      "webhook_url_length",
      sql.raw("(char_length(url) >= 1) AND (char_length(url) <= 2048)"),
    ),
    check("webhook_events_nonempty", sql.raw("cardinality(events) >= 1")),
    check(
      "webhook_disabled_consistent",
      sql.raw("(NOT active) OR (disabled_at IS NULL)"),
    ),
    check("webhook_version_positive", sql.raw("version >= 1")),
  ],
);

// One row per (webhook, event) delivery. `attempt` counts attempts started; the row carries the
// latest attempt's outcome and doubles as the retry queue (`state = 'pending'` and
// `next_attempt_at`). Replay of the parent outbox event cannot duplicate a delivery:
// `webhook_delivery_event_unique` is the EV-2 idempotency key. Retained 30 days.
export const webhookDeliveryTable = pgTable(
  "webhook_delivery",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    webhookId: text("webhook_id")
      .notNull()
      .references(() => webhookTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workspaceId: text("workspace_id").notNull(),
    eventId: text("event_id").notNull(),
    eventKind: text("event_kind").notNull(),
    source: text("source").default("event").notNull(),
    redeliveryOf: text("redelivery_of"),
    // The project the event belongs to, kept so WH-6 history redaction can decide the reader's
    // reach without re-reading the (possibly purged) outbox row.
    projectId: text("project_id"),
    attempt: integer("attempt").default(0).notNull(),
    state: text("state").default("pending").notNull(),
    nextAttemptAt: timestamp("next_attempt_at", {
      mode: "date",
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
    statusCode: integer("status_code"),
    durationMs: integer("duration_ms"),
    requestBody: jsonb("request_body"),
    responseBody: text("response_body"),
    error: text("error"),
    attemptedAt: timestamp("attempted_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("webhook_delivery_webhook_created_idx").on(
      table.webhookId,
      table.createdAt.desc(),
    ),
    index("webhook_delivery_due_idx")
      .on(table.nextAttemptAt)
      .where(sql.raw("(state = 'pending'::text)")),
    index("webhook_delivery_created_at_idx").on(table.createdAt),
    uniqueIndex("webhook_delivery_event_unique")
      .on(table.webhookId, table.eventId)
      .where(sql.raw("(source = 'event'::text)")),
    check(
      "webhook_delivery_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'delivered'::text, 'dead'::text, 'skipped_out_of_reach'::text, 'cancelled'::text])",
      ),
    ),
    check(
      "webhook_delivery_source_allowed",
      sql.raw(
        "source = ANY (ARRAY['event'::text, 'test'::text, 'redelivery'::text, 'automation'::text])",
      ),
    ),
    check("webhook_delivery_attempt_nonnegative", sql.raw("attempt >= 0")),
  ],
);

// P4 AM-1..AM-13 (`feature-contracts-p4.md` "Automations"). One trigger, a flat AND-list of
// conditions, a flat list of actions. `project_id` null is a workspace rule (optionally narrowed
// by `project_filter`). `effective_role_id` is the AM-3 ceiling: the executor checks every
// action against this role's capabilities, never the author's. New rules are created disabled
// (AM-10). `flagged_reason` records an auto-disable (deleted label/state, role lost authority).
export const automationTable = pgTable(
  "automation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaceTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id"),
    projectFilter: jsonb("project_filter"),
    name: text("name").notNull(),
    enabled: boolean("enabled").default(false).notNull(),
    trigger: text("trigger").notNull(),
    scheduleCron: text("schedule_cron"),
    conditions: jsonb("conditions").notNull().default(sql`'[]'::jsonb`),
    actions: jsonb("actions").notNull().default(sql`'[]'::jsonb`),
    effectiveRoleId: text("effective_role_id")
      .notNull()
      .references(() => roleTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    position: integer("position").default(0).notNull(),
    stopProcessing: boolean("stop_processing").default(false).notNull(),
    flaggedReason: text("flagged_reason"),
    fireCount: integer("fire_count").default(0).notNull(),
    lastRunAt: timestamp("last_run_at", { mode: "date", withTimezone: true }),
    createdBy: text("created_by")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    version: integer("version").default(1).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projectTable.workspaceId, projectTable.id],
    }).onDelete("cascade"),
    index("automation_workspace_position_idx").on(
      table.workspaceId,
      table.position,
    ),
    index("automation_project_idx")
      .on(table.projectId)
      .where(sql.raw("(project_id IS NOT NULL)")),
    index("automation_enabled_trigger_idx")
      .on(table.workspaceId, table.trigger)
      .where(sql.raw("(enabled)")),
    index("automation_effective_role_idx").on(table.effectiveRoleId),
    check(
      "automation_name_length",
      sql.raw("(char_length(name) >= 1) AND (char_length(name) <= 120)"),
    ),
    check(
      "automation_trigger_length",
      sql.raw("(char_length(trigger) >= 1) AND (char_length(trigger) <= 64)"),
    ),
    check(
      "automation_schedule_cron_matches_trigger",
      sql.raw("((trigger = 'schedule'::text)) = ((schedule_cron IS NOT NULL))"),
    ),
    check("automation_position_nonnegative", sql.raw("position >= 0")),
    check("automation_fire_count_nonnegative", sql.raw("fire_count >= 0")),
    check("automation_version_positive", sql.raw("version >= 1")),
    check(
      "automation_conditions_array",
      sql.raw("jsonb_typeof(conditions) = 'array'::text"),
    ),
    check(
      "automation_actions_array",
      sql.raw("jsonb_typeof(actions) = 'array'::text"),
    ),
  ],
);

// AM-8: one row per rule execution against one event (or one scheduled candidate). The consumer
// inserts it `pending` in the parent claim transaction (so replay cannot duplicate:
// `automation_run_event_unique`), a separate executor claims it with a lease and records the
// per-action `results`. A run whose lease expired mid-flight is marked `abandoned`, never re-run,
// because its actions already committed on other connections. Retained 30 days.
export const automationRunTable = pgTable(
  "automation_run",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workspaceId: text("workspace_id").notNull(),
    workItemId: text("work_item_id"),
    workItemKey: text("work_item_key"),
    // The event's project, kept so a workspace rule's history can be filtered to the reader's reach.
    projectId: text("project_id"),
    eventId: text("event_id"),
    origin: text("origin").default("event").notNull(),
    position: integer("position").default(0).notNull(),
    depth: integer("depth").default(0).notNull(),
    triggeredAt: timestamp("triggered_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
    state: text("state").default("pending").notNull(),
    matched: boolean("matched"),
    results: jsonb("results").notNull().default(sql`'[]'::jsonb`),
    error: text("error"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
    finishedAt: timestamp("finished_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    index("automation_run_automation_triggered_idx").on(
      table.automationId,
      table.triggeredAt.desc(),
    ),
    index("automation_run_pending_idx")
      .on(table.triggeredAt)
      .where(sql.raw("(state = 'pending'::text)")),
    index("automation_run_event_idx")
      .on(table.eventId)
      .where(sql.raw("(event_id IS NOT NULL)")),
    index("automation_run_triggered_at_idx").on(table.triggeredAt),
    uniqueIndex("automation_run_event_unique")
      .on(table.automationId, table.eventId)
      .where(sql.raw("(event_id IS NOT NULL)")),
    check(
      "automation_run_state_allowed",
      sql.raw(
        "state = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text, 'skipped'::text, 'abandoned'::text])",
      ),
    ),
    check(
      "automation_run_origin_allowed",
      sql.raw("origin = ANY (ARRAY['event'::text, 'schedule'::text])"),
    ),
    check("automation_run_depth_nonnegative", sql.raw("depth >= 0")),
  ],
);

// P4 (AK-1..AK-10, MC-14, MC-21): the `api_key` extension of better-auth's `apikey`
// (data-model.md). One row per key issued through `/api/me/api-keys` or
// `/api/workspaces/{id}/api-keys`; a key with no row is a legacy personal, non-MCP key.
// Exactly one of `workspace_id` (service key, no person behind it) / `person_id` (personal
// key) is set, and an MCP key is always personal. `capabilities` freezes a service key's
// creation-time subset (AK-7); a personal key's subset stays in `apikey.permissions`.
const inetColumn = customType<{ data: string; driverData: string }>({
  dataType() {
    return "inet";
  },
});

export const apiKeyExtensionTable = pgTable(
  "api_key",
  {
    apikeyId: text("apikey_id")
      .primaryKey()
      .references(() => apikeyTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    workspaceId: text("workspace_id").references(() => workspaceTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    personId: text("person_id").references(() => personTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    createdByPersonId: text("created_by_person_id").references(
      () => personTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    // AK-7: accountability transfers survive creator reactivation; re-attestation
    // acknowledges the existing frozen subset without changing the credential.
    adminOwnershipTransferredAt: timestamp("admin_ownership_transferred_at", {
      mode: "date",
      withTimezone: true,
    }),
    formerCreatorAt: timestamp("former_creator_at", {
      mode: "date",
      withTimezone: true,
    }),
    reattestationRequiredAt: timestamp("reattestation_required_at", {
      mode: "date",
      withTimezone: true,
    }),
    reattestedAt: timestamp("reattested_at", {
      mode: "date",
      withTimezone: true,
    }),
    reattestedByPersonId: text("reattested_by_person_id").references(
      () => personTable.id,
      { onDelete: "set null", onUpdate: "cascade" },
    ),
    accountabilityVersion: integer("accountability_version")
      .default(1)
      .notNull(),
    capabilities: jsonb("capabilities").$type<string[] | null>(),
    ipAllowlist: inetColumn("ip_allowlist").array(),
    rateLimitPerMinute: integer("rate_limit_per_minute"),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true }),
    lastUsedIp: text("last_used_ip"),
    isMcp: boolean("is_mcp").default(false).notNull(),
    // Remote MCP OAuth: a grant owns exactly one hidden key row. No FK here (the grant table
    // lives at the end of this file and points at this key); `oauth_grant.api_key_id` is the link.
    oauthGrantId: uuid("oauth_grant_id"),
    origin: text("origin").notNull().default("manual"),
    disabledAt: timestamp("disabled_at", { mode: "date", withTimezone: true }),
    disabledReason: text("disabled_reason"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("api_key_workspace_idx")
      .on(table.workspaceId)
      .where(sql.raw("(workspace_id IS NOT NULL)")),
    index("api_key_person_idx")
      .on(table.personId)
      .where(sql.raw("(person_id IS NOT NULL)")),
    check(
      "api_key_accountability_version_positive",
      sql.raw("accountability_version >= 1"),
    ),
    check(
      "api_key_accountability_service_only",
      sql.raw(
        "workspace_id IS NOT NULL OR (admin_ownership_transferred_at IS NULL AND former_creator_at IS NULL AND reattestation_required_at IS NULL AND reattested_at IS NULL AND reattested_by_person_id IS NULL)",
      ),
    ),
    check(
      "api_key_exactly_one_owner",
      sql.raw("(workspace_id IS NULL) <> (person_id IS NULL)"),
    ),
    check(
      "api_key_mcp_requires_person",
      sql.raw("(NOT is_mcp) OR (person_id IS NOT NULL)"),
    ),
    check("api_key_origin_allowed", sql.raw("origin IN ('manual', 'oauth')")),
    check(
      "api_key_oauth_origin_has_grant",
      sql.raw("(origin = 'oauth') = (oauth_grant_id IS NOT NULL)"),
    ),
    check(
      "api_key_rate_limit_positive",
      sql.raw(
        "(rate_limit_per_minute IS NULL) OR (rate_limit_per_minute >= 1)",
      ),
    ),
  ],
);

/** AK-4/MC-22: bounded, shared admission counters; no raw key material is stored. */
/** Shared ingress budgets contain keyed digests, never credentials or client addresses. */
export const requestRateLimitCounterTable = pgTable(
  "request_rate_limit_counter",
  {
    bucket: text("bucket").notNull(),
    keyHash: text("key_hash").notNull(),
    windowStartedAt: timestamp("window_started_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    count: integer("count").notNull().default(0),
    expiresAt: timestamp("expires_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.bucket, table.keyHash] }),
    check(
      "request_rate_limit_counter_bucket_check",
      sql`${table.bucket} IN ('anonymous_scim_failure', 'scim_connection', 'anonymous_invitation', 'anonymous_csp_report', 'step_up_challenge', 'step_up_proof_failure', 'step_up_email_otp_send', 'mcp_oauth_ip', 'mcp_oauth_client', 'session_write', 'mcp_transport')`,
    ),
    check(
      "request_rate_limit_counter_hash_check",
      sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check("request_rate_limit_counter_count_check", sql`${table.count} >= 0`),
    check(
      "request_rate_limit_counter_expiry_check",
      sql`${table.expiresAt} > ${table.windowStartedAt}`,
    ),
    index("request_rate_limit_counter_expires_idx").on(table.expiresAt),
  ],
);

export const apiKeyRateLimitCounterTable = pgTable(
  "api_key_rate_limit_counter",
  {
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apikeyTable.id, { onDelete: "cascade" }),
    bucket: text("bucket").notNull(),
    windowStartedAt: timestamp("window_started_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    requestCount: integer("request_count").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.apiKeyId, table.bucket],
      name: "api_key_rate_limit_counter_pkey",
    }),
    check(
      "api_key_rate_limit_counter_bucket",
      sql.raw("bucket IN ('total', 'mcp_write', 'mcp_bulk', 'mcp_burst')"),
    ),
    check(
      "api_key_rate_limit_counter_nonnegative",
      sql.raw("request_count >= 0"),
    ),
  ],
);

/** GM-T1..6: closed, audience-specific runtime noun overrides. */
export const terminologyOverrideTable = pgTable(
  "terminology_override",
  {
    scope: text("scope").notNull(),
    workspaceId: text("workspace_id").references(() => workspaceTable.id, {
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
    audience: text("audience").notNull().default("both"),
    termKey: text("term_key").notNull(),
    locale: text("locale").notNull(),
    forms: jsonb("forms").$type<Record<string, string>>().notNull(),
  },
  (table) => [
    check(
      "terminology_override_scope",
      sql.raw("scope IN ('instance', 'workspace')"),
    ),
    check(
      "terminology_override_scope_workspace",
      sql.raw(
        "(scope = 'instance' AND workspace_id IS NULL) OR (scope = 'workspace' AND workspace_id IS NOT NULL)",
      ),
    ),
    check(
      "terminology_override_audience",
      sql.raw("audience IN ('agent', 'customer', 'both')"),
    ),
    check(
      "terminology_override_term_key",
      sql.raw(
        "term_key IN ('work_item', 'project', 'cycle', 'module', 'epic', 'request', 'submission', 'service', 'change')",
      ),
    ),
    check(
      "terminology_override_locale",
      sql.raw("length(locale) BETWEEN 2 AND 35"),
    ),
    check(
      "terminology_override_forms",
      sql.raw(
        `jsonb_typeof(forms) = 'object' AND forms ? 'other' AND (forms - ARRAY['zero','one','two','few','many','other']::text[]) = '{}'::jsonb AND NOT jsonb_path_exists(forms, '$.* ? (@.type() != "string" || @ == "")') AND octet_length(forms::text) <= 8192`,
      ),
    ),
    uniqueIndex("terminology_override_instance_unique")
      .on(table.audience, table.termKey, table.locale)
      .where(sql.raw("scope = 'instance'")),
    uniqueIndex("terminology_override_workspace_unique")
      .on(table.workspaceId, table.audience, table.termKey, table.locale)
      .where(sql.raw("scope = 'workspace'")),
  ],
);

/** CP-12/24: raw invitation credentials never survive the initial fragment handoff. */
export const customerInvitationAuthContinuationTable = pgTable(
  "customer_invitation_auth_continuation",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    invitationId: text("invitation_id")
      .notNull()
      .references(() => invitationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    credentialHash: text("credential_hash").notNull(),
    acceptedUserId: text("accepted_user_id"),
    nonceHash: text("nonce_hash").notNull(),
    expiresAt: timestamp("expires_at", {
      mode: "date",
      withTimezone: true,
    }).notNull(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      name: "customer_invitation_auth_user_fk",
      columns: [table.acceptedUserId],
      foreignColumns: [userTable.id],
    })
      .onDelete("set null")
      .onUpdate("cascade"),
    index("customer_invitation_auth_accepted_user_idx").on(
      table.acceptedUserId,
    ),
    uniqueIndex("customer_invitation_auth_nonce_hash_unique").on(
      table.nonceHash,
    ),
    index("customer_invitation_auth_invitation_expiry_idx").on(
      table.invitationId,
      table.expiresAt,
    ),
    index("customer_invitation_auth_expiry_idx").on(table.expiresAt),
    check(
      "customer_invitation_auth_nonce_sha256",
      sql.raw("nonce_hash ~ '^[a-f0-9]{64}$'"),
    ),
  ],
);

/**
 * D-D (product decision, 12 Nov 2026): explicit per-person customer reach to an engagement. A customer's
 * authority remains their single organisation-scope `customer` role; reach requires both the
 * project's `organisation_id` matching the customer's organisation and a row here.
 */
export const customerProjectAccessTable = pgTable(
  "customer_project_access",
  {
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    grantedBy: text("granted_by").references(() => personTable.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "customer_project_access_pkey",
      columns: [table.personId, table.projectId],
    }),
    index("customer_project_access_project_idx").on(table.projectId),
  ],
);

/**
 * D-D / CP-21 / CP-24: projects selected by the inviter on a customer-scope invitation, granted in
 * `customer_project_access` inside the acceptance transaction.
 */
export const customerInvitationProjectTable = pgTable(
  "customer_invitation_project",
  {
    invitationId: text("invitation_id")
      .notNull()
      .references(() => invitationTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projectTable.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "customer_invitation_project_pkey",
      columns: [table.invitationId, table.projectId],
    }),
    index("customer_invitation_project_project_idx").on(table.projectId),
  ],
);

// ---- Remote MCP with OAuth sign-in tables ----
/**
 * Remote MCP with OAuth sign-in (`docs/superpowers/specs/2026-11-29-mcp-oauth-design.md` 6.1).
 * No plaintext token is stored anywhere: every `*_hash` column is sha256 base64url of a
 * `tdo_`, `tdr_` or `tdc_` token, and a confidential client secret is an Argon2id PHC string.
 */
const oauthTimestamp = (name: string) =>
  timestamp(name, { mode: "date", withTimezone: true });

/** Pre-registered clients only: an administrator creates every row. */
export const oauthClientTable = pgTable(
  "oauth_client",
  {
    id: text("id")
      .$defaultFn(() => createId())
      .primaryKey(),
    clientName: text("client_name").notNull(),
    redirectUris: text("redirect_uris").array().notNull(),
    isPublic: boolean("is_public").notNull(),
    secretHash: text("secret_hash"),
    createdVia: text("created_via").notNull().default("admin"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
    lastUsedAt: oauthTimestamp("last_used_at"),
  },
  (table) => [
    check(
      "oauth_client_secret_matches_kind",
      sql`(${table.isPublic} AND ${table.secretHash} IS NULL) OR (NOT ${table.isPublic} AND ${table.secretHash} IS NOT NULL)`,
    ),
    check(
      "oauth_client_redirect_uris_present",
      sql`cardinality(${table.redirectUris}) BETWEEN 1 AND 20`,
    ),
    check(
      "oauth_client_created_via_allowed",
      sql`${table.createdVia} IN ('admin', 'dcr')`,
    ),
    check(
      "oauth_client_name_bounded",
      sql`char_length(${table.clientName}) BETWEEN 1 AND 100`,
    ),
  ],
);

/** One grant owns one hidden `is_mcp` key row (`api_key_id`); the key carries the authority. */
export const oauthGrantTable = pgTable(
  "oauth_grant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClientTable.id, { onDelete: "cascade" }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id")
      .notNull()
      .unique()
      .references(() => apikeyTable.id, { onDelete: "cascade" }),
    familyId: uuid("family_id").notNull().defaultRandom(),
    toolCatalogVersion: integer("tool_catalog_version").notNull().default(0),
    refreshIdleExpiresAt: oauthTimestamp("refresh_idle_expires_at").notNull(),
    absoluteExpiresAt: oauthTimestamp("absolute_expires_at").notNull(),
    revokedAt: oauthTimestamp("revoked_at"),
    revokedReason: text("revoked_reason"),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
    lastUsedAt: oauthTimestamp("last_used_at"),
  },
  (table) => [
    index("oauth_grant_person_idx").on(table.personId),
    index("oauth_grant_client_idx").on(table.clientId),
    check(
      "oauth_grant_revoked_reason_allowed",
      sql`${table.revokedReason} IS NULL OR ${table.revokedReason} IN ('user', 'admin', 'deactivation', 'security', 'reuse')`,
    ),
    check(
      "oauth_grant_revoked_has_reason",
      sql`(${table.revokedAt} IS NULL) = (${table.revokedReason} IS NULL)`,
    ),
  ],
);

/** Every refresh token ever issued for a grant keeps its row, so replay of an old one is seen. */
export const oauthRefreshTokenTable = pgTable(
  "oauth_refresh_token",
  {
    hash: text("hash").primaryKey(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => oauthGrantTable.id, { onDelete: "cascade" }),
    familyId: uuid("family_id").notNull(),
    consumedAt: oauthTimestamp("consumed_at"),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("oauth_refresh_token_grant_idx").on(table.grantId)],
);

export const oauthAccessTokenTable = pgTable(
  "oauth_access_token",
  {
    hash: text("hash").primaryKey(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => oauthGrantTable.id, { onDelete: "cascade" }),
    expiresAt: oauthTimestamp("expires_at").notNull(),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("oauth_access_token_grant_idx").on(table.grantId),
    index("oauth_access_token_expiry_idx").on(table.expiresAt),
  ],
);

/** Parameters live server-side, so the browser URL carries only the request id. */
export const oauthAuthorizationRequestTable = pgTable(
  "oauth_authorization_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClientTable.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    toolCatalogVersion: integer("tool_catalog_version").notNull().default(0),
    state: text("state"),
    boundUserId: text("bound_user_id").references(() => userTable.id, {
      onDelete: "cascade",
    }),
    consumedAt: oauthTimestamp("consumed_at"),
    expiresAt: oauthTimestamp("expires_at").notNull(),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("oauth_authorization_request_expiry_idx").on(table.expiresAt),
  ],
);

/** A code is a snapshot of the approved request; deleted on first use, 60 seconds long. */
export const oauthStepUpTable = pgTable(
  "oauth_step_up",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClientTable.id, { onDelete: "cascade" }),
    capabilitiesHash: text("capabilities_hash").notNull(),
    expiresAt: oauthTimestamp("expires_at").notNull(),
    usedAt: oauthTimestamp("used_at"),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("oauth_step_up_person_idx").on(table.personId)],
);

export const oauthAuthCodeTable = pgTable(
  "oauth_auth_code",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClientTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => userTable.id, { onDelete: "cascade" }),
    personId: text("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    capabilities: jsonb("capabilities").$type<string[]>().notNull(),
    toolCatalogVersion: integer("tool_catalog_version").notNull().default(0),
    stepUpId: uuid("step_up_id").references(() => oauthStepUpTable.id, {
      onDelete: "set null",
    }),
    expiresAt: oauthTimestamp("expires_at").notNull(),
    createdAt: oauthTimestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("oauth_auth_code_expiry_idx").on(table.expiresAt)],
);
