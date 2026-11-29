# Customer organisation management for workspace managers

Status: Decided 29 Nov 2026 (council: Sonnet proposals + judge, Sol high review, coordinator). The owner delegated the open decisions to the council. Code needs the Sol review in slice 3 because it adds a capability, changes permission semantics and adds a schema change.

## 1. Intent and why

Creating, editing and deleting a customer organisation needs instance admin today. The owner cannot make every project manager an instance admin or give them God Mode. Project managers need to set up their own customers without a call to an admin.

The goal is to let a workspace manager do the safe, workspace-sized part of that work. The instance-wide and identity parts stay with admins.

## 2. Goals / non-goals / anti-goals

Goals
- A workspace manager can create an organisation for their customer, edit its name, key and default customer visibility, suspend it, invite customers through the existing invitation flow and link it to projects in their own workspace.
- The grant is a capability that a custom role can also hold.
- Every action is audited. No new way to reach another tenant's data.

Non-goals
- No `workspace_id` ownership model for organisations. They stay instance-global rows.
- No delegated deletion, restore or purge.
- No change to per-project customer access (`project:manage_members`) or to the invitation capability (`member:invite`).
- No new "Organisations" settings area. One page, next to Customer invitations.
- No inline contact creation in the organisation routes. Contacts go through the invitation flow.

Anti-goals
- Never give managers email domains, portal switch, quota, catalogue or identity/SSO. These touch other tenants or the IdP.
- Never let an IdP claim add this capability to a role. An IdP may only assign a role (see 6.2).
- Never fork the lifecycle code. One code path, two entry points.

## 3. Current state (cited)

Data model
- The `organisation` row has no `workspace_id`. Key and email domains are unique across the whole instance (`apps/api/src/database/schema.ts:2219-2266`; domain check in `organisation-lifecycle.ts:1040-1083`, which also compares IdP `domain_bindings`).
- Workspace ids are text (CUID2), not uuid (`schema.ts:217`).
- A workspace "serves" an organisation for project purposes if it has a live or recoverable project linked to it (`projectServesCustomer`, `workspaceServesOrganisation`, `apps/api/src/project/repository.ts:43-71`). An organisation with no project is served by nobody.
- Invitations use a different predicate: a live, non-archived project, or a published customer-visible request type assigned from the workspace (`apps/api/src/customer-invitation/repository.ts:46-70`).
- Customer reach is per person: `customer_project_access` plus `person.organisation_id` (D-D, `docs/technical/permissions.md:109`).

Write routes
- Create, PATCH, suspend and unsuspend share one policy: `instance:admin`, instance scope, session-only, not elevated (`apps/api/src/instance/policy.ts:12-33`). The comment calls it the retained God Mode table.
- Delete and restore use the same capability with `elevated: true` and a typed-name plus step-up pending action (`policy.ts:33-45`; `permissions.md:149-150`). Deletion archives projects in every serving workspace (`organisation-lifecycle.ts:530-595`).
- Identity connection routes are instance admin too (`policy.ts:434`).
- The suspend writer flips `active` and revokes sessions (`organisation-lifecycle.ts:1929`). It does not yet do the atomic external-grant retirement and reprojection that IP-22 requires (`docs/technical/feature-contracts-p3.md:1125-1132`).
- Create with an initial contact requires an assigned catalogue type (`organisation-lifecycle.ts:1522`).
- A customer identity needs `portal_access` on (`apps/api/src/permissions/resolve-identity.ts:421`).

Where managers are blocked
- `create-project.ts:143-190` throws 403 `instance_admin_required_for_new_customer_organisation` when the workspace does not serve the organisation, and again on a first link by a non-admin. Contract text: `permissions.md:185`. This is the 12 Nov rule that closed the open-sign-up finding (`docs/handover.md:48`).
- Customer invitations list only served organisations, active only, and only ID, key and name, under `member:invite` (`customer-invitation/policy.ts:13,41`; `customer-invitation/repository.ts:176-232`). So a manager cannot invite into a new customer, and that list cannot back an edit screen.

