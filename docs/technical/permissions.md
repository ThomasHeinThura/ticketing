# Permissions contract

Reach and authority are separate checks. Membership determines reachable resources; scoped roles supply capabilities. Authentication alone grants neither. Every route declares one policy. No provider claim grants instance administration or unrestricted reach.

A team that owns a project grants its members reach to that project. No person may add themselves to a team, including through a personal API key; an otherwise authorised person can remove themselves.

Project reordering returns and updates only projects the caller reaches. Unreachable, missing, and deleted project IDs receive the same 404; the positions of unreachable projects are not changed.

## Capabilities

| Group | Capability | Implies | Description |
| --- | --- | --- | --- |
| **Instance** | `instance:admin` | every `instance:*` | Administer the whole deployment (God Mode) |
| | `instance:read_audit` | | Read the instance audit log |
| | `instance:manage_plugins` | | Configure, test, enable and disable plugins |
| | `instance:manage_jobs` | | Change job cadence, enable/disable, trigger manually |
| | `instance:manage_terminology` | | Edit instance-level terminology overrides |
| **Workspace** | `workspace:read` | | See the workspace and its settings |
| | `workspace:update` | `workspace:read` | Edit workspace general settings |
| | `workspace:delete` | `workspace:update` | Delete the workspace |
| | `workspace:manage_members` | `workspace:read` | Add and remove workspace members |
| | `workspace:manage_roles` | `workspace:read` | Create and edit roles |
| | `organisation:manage` | | Create and manage customer organisations your workspace created |
| | `workspace:manage_settings` | `workspace:read` | Types, workflows, SLA policies, calendars, custom fields, labels, estimates, automations, canned responses, work item templates, workspace terminology |
| | `workspace:transfer_ownership` | `workspace:read` | Transfer ownership of the workspace to another existing member |
| **Projects** | `project:create` | | Create a project or managed service |
| | `project:read` | | See a project in reach |
| | `project:update` | `project:read` | Edit project fields, health, milestones, prerequisites, stakeholders, document links — **not** `parent_id` or `owner_team_id` |
| | `project:manage_members` | `project:read` | Manage the project roster and per-project roles, and the two reach-affecting fields `parent_id` and `owner_team_id` (see [Reach](#reach)) |
| | `project:self_assign_lead` | | Allow users to assign themselves as Project Lead. Requires Manage project members and all permissions of the Project Lead role. Available only to workspace Owners, Admins and Managers. |
| | `project:manage_settings` | `project:update` | Project states, features, labels, SLA and calendar assignment, automations |
| | `project:archive` | `project:update` | Archive, unarchive and restore require project reach, project:archive and workspace-level project:update; API keys also require the project:update scope. |
| | `project:delete` | `project:archive` | Soft-delete |
| **Work items** | `work_item:read` | | See work items in reach |
| | `work_item:create` | `work_item:read` | Create work items |
| | `work_item:update` | `work_item:read` | Edit title, description, dates, labels, custom fields; archive |
| | `work_item:delete` | `work_item:update` | Soft-delete |
| | `work_item:assign` | `work_item:read` | Assign to anyone on the roster |
| | `work_item:transition` | `work_item:read` | Change state, subject to workflow legality |
| | `work_item:rank` | `work_item:read` | Re-order within a state or backlog |
| | `work_item:set_priority` | `work_item:escalate_priority` | Set priority up or down |
| | `work_item:escalate_priority` | `work_item:read` | Raise priority only — the customer capability |
| | `work_item:export` | `work_item:read` | Export a view or list to CSV/XLSX |
| **Comments** | `comment:create` | `work_item:read` | Comment publicly |
| | `comment:create_internal` | `comment:create` | Comment internally |
| | `comment:update_own` | `comment:create` | Edit own comments within the window |
| | `comment:delete_own` | `comment:create` | Delete own comments |
| | `comment:update_any` | `comment:update_own` | Edit anyone's comment |
| | `comment:delete_any` | `comment:delete_own` | Delete anyone's comment |
| **Attachments** | `attachment:create` | `work_item:read` | Upload to a work item or comment |
| | `attachment:delete_own` | `attachment:create` | Delete own attachments |
| | `attachment:delete_any` | `attachment:delete_own` | Delete anyone's attachments |
| **Labels & fields** | `label:manage` | | Create, edit, delete labels |
| | `custom_field:manage` | | Define custom fields and sections |
| **Views** | `saved_view:read` | | List and open saved views and queues shared with you |
| | `saved_view:create` | `saved_view:read`, `work_item:read` | Create private saved views and queues |
| | `saved_view:share` | `saved_view:create` | Share a view with a team or the workspace |
| **Service desk** | `sla_policy:read` | | Read SLA policies and service calendars |
| | `sla_policy:manage` | `sla_policy:read` | Author policies and calendars |
| | `workflow:read` | | Read workflows |
| | `workflow:manage` | `workflow:read` | Create, edit, publish workflows |
| | `request_type:read` | | Read request types (triage needs this) |
| | `request_type:manage` | `request_type:read` | Author request types and per-organisation catalogues |
| | `intake:triage` | `request_type:read` | Claim, accept, decline, merge, clarify submissions; manage queues |
| | `approval:request` | `work_item:read` | Request a customer approval |
| | `approval:request_cab` | `approval:request` | Request a CAB approval (staff only) |
| | `approval:decide` | | Decide an approval addressed to you |
| | `approval:decide_cab` | `approval:decide` | Decide a CAB approval — **and** be a member of the CAB team |
| **Time & cost** | `time_entry:create` | | Log own time; start/stop own timer |
| | `time_entry:update_own` | `time_entry:create` | Edit own entries |
| | `time_entry:delete_own` | `time_entry:create` | Delete own entries |
| | `time_entry:read_any` | | See anyone's entries |
| | `time_entry:update_any` | `time_entry:read_any`, `time_entry:update_own` | Edit anyone's entries |
| | `time_entry:delete_any` | `time_entry:update_any`, `time_entry:delete_own` | Delete anyone's entries |
| | `time_entry:log_backdated` | `time_entry:create` | Log beyond the workspace backdating limit |
| | `time_entry:manage_rates` | `time_entry:read_any` | Rates, cost types; see cost data |
| | `budget:read` | | See budgets |
| | `budget:manage` | `budget:read` | Create and edit budgets |
| **Reports** | `report:read` | | Reports for your reach |
| | `report:read_all` | `report:read` | Reports across all projects the person can reach; this capability does not grant project reach |
| | `report:export` | `report:read` | Export a report |
| **Knowledge** | `kb_article:read` | | Read articles |
| | `kb_article:write` | `kb_article:read` | Draft and edit articles |
| | `kb_article:publish` | `kb_article:write` | Publish, archive, manage categories |
| **Service catalogue** | `service:read` | | See services |
| | `service:manage` | `service:read` | Manage services, dependencies and service state |
| | `change:manage` | | Change details, freezes, freeze override (elevated) |
| | `release:manage` | | Releases and checklists |
| **Members** | `member:invite` | | Invite people |
| | `member:remove` | | Remove people |
| **Integrations** | `api_key:manage` | | Workspace service keys |
| | `webhook:manage` | | Webhooks, secret rotation, redelivery |
| **Automations** | `automation:manage` | | Rules at project scope (workspace scope also needs `workspace:manage_settings`) |

An initial priority on work item create needs `work_item:set_priority`, as on edit (#348).

## Built-in roles

| Key | Rank | Intent | Capabilities |
| --- | --- | --- | --- |
| `owner` | 100 | Everything, including deleting the workspace. Not editable | every capability except `instance:*` |
| `admin` | 80 | Everything except deleting the workspace or transferring its ownership | as `owner` minus `workspace:delete` and `workspace:transfer_ownership` |
| `manager` | 60 | Runs delivery: projects, members, policies, workflows | `workspace:read`, `workspace:manage_settings`, `workspace:manage_members`, `project:create`, `project:read`, `project:update`, `project:manage_members`, `project:self_assign_lead`, `project:manage_settings`, `project:archive`, all `work_item:*`, all `comment:*`, all `attachment:*`, `label:manage`, `custom_field:manage`, `saved_view:create`, `saved_view:share`, `sla_policy:manage`, `workflow:manage`, `request_type:manage`, `intake:triage`, `approval:request_cab`, `approval:decide`, all `time_entry:*`, `budget:manage`, `report:read_all`, `report:export`, `kb_article:publish`, `service:manage`, `change:manage`, `release:manage`, `member:invite`, `member:remove`, `organisation:manage`, `webhook:manage`, `automation:manage` |
| `lead` | 50 | Assigns work, triages intake, decides approvals within reach | `workspace:read`, `project:read`, `project:update`, `project:manage_members`, `work_item:create`, `work_item:update`, `work_item:delete`, `work_item:assign`, `work_item:transition`, `work_item:rank`, `work_item:set_priority`, `work_item:export`, `comment:create_internal`, `comment:update_own`, `comment:delete_own`, `attachment:create`, `attachment:delete_own`, `label:manage`, `saved_view:share`, `sla_policy:read`, `workflow:read`, `request_type:read`, `intake:triage`, `approval:request`, `approval:decide`, `time_entry:create`, `time_entry:update_own`, `time_entry:delete_own`, `time_entry:read_any`, `time_entry:log_backdated`, `budget:read`, `report:read`, `report:export`, `kb_article:write`, `service:read`, `member:invite`, `automation:manage` |
| `member` | 40 | Creates and updates work items, comments internally, self-assigns | `workspace:read`, `project:read`, `work_item:create`, `work_item:update`, `work_item:transition`, `work_item:rank`, `work_item:set_priority`, `comment:create_internal`, `comment:update_own`, `comment:delete_own`, `attachment:create`, `attachment:delete_own`, `saved_view:create`, `sla_policy:read`, `workflow:read`, `request_type:read`, `approval:request`, `approval:decide`, `time_entry:create`, `time_entry:update_own`, `time_entry:delete_own`, `budget:read`, `report:read`, `kb_article:write`, `service:read` |
| `viewer` | 20 | Read-only | `workspace:read`, `project:read`, `work_item:read`, `saved_view:read`, `sla_policy:read`, `workflow:read`, `request_type:read`, `report:read`, `kb_article:read`, `service:read` |
| `customer` | 10 | Portal only. Off the ladder — see below | `work_item:read`, `comment:create`, `attachment:create`, `work_item:rank`, `work_item:escalate_priority`, `approval:decide`, `kb_article:read` — and nothing else, ever |

`project-lead` is the project-scope counterpart of `lead` (rank 50); `project-member` (rank 40) and `project-viewer` (rank 20) are the counterparts of `member` and `viewer`, listed first as built-in roles when adding a project member. Project authority overrides workspace authority for that project except for validated system workspace owner, admin and manager roles: their applicable workspace and project grants are unioned (Thomas, 12 Nov 2026). Project roles only add rights for those three roles; all other roles keep override semantics. It does not grant workspace-wide authority. The customer role is outside the staff ladder and stays portal-bound. Self-assignment and customer exceptions require their declared row predicate, not a role-name shortcut.

**Customer project reach (Thomas, 12 November 2026, D-D):** A customer must have an explicit `customer_project_access` row and the project must belong to their organisation. Organisation membership alone does not grant project reach. Revocation removes access to project cases even for a requester or participant; project-free organisation request types remain available.

The agent UI must present a shared no-access page for capability denials and forbidden main reads. It must wait for pending capability checks, keep read-only surfaces available when the read is permitted, and hide actions the caller cannot use. Reports navigation uses the existing catalogue read as the `report:read` check because the capabilities response does not expose that capability; it waits for the read and hides a 403 or 404. Project Budget navigation is available for project `budget:read` or workspace `time_entry:create`; its budget and billable settings sections each require their own read capability. The command palette offers project creation only with workspace `project:create`. Changes replaces the page with the shared no-access state when the active tab main read returns 403. A complete saved-view URL still runs its own definition under the caller's reach when the stored view is unreadable (`SV-19`).

**Creating a workspace** is an instance action, not a workspace role capability (owner decision D-A, 12 November 2026). `POST /api/workspace` requires a current instance administrator, confirmed against the database on each request, through a browser session only; no workspace role, API key, MCP key or impersonation session qualifies. The request names the owner, who must be an existing active, unsuspended staff user and receives the normal owner membership and reach. The creating administrator is not made a member unless they name themselves. Creator and owner are written to the audit log. `DISABLE_WORKSPACE_CREATION` no longer changes this.


Capability names persist in roles and credentials. Rename/removal requires a compatibility migration; adding a capability does not expand existing API-key ceilings. MCP uses ordinary capabilities intersected with the credential ceiling. Never add MCP-only capabilities.

**Remote OAuth MCP session exception (Thomas, 22 December 2026, Option A):** exactly six routes keep `sessionOnly: true` but also declare `allowRemoteMcpOAuth: true`: `GET`/`PATCH /api/workspace/{workspaceId}/project-settings`, `POST /api/workspace/{workspaceId}/members`, `POST /api/workspace/{workspaceId}/invitations`, `POST /api/workspace/{workspaceId}/customer-organisations`, and `PATCH /api/workspace/{workspaceId}/customer-organisations/{id}`. They admit only the in-process Remote OAuth MCP transport principal on a personal, non-service `is_mcp` key outside the customer portal. The two membership routes are request-only for remote OAuth: they return `202` with a pending action, and neither membership nor invitation/email is written before the requester approves in the browser. Only that requester can read or approve the action. Approval rechecks the original OAuth grant and live key scope, plus the requester's current capability and workspace reach, and executes under the requester's current session authority. Browser-session requests keep their immediate behavior. The exception never bypasses capability, reach, role-rank, owner, abuse, quota, concurrency, replay, or route validation checks. Ordinary REST API keys, stdio MCP keys without that transport principal, service keys, impersonation sessions, customer-portal callers, and every adjacent workspace-administration route remain `403 session_required` (or the host guard's agent-route mask before route middleware).

## Policy kinds

| Kind | Required declaration |
| --- | --- |
| Capability | Capability, scope, scope source and required reach; an explicit reason is required when no single resource can be checked. Optional owner/self branches use registered row predicates. |
| Self | Authenticated caller, self binding and explicit person parameter or reason no person parameter exists; declared workspace membership remains mandatory. |
| Customer portal | Customer session and registered portal predicate; agent credentials cannot substitute for the portal identity. |
| Public | Explicit public declaration and reason; session-only/elevated flags cannot imply authentication here. |
| Delegated | Explicit Better Auth, websocket, metrics or SCIM delegation and reason; the delegated handler enforces its own declared boundary. |

An elevated exemption requires both `elevated: false` and its written reason. Elevated actions are session-only and require fresh verification appropriate to the route. PA-15 operations use a one-use, operation-bound proof. Unsupported required authentication fails closed. Missing/unreachable resources share 404; reachable insufficient authority returns 403; valid concurrency conflicts return 409.

## Elevated and audited actions

This is the retained route inventory. Existing routes are compared in both directions with their policy registry by the permissions suite. A listed future route is a requirement, not evidence that it exists. Approval, exact target binding, step-up and recovery rules also apply to deletions.


| Action | Route |
| --- | --- |
| Creating or changing an identity connection (OIDC) or a non-OIDC auth plugin | `POST /api/instance/identity-connections`, `PATCH /api/instance/identity-connections/{id}`; `POST/PATCH /api/instance/plugins/{id}` for `auth.*`; `PUT /api/instance/auth/local-methods` (local sign-in methods per portal; staff password can never be disabled) |
| Retiring an identity connection: exact-name pending action with action-bound step-up; current instance administrator, session only | `DELETE /api/instance/identity-connections/{id}` requests202; `POST /api/me/pending-actions/{id}/approve` executes |
| Creating, rotating or revoking a **SCIM token** | `POST /api/instance/identity-connections/{id}/scim`, `POST /api/instance/identity-connections/{id}/scim/rotate-token`, `POST /api/instance/identity-connections/{id}/scim/revoke-token` |
| OIDC mapping administration — every create, edit, enable and disable is unconditionally elevated, session-only and audited, including customer/display-only changes; forbidden authority remains impossible (identity-provisioning.md `IP-6`, `IP-34`) | `POST /api/instance/identity-connections/{id}/oidc-group-mappings`, `PATCH /api/instance/identity-connections/{id}/oidc-group-mappings/{mappingId}` |
| Every SCIM administration PATCH is route-wide elevated, session-only and audited, with strict DTO, parent-version CAS and dedicated `scim_admin_update` PA-15 proof. An implementation lacking its verifier fails closed. Forbidden authority remains impossible (identity-provisioning.md `IP-6`, `IP-20`–`IP-22`; api-design.md) | `PATCH /api/instance/identity-connections/{id}/scim` |
| Granting `instance:admin` | `POST /api/instance/users/{id}/grant-admin` |
| Approving the canonical `delete` pending action for a `user`, with exact current account email and action-bound step-up | `POST /api/me/pending-actions/{id}/approve` |
| Resetting another person's second factor | `POST /api/instance/users/{id}/reset-mfa` — requires a mandatory verification note and fresh step-up proof; unavailable when the target has no enabled local second factor |
| Enrolling an authenticator — local-password users verify their password; passwordless users need eligible Entra or verified-email OTP proof; refused if neither is available; first-administrator bootstrap retains its existing enrollment exception | `POST /api/auth/two-factor/enable` |
| Setting an initial local password — only when no local credential exists, with a fresh session and one-use operation-bound proof | `POST /api/me/security/password` |
| Creating a workspace **service** API key | `POST /api/workspaces/{id}/api-keys` — bounded by the creator's authority |
| Re-attesting transferred workspace service-key accountability — current `api_key:manage`, version CAS and one-use operation-bound step-up; credential and stored subset remain unchanged | `POST /api/workspaces/{id}/api-keys/{keyId}/re-attest` |
| Granting `sees_all` on a membership | `PATCH /api/workspaces/{id}/members/{personId}` with `sees_all: true` — never self-grantable; audited as a reach change |
| Marking a provider "MFA satisfied upstream", or a JIT rule that provisions `side = staff` or a role above `member` | `PATCH /api/instance/identity-connections/{id}` |
| Deleting a workspace, organisation, project, API key, webhook or identity connection — **typed exact name/key + step-up**, through a pending action | `DELETE /api/workspaces/{id}`, `DELETE /api/instance/organisations/{id}`, `DELETE /api/projects/{projectId}`, `DELETE /api/me/api-keys/{id}`, `DELETE /api/workspaces/{id}/api-keys/{keyId}`, `DELETE /api/webhooks/{id}`, `DELETE /api/instance/identity-connections/{id}`, `DELETE /api/instance/plugins/{id}` for `auth.*` (pending-actions.md) |
| Restoring an organisation within its retention window — one-use step-up bound to organisation, deletion operation and generation | `POST /api/instance/organisations/{id}/restore` |
| Incident rotation of every webhook signing secret — instance administrator, exact current versioned set and one-use digest-bound step-up; replacements are write-only | `POST /api/instance/webhooks/rotate-secrets` |
| Hard purge | `POST /api/instance/purge` (`PA-13`) |
| Starting an impersonation session | `POST /api/instance/users/{id}/impersonate` |
| Rotating the encryption key — the key itself is operator-staged via environment variables; this is the re-encryption step | `POST /api/instance/plugins/rotate-secrets` (starts `secrets-rekey` — see runbook) |
| Exporting instance data — audit CSV, configuration export, full export | `POST /api/instance/audit/export`, `GET /api/instance/config-export`, `POST /api/instance/export` |
| Rotating a webhook secret | `POST /api/webhooks/{id}/rotate-secret` |
| Creating a webhook, or changing an existing webhook's `url` — a standing outbound data channel carrying every event in the owner's reach to an arbitrary endpoint, indefinitely | `POST /api/webhooks`, and `PATCH /api/webhooks/{id}` when the body changes `url` (webhooks-and-api-keys.md `WH-14`) |
| Requesting deletion of a webhook (typed name + step-up pending action; registered target `webhook`) | `DELETE /api/webhooks/{id}` |
| Overriding a change freeze | `POST /api/work-items/{key}/change/override-freeze` |
| Creating, editing or deleting a workspace role — a role editor can mint authority up to their own rank | `POST /api/workspace/{workspaceId}/roles`, `PATCH /api/workspace/{workspaceId}/roles/{roleId}`, `DELETE /api/workspace/{workspaceId}/roles/{roleId}` |
| Transferring workspace ownership — owner-only, bound to the new owner (retained-constraints.md) | `POST /api/workspace/{workspaceId}/transfer-ownership` |

| Rotating the instance metrics bearer with an operation-bound proof | `POST /api/instance/observability/metrics-token/rotate` |
| Saving or testing inactive S3 configuration; separate one-use proofs bound to settings, version and credential intent (approved 5 Nov) | `PUT /api/instance/storage/s3-draft`, `POST /api/instance/storage/s3-draft/test` |
| Saving the email provider settings (custom SMTP or Amazon SES): password-reset and invitation mail is sent from them, so the proof binds the settings, the enabled flag, the version and the password intent (12 Nov 2026, Thomas, C-1). The test send is not elevated: it cannot change settings, may record a test status, and is rate limited and audited | `PATCH /api/instance/notification-providers/email` |
| Approving a remote MCP connection that asks for write access — fresh step-up bound to the client and the exact capability set; only capabilities the person holds at that moment | `POST /api/oauth/consent/{id}` when the approved set contains a write capability |
| Confirming an Entra account link — forced one-use proof bound to the link intent, using an existing method regardless of `feature.security_confirmation` (Thomas, 25 Dec 2026) | `POST /api/me/identity-links/intents/{intentId}/confirm` |

PA-15 operation keys for the elevated actions above that are not pending actions: `impersonation_start` (`POST /api/instance/users/{id}/impersonate`), `secrets_rotate` (`POST /api/instance/plugins/rotate-secrets`), `webhook_create` (`POST /api/webhooks`), `webhook_update_url` (`PATCH /api/webhooks/{id}` when `url` changes), `webhook_rotate_secret` (`POST /api/webhooks/{id}/rotate-secret`), `workspace_role_create` (`POST /api/workspace/{workspaceId}/roles`), `workspace_role_update` (`PATCH /api/workspace/{workspaceId}/roles/{roleId}`; also covers a project-scope role, name and description only),  `service_key_create` (`POST /api/workspaces/{id}/api-keys`) `workspace_ownership_transfer` (`POST /api/workspace/{workspaceId}/transfer-ownership`) `change_freeze_override` (`POST /api/work-items/{key}/change/override-freeze`) `audit_export` (`POST /api/instance/audit/export`, bound to the export's format, filters and row cap) and `auth_local_methods_update` (`PUT /api/instance/auth/local-methods`, bound to all six staff and customer method flags, the staff self-registration flag and the revision they were read at). `authenticator_enrollment` (`POST /api/auth/two-factor/enable`, for passwordless accounts), `initial_password_set` (`POST /api/me/security/password`) and `identity_link_confirm` (`POST /api/me/identity-links/intents/{intentId}/confirm`, forced regardless of `feature.security_confirmation`) bind their respective operations. `notification_provider_save` (`PATCH /api/instance/notification-providers/email`, nested under `request` on the challenge and proof payloads so `request.password` never collides with the administrator's `password` factor) binds the whole write: settings with defaults filled in, the enabled flag, the version and the SMTP password as keep, clear or a keyed digest of the replacement. `storage_config_save` and `storage_config_test` bind the exact inactive S3 candidate and draft version; supplied credentials use server-derived keyed digests, while preserved credentials are protected by the locked draft version. Testing commits the proof and attempt audit before outbound I/O. `mcp_oauth_write_consent` (`POST /api/oauth/consent/{id}`, only when the approved set contains a write capability) binds the consenting client and the exact sorted capability set; any active staff member may prove it, but only for capabilities they hold at that moment. Role deletion, workspace or project scope, is the exception on the list: it is a click-level pending action (`RL-8`), not a step-up operation. PA-15 proofs are consumed in their write transactions. The Better Auth authenticator-enrollment hook consumes its passwordless user's proof in a transaction immediately before Better Auth handles the enable request (Thomas accepted this pre-spend trade-off on 25 Dec 2026: a transient write failure only requires requesting a fresh proof and never bypasses authentication). The closed classification of each `elevated: true` route lives in `apps/api/src/auth/elevated-enforcement.ts` and is checked by `pnpm test:permissions`. An impersonation session is refused every elevated, session-only, deletion, approval-decision, export and authority-minting route with a `403` naming `impersonation` (`GM-9`), enforced once in the app-wide auth guard; the impersonation exit control (`GM-11`) is always allowed.

## Reach

Reach is evaluated for the loaded resource from current persisted memberships and explicit grants. Workspace owner, admin and manager roles also reach every project in their workspace (Thomas, D-E, 12 November 2026), without changing their capabilities. Lead, member and viewer reach projects through project or ancestor membership, an owning team, or a retained explicit reach grant. Project roster/roles and project parent/owner-team fields are reach-affecting changes, distinct from ordinary project edits.

Self-join exists as `POST /api/projects/{projectId}/join` (project-member role only). Project roster writes refuse general self-grants (`cannot_grant_to_self`), with one narrow exception: in a non-impersonated staff browser session, an active workspace member holding an effective validated workspace `owner`, `admin`, or `manager` grant may add themselves as `project-lead`, switch their direct `project-member` row to `project-lead`, or retry a matching `project-lead` write when their eligible workspace grant holds `project:manage_members`, `project:self_assign_lead`, and every rank and expanded capability of the workspace's current `project-lead` role row; and may step down from a direct non-external `project-lead` row to `project-member`, or retry a matching `project-member` write, when their eligible workspace grant holds `project:manage_members` and every rank and expanded capability of `project-member` (even if `project:self_assign_lead` was later disabled). Inherited rows, externally managed rows, `project-viewer`, custom project roles, non-eligible workspace roles, and `instance:admin` bypasses are refused, self-writes re-resolve locked workspace, hierarchy, and roster state inside the transaction, ordinary admin role edits on `direct_origin = admin` rows update `granted_by_person_id` to the editing admin, and a departing user's self-issued direct project grants in that workspace (`person_id = departingPerson.id AND granted_by_person_id = departingPerson.id`) are revoked when their workspace membership ends (ending access obtained through those revoked grants).

## Safety invariants

Tenant reach, API-key ceilings, self/owner predicates, agent/customer separation, audit records and concurrency checks remain mandatory. Instance actions and authority-minting routes need elevation or a registered exemption. User deletion is a durable pending action. Impersonation cannot satisfy an elevated/session-only action.

Staff invitation role options require `member:invite` and return only assignable role keys, labels and ranks; they do not expose capabilities or holders. Role assignment and resend recheck the current inviter’s rank and capabilities, and never assign owner.

The session-only instance-admin `PUT /api/instance/auth/local-methods` uses the `auth_local_methods_update` step-up proof for changes to staff self-registration and records its old and new values in the audit log.

D-B (Thomas, 12 Nov 2026): changing staff self-registration requires an enrolled local second factor and a fresh TOTP or backup-code proof at issuance and consumption. Other changes to sign-in methods retain their existing PA-15 proof rules.

**Customer organisation management (29 November 2026):** Creating a customer organisation, editing its `name`, `key` and `default_customer_visibility`, and suspending or unsuspending it is the workspace capability `organisation:manage`, held by `manager` (and by owner and admin) and grantable to a custom role. It acts only on organisations the workspace created (`organisation.created_by_workspace_id`) and no other workspace serves: another workspace serves one by a live project, a project inside its recovery window or a published customer-visible catalogue assignment, and once shared only an instance admin edits or suspends it. The check runs inside the write transaction under the organisation row lock. Delete, restore, purge, email domains, `portal_access`, quota, catalogue, project defaults, identity and linking an existing organisation to another workspace stay instance. The capability grants access to no person: customer reach still needs `project:manage_members`, and invitations still need `member:invite`. It is not authority-granting, it implies no `instance:*` capability, and apart from the exactly scoped Remote OAuth MCP exception above the routes accept a browser session only. An identity provider can only assign a role, so a mapping to `manager`, or to a custom role that holds the capability, carries it; no mapped person gains `instance:admin`. Creation is off until an instance admin turns on "workspace managers may create customer organisations", is capped per workspace (default 25), is rate limited, and starts the organisation with portal access off and no catalogue: an admin enables the portal and assigns a catalogue type before customers can sign in. The Customer organisations settings page (`/dashboard/settings/workspace/customer-organisations`) shows for `manageOrganisations` in `GET /api/capabilities` (strict `organisation:manage`), reads `GET .../customer-organisations/manage`, which also reports `createEnabled` (the instance switch) so Create is offered only while the server would accept it, and offers no Delete. The reduced editor sends only `name`, `key` and `defaultCustomerVisibility`.

**Customer organisation reach (12 November 2026):** Creating a project that first links a workspace to a customer organisation requires a current instance admin using a non-impersonated browser session, unless the workspace created the organisation (29 November 2026, above), in which case the creator workspace may link its own organisation's first project. An organisation remains served while a workspace project is live or soft-deleted within its recovery window; after permanent deletion or expiry of that window it is no longer served unless another qualifying project exists. Other project creators may use only served organisations, and the selector follows the same scope. First links are audited; unserved IDs receive the same 403 regardless of validity.

Workspace owner/admin/manager may join a project through `POST /api/projects/{projectId}/join` in a non-impersonated browser session. It uses the existing default `project-member` roster role, is idempotent, and audits only insertion as `membership.changed`. Keys, customers and other workspace roles cannot join. Team self-enrolment remains forbidden.
