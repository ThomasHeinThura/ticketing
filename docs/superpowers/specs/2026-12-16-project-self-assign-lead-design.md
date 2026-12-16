# Controlled Project Lead Self-Assignment (`project:self_assign_lead`)

Status: Approved by Thomas on 16 Dec 2026 (Revision 4 incorporating Sol Round 3 precision fixes before implementation). Code requires independent high-tier review because it adds a capability and updates project roster authorization rules.

## 1. Intent and why

In TaskDesk, workspace `owner`, `admin`, and `manager` roles reach all projects in their workspace and retain their workspace authority additively when given a project role (`D-E`, 12 Nov 2026). Previously, when a workspace manager joined an existing project via `POST /api/projects/{projectId}/join`, they received `project-member` and were blocked by `cannot_grant_to_self` from adding themselves directly as `project-lead` or switching their own roster row from `project-member` to `project-lead`. At the same time, the Project Members table rendered an active role `<Select>` on the caller's own row that failed with `403` when changed.

The goal is to let each workspace independently decide whether qualified workspace `owner`, `admin`, and `manager` users can explicitly accept `project-lead` responsibility (and step down from `project-lead` to `project-member`) without adding any new authority, weakening reach isolation, or overriding existing workspace restrictions.

## 2. Governing rule and non-goals

Governing rule:

> A qualified workspace `owner`, `admin`, or `manager` in a non-impersonated staff browser session may explicitly assign themselves `project-lead` (or step down from direct `project-lead` to `project-member`) only when the workspace permits it and the assignment grants no additional authority.

Goals:
- Add one new workspace-configurable capability, `project:self_assign_lead`, under **Workspace Settings -> Roles -> Projects**.
- Allow independent per-workspace control: Workspace A can enable it for `manager` while Workspace B disables it without affecting `project:manage_members`.
- Enable it by default for `owner`, `admin`, and `manager` in new workspaces, and backfill existing workspaces safely without altering customized `admin` or `manager` roles.
- Reuse the existing **Project Settings -> Members** table dropdown and **Add member** dialog, replacing the broken own-row `<Select>` with a read-only `<Badge>` whenever self-assignment is prohibited or caller identity is unavailable.
- Allow a direct `project-lead` whose qualifying workspace role holds `project:manage_members` and `project-member` parity to step down to `project-member` even if `project:self_assign_lead` was later disabled.
- Correct two stale project-member behaviours (`isAuthorityReplacingWorkspaceRole` warning and `Project lead` role description).

Non-goals and anti-goals:
- No automatic promotion when joining, creating, or viewing a project. Keep `POST /api/projects/{projectId}/join` unchanged (`project-member` only).
- No `instance:admin` bypass. Instance administrators without an eligible workspace role and required permissions cannot self-assign.
- No changes to automatic project visibility (`owner`, `admin`, `manager` keep workspace-wide project reach).
- No changes to `grantProjectCreatorLead` (`apps/api/src/project/project-creator-grant.ts`), which grants `project-lead` on project creation whenever `membership.sees_all = false` (that stored-column check stays separate from evaluator reach).
- Never allow self-assignment to `project-viewer`, custom project roles, inherited ancestor rows, or externally managed rows.
- Never allow `lead`, `member`, `viewer`, or custom workspace roles to hold `project:self_assign_lead` or self-assign.

## 3. Capability, role rules, and migration

### 3.1 Capability definition

- Key: `project:self_assign_lead`
- Group: `Projects`
- Implications: `[]` (empty on purpose). It must NOT imply `project:manage_members`, because adding it to an existing workspace's `manager` or `admin` role would otherwise re-grant `project:manage_members` if an administrator had deliberately removed it.
- Description (authoritative across `docs/technical/permissions.md` and `packages/permissions/src/capabilities.ts`):
  `Allow users to assign themselves as Project Lead. Requires Manage project members and all permissions of the Project Lead role. Available only to workspace Owners, Admins and Managers.`
- `AUTHORITY_GRANTING` (`packages/permissions/src/elevated.ts`): Excluded. Self-assignment checks full rank and expanded capability parity against the target project role, so the caller cannot acquire any permission or rank they do not already hold.
- Default built-in holders (`packages/permissions/src/roles.ts`): `owner`, `admin`, and `manager` only (`lead`, `member`, `viewer`, and `customer` do not hold it).