Capabilities
- There is no `organisation:*` capability. `manager` holds `project:create`, `project:manage_members`, `member:invite`, `request_type:manage` and `webhook:manage` (`permissions.md:101`). It has nothing on organisations.
- `AUTHORITY_GRANTING` already contains `project:manage_members` and `webhook:manage` (`packages/permissions/src/elevated.ts:40-50`). So managers already hold authority-granting capabilities. The precedent is "workspace capability, workspace reach".
- The IdP validator accepts any registered, composition-valid workspace capability except `sees_all`, and rejects `admin` and `owner` role keys (`apps/api/src/identity/repository.ts:1115-1140`).

What already works without admin
- Per-project customer roster (`project/policy.ts:81-110`) and customer invitations once an organisation is served.

Settings mechanism
- Instance settings already have an API and a form (`apps/api/src/instance/settings/index.ts:27`, `apps/web/src/components/god-mode/instance-settings-form.tsx:328`).

Screens
- God Mode directory and `OrganisationProfileEditor` (`apps/web/src/routes/agent/_layout/_authenticated/god-mode/organisations/index.tsx`, `components/god-mode/organisation-profile-editor.tsx`).
- Workspace settings > Customer invitations (`components/settings/customer-invitations/customer-invitations.tsx`, listed at `workspace-settings-frame.tsx:194-197`).

Why it is instance-level
- The row is global and its key and domains are shared with SSO routing.
- The profile mixes in cross-workspace data: quota, portal switch, catalogue, per-workspace defaults, identity.
- Deletion reaches into every workspace that serves it.
- It follows the workspace-creation precedent (D-A, `permissions.md:179`).

## 4. Approaches considered

A. Keep in God Mode. Safe, but does not solve the problem. Rejected.

B. Move the whole profile to workspace settings behind a role capability. The row is global. A manager could edit domains, quota or portal for other workspaces, or register a customer's email domain and block or divert their SSO. Cross-tenant write. Rejected.

C. Per-project customer access only. It already exists, but it needs the organisation and the customer to exist first. It cannot create either. Not enough alone.

D. New `organisation:manage` capability with a narrowed field set and an ownership boundary. Managers act only on organisations their workspace created. Admin keeps everything else. Chosen.

Variant on D, how to record "this workspace may manage this organisation":
- D1: one nullable column `organisation.created_by_workspace_id`.
- D2: a new `workspace_organisation(workspace_id, organisation_id)` table.
- D2 is more general but invites sharing, and sharing is an admin decision we do not want to open. D1 is one column and enough. D1 chosen.

## 5. Decision and rationale

Choose D with D1.

- It is the smallest change that removes both blockers: creating an organisation, and the first-link 403.
- It copies an existing pattern: `member:invite`, `webhook:manage` and `request_type:manage` are already workspace capabilities held by manager.
- It keeps the tenant boundary. A manager reaches only organisations their workspace created or already serves.
- It keeps IdP, domain, quota, portal and deletion with admins, where cross-tenant blast radius sits.

Grafts from the proposals
- From the security lens: the creation column, the instance switch default off, the per-workspace cap, generic key-conflict errors, "shared organisation is admin-edit only".
- From the product lens: a visible Customer organisations page with row actions and empty-state links.
- From the minimal lens: delegate to the existing lifecycle functions with a field allowlist.

Corrections to the proposals
- One proposal reused `organisation_project_default` as the creator record and said it might satisfy "serves". It will not. `workspaceServesOrganisation` reads `project` rows only (`repository.ts:43-71`). The reach helper must change, so we add the column.
- One proposal marked create as `elevated: true`. Create stays `elevated: false`, same as today (`policy.ts:20-22`). Elevation is for authority-granting or destructive acts.

Corrections from the Sol review (29 Nov)
- The creator column is text, not uuid.
- "Shared" covers recoverable projects and published catalogue assignments, not only live projects.
- Inline contact creation is dropped, so `member:invite` stays the only invitation authority.
- A separate management read is added. The invitation list cannot serve it.
- The onboarding journey ends with an admin activation step, because a new organisation has portal access off and no catalogue type.
- Suspend must first meet the IP-22 grant-retirement contract before it is delegated.
- The instance switch and cap get their own delivery slice.

## 6. Design

### 6.1 Data model
- Migration: add `organisation.created_by_workspace_id text NULL`, FK to `workspace.id`, `ON DELETE SET NULL`. Null means instance-created (admin only). A deleted creator workspace therefore turns its organisations into admin-only rows. No backfill. Index it.
- Two reach helpers. They keep the existing predicates separate and do not merge them.
  - `workspaceReachesOrganisation(ws, org)` = the existing project predicate (`projectServesCustomer`, live or recoverable) OR the existing invitation predicate (live non-archived project, or published catalogue assignment) OR `created_by_workspace_id = ws`. Use it in create-project, `listInvitableOrganisations`, `findInvitableOrganisation` and `GET /api/project/organisations`. Each reader keeps its own current predicate and adds only the creator branch. All four readers change in one PR, or an organisation becomes reachable in one place and not in another.
  - `organisationIsShared(org, exceptWs)` = another workspace serves it by a live project, OR a recoverable project (inside its purge window), OR a published catalogue assignment. This is the union of both existing predicates.
- Edit and suspend rule, stricter than reach: created by this workspace AND not shared. Otherwise instance admin only. The shared check runs inside the write transaction under the organisation row lock (`FOR UPDATE`), so a second workspace cannot start serving it between check and write.
- Organisation stays an instance-global row. Key and domain uniqueness unchanged.

### 6.2 Permissions
- New capability `organisation:manage`, group Workspace, scope workspace, reach required, `implies: []`, session-only. It does not imply `instance:*`.
- Built-in `manager` holds it. `lead`, `member`, `viewer`, `customer` do not. Custom roles may be granted it.
- Not authority-granting. It grants no access to any person. Reach to customer data still needs `customer_project_access`, which needs `project:manage_members`. Inviting still needs `member:invite`, which stays the only invitation authority. Record this in `permissions.md` and the `AUTHORITY_GRANTING` comment.
- IdP behaviour, chosen explicitly. An IdP can only assign a role, never add a capability to a role. The validator (`identity/repository.ts:1115-1140`) stays unchanged. So an IdP mapping to `manager` or to a custom role that holds `organisation:manage` carries the capability. No existing mapping, grant or reprojection result changes in a way that removes access: managers keep everything they had and gain the new capability. The abuse limits still apply: the instance switch is off by default, the per-workspace cap holds, the capability reaches only organisations the workspace created, and IdP-mapped people never get `instance:admin`. The earlier anti-goal "IdP cannot grant this capability" is replaced by this rule.
- Admin-only, unchanged: delete, restore, purge, legal hold, email domains, `portal_access`, quota, request catalogue, project defaults, identity/SSO, linking an existing organisation to another workspace.
- Create-project rule becomes: instance admin, OR workspace reaches the organisation (by project, catalogue or creation). An unreached ID still gets the same 403 as today, whether valid or not.
- Update the 12 Nov paragraph (`permissions.md:185`) and add a D-D neighbour: "customer organisation create, profile and suspend are a workspace capability for organisations the workspace created and no other workspace serves; delete, identity and domains are instance".

### 6.3 API and route policies
New workspace routes, all `organisation:manage`, workspace scope, session-only, impersonation refused:
- `GET /api/workspace/{ws}/customer-organisations/manage` is the management read. It lists organisations the workspace reaches, including suspended ones. Each row carries `id`, `name`, `key`, `status`, `defaultCustomerVisibility`, the profile ETag, `createdByWorkspace`, `editable` (created here and not shared) and `identityManaged`. Project and customer counts count only this workspace's projects and the people with access to them. It never lists a global directory. The invitation list (`member:invite`, active only, ID/key/name) stays as it is.
- `POST /api/workspace/{ws}/customer-organisations` create. Sets `created_by_workspace_id = ws`.
- `PATCH /api/workspace/{ws}/customer-organisations/{id}` edit profile, with ETag/version conflict as today.
- `POST .../{id}/suspend` and `.../unsuspend`.