### 3.2 Eligibility restriction in Workspace Roles

Only system workspace `owner` (locked), `admin` (configurable), and `manager` (configurable) may hold `project:self_assign_lead`.

- Backend role validation (`apps/api/src/workspace/role-service.ts`):
  - Validate against the **computed capability closure** (covering both `capabilities` array and legacy `permission` object bodies) so legacy payloads cannot slip past validation.
  - `createRole` rejects `project:self_assign_lead` with `InvalidCapabilityError` (`400 invalid_capability`) when requested directly (`POST /api/workspace/{workspaceId}/roles`), because newly created roles are always custom roles (`isSystem = false`).
  - When `createRole` clones an existing role via `cloneFromRoleId` (for example cloning `admin` or `manager`), it strips `project:self_assign_lead` alongside `instance:*` capabilities before constructing `closure`, so cloning `Manager` continues to succeed.
  - `updateRole` (`PATCH /api/workspace/{workspaceId}/roles/{roleId}`) rejects `project:self_assign_lead` (`400 invalid_capability`) whenever the target role is not a system workspace role with key `owner`, `admin`, or `manager` (covering `lead`, `member`, `viewer`, and custom workspace roles). (Project-scope roles only allow name and description edits through `updateProjectRoleDetails`.)
- `RL-3` note for customized `admin`: If migration `0250` leaves `project:self_assign_lead` disabled on an existing customized `admin` role, an administrator holding `admin` cannot grant it under `RL-3` until the workspace `owner` enables it on `admin` first.
- Frontend Role Editor (`apps/web/src/components/settings/roles/role-capabilities-panel.tsx`):
  - On `lead`, `member`, `viewer`, and custom roles: disable the `project:self_assign_lead` checkbox with localized reason `roles:matrix.selfAssignLeadEligibleRolesOnly`.
  - On `admin` and `manager`: disable the `project:self_assign_lead` checkbox when `project:manage_members` is unticked, with localized reason `roles:matrix.requiresManageMembers`. Unticking `project:manage_members` can also strip `project:self_assign_lead` from the draft.

### 3.3 Migration `0250_project_self_assign_lead.sql` and boot seed protection

Existing workspaces store serialized capability arrays on `role` rows. Existing customizations must remain untouched:

| Existing role row condition | Migration `0250` behavior |
|---|---|
| `owner` (`is_system = true`, `scope = 'workspace'`) | Add `project:self_assign_lead` if missing |
| `admin` (`is_system = true`, `scope = 'workspace'`, uncustomized) | Add `project:self_assign_lead` if missing |
| `admin` (customized: missing any pre-`0250` declared capability or holding anything outside pre-`0250` expanded closure) | Leave unchanged (disabled until explicitly enabled) |
| `manager` (`is_system = true`, `scope = 'workspace'`, uncustomized) | Add `project:self_assign_lead` if missing |
| `manager` (customized) | Leave unchanged (disabled until explicitly enabled) |
| `lead`, `member`, `viewer`, custom roles, project roles | Leave unchanged |
| Materialized `project-lead` (`is_system = true`, `scope = 'project'`) holding either stock description (`'Runs the project: manages members and settings, assigns and triages work.'` or `'Project-scope lead granted to the creator of a project (rbac.md built-in lead capabilities).'`) | Update `description` to `'Runs the project: manages members, assigns and triages work.'` (leaving custom admin descriptions untouched) |