Rules
- Body allowlist for these routes: `name`, `key`, `defaultCustomerVisibility`. Sending `emailDomains`, quota, `portalAccess`, catalogue, project defaults or an initial contact returns 400. Do not silently ignore.
- Contacts are added through the existing customer invitation flow. That flow keeps enforcing `member:invite` and its own reach check. The new routes do not bypass it.
- Organisations created this way start with empty domains, `portal_access` off and no catalogue type. Admin activation handoff: an admin turns portal access on and assigns a catalogue type before customers can sign in (`resolve-identity.ts:421`). Until then the organisation page shows "Waiting for an admin to enable the portal". The manager can still create the organisation, link projects and send invitations. Slice 3 verifies whether an invitation can be accepted while portal access is off, and the e2e test asserts the result.
- Handlers call the existing functions in `organisation-lifecycle.ts` with an actor descriptor and an allowed-field set. One audit path, one ETag path.
- Suspend and unsuspend use the shared status writer after slice 1 completes it: in one transaction it flips `active`, revokes sessions, retires external grants and reprojects affected keys. Reactivation does not revive retired grants (IP-22, `feature-contracts-p3.md:1125-1132`).
- Out-of-reach or foreign IDs return the same 404, as in `findInvitableOrganisation`. A reached but shared organisation returns 403 on write with a "managed by an instance admin" message and no detail about the other workspace.
- Key conflicts: workspace actors get a generic "key unavailable". Admins keep the specific 409. This stops key probing across tenants.
- Every route is registered in the route-policy registry (`check:route-policy`).

Abuse guards (open sign-up means anyone can become a manager of their own workspace)
- Instance runtime setting "workspace managers may create customer organisations", default OFF. The owner turns it on in God Mode. With it off, the create route returns 403 and the Create button is hidden. Edit and suspend of already-created organisations are unaffected.
- Per-workspace cap on created organisations. Default 25, an instance setting. The cap is enforced atomically: the count and the insert run in one transaction under a per-workspace lock, so concurrent creates cannot exceed it.
- Rate limit on create. Audit on every call.
- The new routes never list a global directory.

### 6.4 UI (Kaneo settings surface)
- New page: Workspace settings > Customer organisations, next to Customer invitations in `workspace-settings-frame.tsx`. Shown when the user holds `organisation:manage`.
- Table from the management read: name, key, status, project count, customer count. Row actions: Edit, Suspend/Unsuspend, Invite customers (deep link to `customer-invitations?organisation=`, shown when the user also holds `member:invite`), Open projects. Organisations the workspace cannot edit show read-only with "Managed by an instance admin".
- Create and Edit in a Kaneo sheet or dialog. Reuse `OrganisationProfileEditor` with a `mode="workspace"` prop that removes (not disables) the domains, portal, quota, catalogue and contact sections. Enforcement is server-side; hiding is only UX.
- No Delete control. A short note says an admin deletes organisations.
- Status line "Waiting for an admin to enable the portal" while portal access is off.
- Empty states on Customer invitations and the create-project modal link here when the user holds the capability, and say "ask an admin" when not.
- If an organisation has an identity connection, show a read-only "Single sign-on is managed by an instance admin" line.
- God Mode instance settings form gets the switch and the cap field.
- Only Kaneo and `packages/ui` components. `check:ui:raw-elements` and `check:tokens` must stay green. Strings in all locales.
- God Mode directory: unchanged, plus a "Created by workspace" column.

### 6.5 Security and abuse cases
- Cross-tenant edit: blocked by creator column plus the shared check under the row lock. Test it with two workspaces, including a recoverable project and a catalogue-only assignment.
- Domain squatting and SSO takeover: domains are admin-only and rejected with 400 for workspace actors.
- Key probing: generic conflict error for workspace actors.
- Spam organisations: switch default off, atomic cap, rate limit. Admin cleans up through the existing delete.
- Privilege creep: the capability does not imply admin, does not reach people, does not replace `member:invite`, and an IdP can only assign roles.
- Impersonated and API-key sessions: refused (session-only).
- Suspend: external grants retire atomically and do not come back on unsuspend.
- Deletion: untouched. Typed name, step-up, generation binding and the `pending_action` constraints stay as they are.

### 6.6 Audit
- Reuse `organisation.created`, the profile update and suspend actions. Add `actorWorkspaceId` and `via: "workspace"` to the metadata.
- Keep `project.customer_organisation_linked` on the first project link. Admins see all of it in the instance audit view.

### 6.7 Performance
- One extra indexed column and one extra OR branch in each reach check. Reach queries already run per request on `project.organisation_id`. Check that the invitation and project-selector queries still use their indexes. No new budget impact expected. If a perf gate moves, diagnose the query, never the threshold.