Additional safeguards:
- **Set-equivalence containment check:** Because migration `0236` appended `organisation:manage` unsorted and `role-service.ts` writes expanded closures on save, migration `0250` uses one `UPDATE` statement with `WHERE "scope" = 'workspace' AND "is_system" = true AND "key" IN ('owner', 'admin', 'manager') AND NOT ("capabilities" ? 'project:self_assign_lead')` and tests `jsonb_typeof("capabilities") = 'array' AND "capabilities" @> '<PRE_0250_DECLARED_JSON>'::jsonb AND '<PRE_0250_EXPANDED_JSON>'::jsonb @> "capabilities"` for `admin` and `manager`. Keeping `"key" IN ('owner', 'admin', 'manager')` as the single `"key" IN (...)` clause and `'["project:self_assign_lead"]'::jsonb` satisfies `tests/api/workspace/role-migration-seed.test.ts`.
- **Literal pinning test (`tests/api/workspace/role-migration-seed.test.ts`):** Register `"project:self_assign_lead": "0250_project_self_assign_lead.sql"` in `ADDED_AFTER_0145`, and add a unit test that parses the four JSONB array literals out of `0250_project_self_assign_lead.sql` and asserts exact equality with `BUILT_IN_ROLES[key].capabilities` (minus `project:self_assign_lead`) and `expandCapabilities(..., { tier: "workspace" })` (minus `project:self_assign_lead`).
- **Empty `Admin` boot-seed protection (`apps/api/src/workspace/built-in-roles.repository.ts`):** Migration `0123` inserted empty `owner`/`admin` reach carriers with `is_editable = false`, whereas canonical `admin` rows have `is_editable = true`. Add `eq(schema.roleTable.isEditable, false)` to the `capabilities = '[]'::jsonb` carrier fill in `seedWorkspaceBuiltInRolesFor` so an `admin` role intentionally saved with `[]` (and skipped by migration `0250`) is never re-populated with full `admin` capabilities at application boot.

## 4. Runtime evaluation, grant lifecycle, API, and UI design

### 4.1 No Instance Admin bypass, credential fence, and workspace-grant prerequisite attribution

In `apps/api/src/project/members/actor.ts`, `resolveRosterActorAuthority` sets `held = null` and `rank >= 100` for non-keyed `instance:admin` users for normal roster administration. Self-assignment must never read `actor.held === null`, `actor.rank`, or project-role capabilities from `authorityFor`:

- `resolveRosterActorAuthority` derives separate self-assignment fields exclusively from **validated effective system `owner`/`admin`/`manager` workspace grant(s) in `input.workspaceId`** (whether native or IdP-mapped via `oidc_group` / `scim_group` / `jit_default`, while excluding `instance` grants and excluding `project` grants):
  - `eligibleSelfWorkspaceRole: boolean`: true only when `identity.credential === "session"` (which excludes `api_key`, `mcp_key`, and `impersonation`), `identity.side === "staff"`, and `identity.authority` contains at least one effective grant matching `grant.scope === "workspace" && grant.scopeId === input.workspaceId && workspaceRoleSeesAllProjects(grant.roleKey)`. (If a user's native `workspace_member.role` is demoted from `manager` to `member` while an active mapped IdP `manager` workspace grant remains alongside active `workspace_member` admission, they still qualify through that mapped `manager` grant; self-assignment eligibility and workspace-wide reach end when the last qualifying workspace grant in that workspace is lost.)
  - `workspaceSelfHeld: ReadonlySet<string>`: expanded capability union (`expandCapabilities(..., { tier: "workspace" })`) across ONLY those validated eligible workspace grants in `input.workspaceId`.
  - `workspaceSelfRank: number`: maximum rank across ONLY those validated eligible workspace grants in `input.workspaceId`.
- Why workspace-grant-only attribution is mandatory: requiring `workspaceSelfHeld` (not project-unioned authority) to supply `project:manage_members`, `project:self_assign_lead`, and target-role capability parity ensures that if an administrator removes `project:manage_members` from `manager` in workspace settings, a caller who already holds a `project-lead` row on the project cannot borrow `project:manage_members` from `project-lead` to self-demote or retry self-writes.
- `RosterActor` carries `credential` alongside `actorId`, `personId`, and the derived fields so the transaction can re-resolve fresh authority.

### 4.2 In-transaction locked re-resolution on self-writes

- Before entering the locked transaction, and again as step 1 inside the self-write path, immediately refuse `actor.credential !== "session"` with `403 cannot_grant_to_self` before calling `resolveIdentity`.
- Inside `db.transaction(async (tx) => ...)`, acquire locks in repo-wide order and re-resolve inside `tx`:

1. `await lockWorkspaceRoleAssignment(tx, scope.workspaceId)` (serializes with role edits and workspace member changes).
2. `await lockProjectHierarchy(tx, scope.workspaceId)` (serializes with parent/child project moves).
3. `await requireProject(tx, scope)`.
4. `const person = await requireTargetPerson(tx, input.personId)` (`lockPersonById` `FOR UPDATE`). Require `person.side === "staff" && person.active && (await isWorkspaceMemberPerson(tx, scope.workspaceId, person.userId))` under lock on **both** `addProjectMember` (`POST`, returning `422 person_not_eligible`) and `updateProjectMemberRole` (`PATCH` self path, returning `403 cannot_grant_to_self` / `422 person_not_eligible` if removed from `workspace_member`, preventing a surviving IdP `membership` grant from authorizing a self-write after `workspace_member` removal). Similarly, check `await isWorkspaceMemberPerson(db, scope.workspaceId, actor.actorId)` when computing `selfAssignableRoleKeys` in `GET /api/projects/{projectId}/members` so a non-member `instance:admin` always receives `[]`.
5. `const ancestorIds = await loadProjectAncestorIds(tx, scope.workspaceId, scope.projectId)`.
6. `if (!(await lockProjectMembershipScopes(tx, [scope.projectId, ...ancestorIds]))) throw new HTTPException(404, { message: "Project not found" })`.
7. Re-resolve live identity inside `tx`: `const liveIdentity = await resolveIdentity({ userId: actor.actorId, credential: "session" }, tx)`, verify `liveIdentity && liveIdentity.personId === person.id`, and compute `{ eligibleSelfWorkspaceRole, workspaceSelfHeld, workspaceSelfRank }` from `liveIdentity`.

### 4.3 Grant lifecycle across demotion and workspace removal

- **Provenance on `POST` and `PATCH`:**
  - Self `POST` writes `source_kind = 'direct'`, `direct_origin = 'admin'`, `granted_by_person_id = actor.personId`.
  - Self `PATCH` updates the existing active direct grant row in place:
    - When `grant.directOrigin === "project_creator"`, update ONLY `role_id` and `updated_at` (`setDirectGrantRole`), preserving `direct_origin = 'project_creator'` and `granted_by_person_id = NULL` so `membership_grant_source_shape_check` holds and `project_creator` revocation remains intact.
    - When `grant.directOrigin === "admin"` and transitioning `project-member -> project-lead` (self-promotion), update `role_id = role.roleId`, `granted_by_person_id = actor.personId`, and `updated_at = now` so the resulting `project-lead` grant is identified as self-issued (`granted_by_person_id = person_id`).
    - When `grant.directOrigin === "admin"` and stepping down `project-lead -> project-member`, update ONLY `role_id` and `updated_at` (`setDirectGrantRole`), preserving `granted_by_person_id` (a self-issued grant keeps `granted_by_person_id = person_id`, while an admin-issued grant keeps `granted_by_person_id = otherAdminPersonId`).
  - Ordinary non-self `PATCH` by another administrator (`actor.personId !== person.id`, `current.roleId !== role.roleId`): when the existing active direct grant has `direct_origin === "admin"`, update `role_id = role.roleId`, `granted_by_person_id = actor.personId`, and `updated_at = now` (`setAdminDirectGrantRole`) so another administrator's re-assignment supersedes self-issuance and becomes an independent admin-issued grant (`granted_by_person_id <> person_id`). When `grant.directOrigin === "project_creator"`, keep `setDirectGrantRole` (updating `role_id` and `updated_at` only so `membership_grant_source_shape_check` and creator cleanup stay intact).
- **Disabling `project:self_assign_lead` vs effective workspace demotion:**
  - Disabling `project:self_assign_lead` on the workspace role blocks ONLY self-promotion to `project-lead` and same-role `project-lead` retries; the Manager retains `eligibleSelfWorkspaceRole`, workspace-wide project reach, existing project membership, and controlled step-down (`project-lead -> project-member`, including same-role `project-member` retries) so long as their eligible workspace grant holds `project:manage_members` and `project-member` parity.
  - Like `POST /join`, `grantProjectCreatorLead` (`tests/api-integration/project-creator-lead.test.ts:642-650`), and admin-assigned `project-lead` rows, explicit direct roster grants represent accepted per-project responsibility (which ordinary workspace `member` and `lead` users also hold) and remain on the project roster if the user loses their last qualifying (`owner`/`admin`/`manager`) workspace grant while remaining an active workspace member (including any ancestor inheritance of that explicit project grant until a roster manager edits or removes it on **Project Settings -> Members**). If a user's native `workspace_member.role` is changed from `manager` to `member` while an active mapped IdP (`oidc_group` / `scim_group` / `jit_default`) `manager` grant remains alongside active `workspace_member` admission, they still qualify through that mapped `manager` grant; immediately upon losing the last qualifying (`owner`/`admin`/`manager`) workspace grant in that workspace, `eligibleSelfWorkspaceRole` drops to `false` (`selfAssignableRoleKeys` becomes `[]`), workspace-wide project reach ends, and further self-assignment or self-role changes are refused.
- **Workspace membership end (removal, leave, or account deletion):**
  - Whenever `workspaceMemberRoles(tx, workspaceId, userId).length === 0` in `remove-workspace-member.ts`, `leave-workspace.ts`, or `delete-account-data.ts` (alongside `revokeProjectCreatorGrantsForMember`), resolve the departing person via `const departingPerson = await findCreatorPerson(tx, userId)` (locking the person row first, then locking matching grants `FOR UPDATE`), and revoke ONLY the active self-issued direct project grants belonging to that departing person in that workspace: `scope = 'project' AND scope_id IN (SELECT id FROM project WHERE workspace_id = workspaceId) AND person_id = departingPerson.id AND source_kind = 'direct' AND direct_origin = 'admin' AND granted_by_person_id = departingPerson.id AND revoked_at IS NULL`. Set `revoked_at = now`, `revocation_reason = 'direct_removed'`, `membership_id = NULL`, reproject `projectMembershipKeys` ONLY for the `(personId, "project", scopeId)` keys of rows actually revoked, and append `membership.changed` system audit rows (`actorId: null`, `actorType: "system"`, `after: { source: "project_roster", scope: "project", scopeId, role, granted: false, reason: "workspace_membership_ended" }`) ONLY for the rows actually revoked. Admin-granted rows (`granted_by_person_id <> departingPerson.id`), other users' grants in the same workspace, and the departing person's grants in other workspaces remain untouched (`project-creator-lead.test.ts:586-590`). Revoking these `project_creator` and self-issued grants ends all reach and notification inbox access (`canReadNativeInboxCandidate` in `apps/api/src/notification/native-inbox-reach.ts`) obtained through those revoked grants (while any independent surviving admin-assigned grant on the project or an ancestor remains separate).

### 4.4 Target parity, `selfAssignableRoleKeys`, and exact `POST`/`PATCH` ordering

Target parity helper `meetsTarget(workspaceSelfHeld, workspaceSelfRank, targetRole)`:
- Target key must be `"project-lead"` or `"project-member"` and resolved as a genuine system role (`isSystem === true`; fail closed if a non-system same-keyed row exists).
- When `GET .../members` evaluates an unmaterialized canonical role (`roleId === null`), read capabilities and rank from `BUILT_IN_ROLES[ROSTER_ROLE_DEFINITIONS[key].builtIn]`. When materialized, read stored capabilities via `loadProjectRoleCapabilities(tx, role.roleId)` and `role.roleRank`.
- `meetsTarget` is `true` iff `targetRole.roleRank <= workspaceSelfRank` AND every expanded capability of the target role is present in `workspaceSelfHeld`.

`GET /api/projects/{projectId}/members` returns `callerPersonId: actor.personId` and `selfAssignableRoleKeys`:
1. If `!eligibleSelfWorkspaceRole || !workspaceSelfHeld.has("project:manage_members")`, return `[]`.
2. Check caller's resolved entry on `loadRoster`:
   - If present and (`entry.source !== "direct"` OR `entry.managedExternally`), return `[]`.
   - If absent or direct `project-member`: return `["project-lead"]` iff `workspaceSelfHeld.has("project:self_assign_lead") && meetsTarget("project-lead")`, else `[]`.
   - If direct `project-lead`: return `["project-member"]` iff `meetsTarget("project-member")` (allowed even if `project:self_assign_lead` is disabled), else `[]`.
   - Any other direct role (`project-viewer` or custom project role): return `[]`.

Write enforcement in `service.ts` (never routed through `assertCanGrant(..., allowSelf = true)`):
- **Self `POST` (`addProjectMember`, `options.selfJoin !== true && person.id === actor.personId`):**
  1. Keep `person_not_eligible` (`422`) check (active staff member of workspace).
  2. Check `await findActiveDirectGrant(tx, person.id, scope.projectId)` FIRST: if a direct grant already exists (for instance the second of two concurrent `POST` calls), throw `409 already_member`.
  3. Resolve `role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey)` (`422 project_role_not_found` if null).
  4. Check `roster = await loadRoster(tx, scope)`: if caller appears on roster (inherited or externally managed row with no direct grant), throw `403 cannot_grant_to_self`.
  5. Require `input.roleKey === "project-lead"`, `eligibleSelfWorkspaceRole`, `workspaceSelfHeld.has("project:manage_members")`, and `workspaceSelfHeld.has("project:self_assign_lead")` (else `403 cannot_grant_to_self`).
  6. Require `meetsTarget("project-lead")` against `workspaceSelfHeld` / `workspaceSelfRank` (else `403 role_exceeds_caller_authority`).
- **Self `PATCH` (`updateProjectMemberRole`, `person.id === actor.personId`):**
  1. Find `current` on locked `loadRoster(tx, scope)` (else `404`).
  2. Reject `current.source !== "direct" || current.managedExternally` FIRST with `403 cannot_grant_to_self`.
  3. Require `eligibleSelfWorkspaceRole` and `workspaceSelfHeld.has("project:manage_members")` (else `403 cannot_grant_to_self`).
  4. Resolve `role = await resolveRosterRole(tx, scope.workspaceId, input.roleKey)` (`422 project_role_not_found` if null).
  5. Check **same-role idempotent retry BEFORE transition direction**: if `current.roleId === role.roleId`:
     - If `input.roleKey === "project-lead"`: require `workspaceSelfHeld.has("project:self_assign_lead")` (else `403 cannot_grant_to_self`) and `meetsTarget("project-lead")` (else `403 role_exceeds_caller_authority`), then return early (`200` no-op, no duplicate audit row).
     - If `input.roleKey === "project-member"`: require `meetsTarget("project-member")` (else `403 role_exceeds_caller_authority`), then return early (`200` no-op, no duplicate audit row).
     - Otherwise throw `403 cannot_grant_to_self`.
  6. Distinct-role transitions:
     - `current.roleKey === "project-member" && input.roleKey === "project-lead"`: require `workspaceSelfHeld.has("project:self_assign_lead")` (else `403 cannot_grant_to_self`) and `meetsTarget("project-lead")` (else `403 role_exceeds_caller_authority`).
     - `current.roleKey === "project-lead" && input.roleKey === "project-member"`: require `meetsTarget("project-member")` (else `403 role_exceeds_caller_authority`).
     - Any other transition: throw `403 cannot_grant_to_self`.
  7. Write grant (`setDirectGrantRole` on `project_creator` or step-down; `granted_by_person_id = actor.personId` on `admin` self-promotion; on non-self `PATCH` by another admin where `grant.directOrigin === "admin"` and `current.roleId !== role.roleId`, update `granted_by_person_id = actor.personId` alongside `role_id`), update `projectMembershipKeys`, write `membership.changed` audit (`source: "project_roster"`, `before`, `after`), and call `invalidateNativeAuthorization({ projectId })`.

### 4.5 API schema, UI changes, i18n, and copy fixes

- **API schema (`apps/api/src/project/members/schema.ts` & `tests/api-contract/openapi.json`):** Add optional `callerPersonId: z.string().optional()` and `selfAssignableRoleKeys: z.array(z.string()).optional()` to `projectMembersResponseSchema`, and regenerate `openapi.json` (`pnpm openapi:write`). Both additions are non-breaking for `oasdiff`.
- **Own roster row (`apps/web/src/components/project/members/project-members-settings.tsx`):**
  - Resolve `const ownIdentity = useOwnPersonId(data?.callerPersonId === undefined); const callerPersonId = data?.callerPersonId ?? ownIdentity.data;`.
  - When `callerPersonId === undefined` (for example an older or mocked response while `useOwnPersonId` is pending or failed), render a read-only `<Badge>` on rows rather than flashing a `<Select>` that might fail with `403 cannot_grant_to_self`.
  - When `member.personId === callerPersonId`: render read-only `<Badge>` whenever `selfAssignableRoleKeys.length === 0`; otherwise render `<Select>` showing the caller's current role alongside `selfAssignableRoleKeys`. When `member.personId !== callerPersonId`, keep existing `canManage && !member.managedExternally` `<Select>`.
- **Add member dialog (`AddMemberDialog`):**
  - Disable `#project-member-person` when `candidates.isLoading || (callerPersonId === undefined && ownIdentity.isLoading)` (preserving existing test expectations), exclude `candidate.personId === callerPersonId` unless `callerPersonId !== undefined && !rosterPersonIds.has(callerPersonId) && selfAssignableRoleKeys.includes("project-lead")`, and exclude all candidates while `callerPersonId === undefined`.
  - When `callerPersonId` is selected, preselect `"project-lead"` and limit the role selector to `selfAssignableRoleKeys`. When switching to another candidate, default/reset to `"project-member"` if needed.
- **Stale copy & helper fixes:**
  - `apps/web/src/components/project/members/project-members-model.ts`: Simplify `isAuthorityReplacingWorkspaceRole(workspaceRole)` to `!workspaceRoleSeesAllProjects(workspaceRole)` (using `@taskdesk/permissions`), matching `evaluator.ts` (`selectedGrantsFor`) for all non-additive roles including customized `viewer`.
  - `apps/api/src/project/members/roster.repository.ts` and `apps/api/src/project/project-creator-grant.repository.ts`: Update both stock `Project lead` descriptions (`ROSTER_ROLE_DEFINITIONS["project-lead"].description` and `insertProjectLeadRole`) to `"Runs the project: manages members, assigns and triages work."`.
  - `apps/web/src/components/settings/roles/capability-copy.ts` and all 19 `i18n/*.json` files + `i18n/schema.json`:
    - Add `roles.capabilityCatalog.labels.project__self_assign_lead` (English `"Project: self assign lead"` matching `capabilityLabel("project:self_assign_lead")`) and `.descriptions.project__self_assign_lead` (matching `plainDescription(...)`).
    - Add `roles.matrix.requiresManageMembers` and `roles.matrix.selfAssignLeadEligibleRolesOnly` across all 19 locales.
    - Update `settings.projectMembers.roleDescriptionLead` across all 19 locales keeping each locale's `{{term_project_one}}` and `{{term_work_item_other}}` placeholders while removing `"and settings"` in that locale's language.
- **Existing tests to update:** `tests/api/project/project-roster.test.ts` (new `resolveRosterActorAuthority` return shape), `apps/web/src/components/project/members/project-members-model.test.ts`, `apps/web/src/components/project/members/project-members-settings.test.tsx`, `apps/web/src/components/settings/roles/role-capabilities-panel.test.tsx`, `apps/web/src/components/settings/roles/capability-copy.test.ts`.

## 5. Approaches considered

1. **Approach A: Dedicated `project:self_assign_lead` capability (Chosen).** Adds `project:self_assign_lead` under Projects with `implies: []`, restricted to `owner`/`admin`/`manager`. Workspaces configure self-assignment independently of `project:manage_members`, and existing narrowed roles stay protected across migration `0250`.
2. **Approach B: Reuse `project:manage_members` without a new capability.** Smaller diff, but couples staffing other people on a project with self-assigning as Project Lead, so Workspace B could not disable one while keeping the other. Rejected because per-workspace role independence is a core requirement.
3. **Approach C: Dedicated Join-as-Lead UI button on Projects list / Overview.** Adds redundant UI outside Kaneo's existing roster controls and duplicates the `<Select>` already present in Project Settings -> Members. Rejected in favor of fixing the broken own-row `<Select>` and `AddMemberDialog`.

## 6. Verification criteria

All 16 scenarios below must pass in unit and dedicated scratch `_test` DB integration tests (never touching native PostgreSQL on port `62870`), plus local SIT 1 browser verification across desktop/tablet/mobile, light/dark themes, and roles:
1. Workspace A enabled vs Workspace B disabled for the same Manager.
2. Migration `0250` backfills uncustomized `owner`/`admin`/`manager` (both declared arrays and expanded closure arrays) while leaving customized `admin`/`manager`, `lead`, `member`, `viewer`, custom roles, and intentionally empty `[]` editable `admin` rows untouched across both migration and boot seeding.
3. Manager with `project:self_assign_lead` enabled but `project:manage_members` disabled on their workspace role is denied (including step-down even when they hold an existing `project-lead` grant that carries `project:manage_members`).
4. Narrowed Manager lacking a capability that `project-lead` holds (remove `work_item:assign`, which is not implied by `project:manage_settings` or `project:archive`, assert `!expandCapabilities(narrowedManager, { tier: "workspace" }).has("work_item:assign")`) is denied (`403 role_exceeds_caller_authority`).
5. `project-lead` rank above Manager's workspace rank (via direct DB fixture) is denied (`403 role_exceeds_caller_authority`).
6. Permission revoked concurrently or while the dropdown is open causes locked re-resolution inside the transaction to refuse `PATCH` (`403 cannot_grant_to_self`).
7. Instance Admin without an eligible workspace role in the workspace gets `selfAssignableRoleKeys: []`, `422 person_not_eligible` on `POST` if not a workspace member, and `403 cannot_grant_to_self` if workspace `member`/`lead`.
8. Custom workspace role with identical permissions to Manager is rejected by role editor/API (`400 invalid_capability`), stripped on clone, and denied at runtime.
9. Externally managed project membership row (`managedExternally: true`) returns `selfAssignableRoleKeys: []` and remains immutable; meanwhile a Manager whose qualifying `manager` workspace grant comes from an IdP mapping (alone or alongside a native `member` `workspace_member` row, per D-E) still qualifies until every qualifying workspace grant is lost.
10. Inherited project membership (including concurrent parent re-parenting race) returns `selfAssignableRoleKeys: []` and refuses direct child self-override.
11. Two simultaneous `POST` self-assignment requests result in one `200` and one `409 already_member` (one grant, one audit row); two simultaneous `PATCH` requests result in idempotent `200` with one audit row.
12. Disabling `project:self_assign_lead` after becoming `project-lead` preserves the direct membership, workspace-wide reach, and controlled step-down (`project-lead -> project-member` and `project-member` retry) while blocking `project-lead` promotion/retry; losing the last qualifying (`owner`/`admin`/`manager`) workspace grant (tested for both pure native `manager -> member` demotion and mixed native `member` + IdP `manager` losing the IdP grant) immediately removes `eligibleSelfWorkspaceRole` (`selfAssignableRoleKeys: []`) and workspace-wide reach while matching `POST /join` and creator-grant project roster persistence (`project-creator-lead.test.ts:642-650`); and workspace removal (`remove-workspace-member.ts`, `leave-workspace.ts`, `delete-account-data.ts`) revokes ONLY the departing person's self-issued grants in that workspace (`person_id = departingPerson.id AND granted_by_person_id = departingPerson.id`), leaving (a) another user's self-issued grant in the same workspace, (b) the departing person's self-issued grant in a second workspace, and (c) admin-issued or admin-updated (`PATCH` by another admin updating `granted_by_person_id`) grants intact, while immediately blocking both `GET /api/projects/{projectId}` AND `canReadNativeInboxCandidate` (`apps/api/src/notification/native-inbox-reach.ts`) where the revoked grants were the sole source of authority. Also verify step-down from a `project_creator` grant preserves `direct_origin = 'project_creator'` and `granted_by_person_id = null`.
13. Stepping down from `project-lead` to `project-member` keeps Manager's full additive workspace authority.
14. Existing `project-lead` on the project remains intact when a Manager self-assigns as `project-lead`.
15. Ordinary `project-lead` (workspace `member` or `lead`) sees a read-only `<Badge>` on their own row (`selfAssignableRoleKeys: []`).
16. Audit log records actor, target person, `before` role, and `after` role, and both `sees_all = true` and `sees_all = false` project creation paths continue to behave as before.