## 7. Rollout (ordered, PR-sized)

1. Suspend lifecycle prerequisite (high risk: identity, sessions, grants). Make the shared suspend/unsuspend writer meet IP-22: atomic external-grant retirement and reprojection with session revocation, and reactivation that does not revive retired grants. This helps admins today and is a precondition for delegating suspend (Sol 7). Tests: suspension and reactivation integration tests on a fresh `_test` database, including grant, reprojection and session checks; `test:permissions`. One independent Sol high-effort review.
2. Instance settings for the switch and cap (medium). Persisted settings keys, API validation, fetcher and God Mode form wiring, default OFF and 25 (Sol 8). Tests: settings API validation tests, component test for the form, default-value test. Terra review.
3. API and policy (high risk: permissions, tenant isolation, migration). Capability, migration with a text creator FK (Sol 1), the two reach helpers in all four readers, `organisationIsShared` covering live projects, recoverable projects and published catalogue assignments and checked under the organisation row lock (Sol 2), create-project gate change, the management read authorised by `organisation:manage` with suspended rows, ETags, scoped counts (Sol 5), the create, PATCH, suspend and unsuspend routes with the field allowlist and no inline contact (Sol 4), atomic cap under a per-workspace lock, audit metadata, `permissions.md` and role-table updates including the IdP rule (Sol 3), and the admin activation handoff text (Sol 6). Tests: permission matrix and `test:permissions`; `check:route-policy`; integration on a fresh `_test` database for manager allowed, lead/member/viewer/customer denied, foreign and instance-created organisation 404, shared organisation edit refused for each of the three shared relationships, a race between a second workspace starting to serve and a manager edit, forbidden fields 400 (including `initialContact`), a manager without `member:invite` cannot invite, generic key conflict, switch off, cap including concurrent creates, impersonation and API-key refusal, audit rows, first project link works for a creator workspace and still 403 for a foreign ID, delete and restore still admin-only; IdP tests: an existing manager mapping keeps access and gains the capability, a custom-role mapping with the capability is accepted, `admin`/`owner` stay refused, reprojection leaves existing grants intact; onboarding test: a created organisation has portal off and no catalogue, invitations follow the verified acceptance behaviour, and an admin enabling portal access and a catalogue type completes sign-in. One independent Sol high-effort review. Safe to merge with the switch off.
4. Web page (medium). Customer organisations page from the management read, reduced-mode editor, "waiting for admin" state, empty-state links, i18n. Tests: component tests for the reduced editor and gating; e2e journey on local SIT (manager creates organisation, links a project, invites a contact, admin enables portal and catalogue, customer signs in); denial journeys per role; desktop/tablet/mobile, light/dark; visual baselines only for the new page. Terra review.
5. Admin visibility and docs (low). God Mode "Created by workspace" column, status/roadmap/requirements rows, screens doc. Tests: component test, doc check. Self-review.

Slice 3 must also check, before coding: whether an invitation can be accepted while `portal_access` is off, the exact props of `OrganisationProfileEditor`, and purge internals.

## 8. Decisions taken

The owner delegated these decisions to the council on 29 Nov 2026. The coordinator took them with the Sol review applied.

1. The built-in manager holds `organisation:manage`. It is grantable to custom roles. It is not authority-granting, and `member:invite` stays separate. Taken.
2. An instance setting controls whether managers may create organisations. Default OFF. The owner turns it on in God Mode. Taken.
3. Delete and restore are admin-only. There is no retire action now. Taken.
4. Managers edit only `name`, `key` and default customer visibility. Contacts are added through the existing invitation flow, and `member:invite` is still enforced. Domains, portal, quota, catalogue and identity stay admin-only. Taken.
5. An organisation is shared when another workspace serves it by a live project, a recoverable project or a published catalogue assignment. Once shared, only an admin edits or suspends it, and only an admin links an existing organisation to another workspace. Taken.
6. The cap is 25 created organisations per workspace, enforced atomically. Taken.
7. IdP mappings: a mapping can only assign a role. The validator is unchanged, so managers and custom roles with `organisation:manage` stay mappable and no existing manager access is revoked. The instance switch, the cap and creator-only reach limit the exposure. Taken.
