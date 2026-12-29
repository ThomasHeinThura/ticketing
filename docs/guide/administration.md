---
title: Administration
---

# Administration

Two levels of administration exist. Instance administrators use God Mode at `/god-mode` on the agent host. Workspace owners and admins use Settings inside the agent app. Bootstrap values live in `.env` (see [Install and deploy](install-and-deploy.md)). Everything below is stored in the database.

## First owner

On an empty database the application serves a sign-up page that only works with a one-time setup token. The token appears in the container log as a setup URL, lasts one hour or one use, and a restart issues a new one:

```sh
docker compose logs taskdesk | grep -i setup
```

Open the URL and create the account. That account becomes the instance administrator. Headless installs can set `TASKDESK_BOOTSTRAP_ADMIN_EMAIL` and sign up with exactly that address instead.

After the first sign-in, onboarding asks for a workspace name and an owner for it. Creating a workspace is an instance-administrator action, done in a browser session, and the owner must be an existing active staff user. Workspace creators are not added as members unless they name themselves.

## Open God Mode

Only instance administrators can open God Mode. They see a "God Mode" item in the workspace switcher menu at the top of the sidebar. Everyone else does not see it, and a non-admin who types the URL is denied. You can also go straight to `/god-mode` on the agent host. If you are not signed in, it shows its own sign-in page, which takes a password and a TOTP code if you enrolled one. It uses the same session as normal sign-in.

Opening God Mode needs no extra verification. Sensitive actions inside it, such as saving sign-in settings, approving a user deactivation or running an import above 50 records, ask for fresh verification first. The `feature.security_confirmation` switch controls this. It is on and locked by default, a workspace can only make it stricter, and turning it off asks for verification too. Before upgrading, ensure at least one administrator can both sign in and complete confirmation while mail is down, for example using a password or Microsoft Entra ID. The [administrator recovery command](#open-god-mode) only grants the role; it does not restore sign-in or confirmation methods.

Owning a workspace does not make you an instance administrator. An existing instance administrator grants it under God Mode, Users. If no administrator can sign in, run this on the server, which needs access to the container. It is audited and takes no session:

```sh
docker compose exec taskdesk node /app/apps/api/dist/cli.js grant-instance-admin <email>
```

### Become or grant an Instance Administrator

1. **First administrator (empty database):** Use the one-time setup link printed in the container logs (or `TASKDESK_BOOTSTRAP_ADMIN_EMAIL`) during initial setup.
2. **Promote an existing staff user:** Sign in as a current Instance Administrator, open **God Mode → Instance users**, select the user, and choose **Grant administrator**. Complete fresh verification (Microsoft Entra ID re-sign-in or your Authenticator app code; no local password is required).
3. **Revoke administrator access:** Open the same user in **God Mode → Instance users** to remove administrator access. TaskDesk blocks self-demotion, self-suspension, and removing the last active Instance Administrator.
4. **Passwordless verification & MFA recovery:** Staff with an eligible Entra sign-in can confirm authenticator enrollment through Entra, even after signing in with an email code. A passwordless user without that option needs a verified email address and configured email delivery to receive an email code. TaskDesk refuses enrollment if neither method is available. A user with a local password confirms with it. Another Instance Administrator can reset MFA under **God Mode → Instance users** if an administrator loses their authenticator.

## Instance settings

God Mode has one page for each area:

![God Mode General settings](<../assets/guide/admin-god-mode-overview.png>)

_Figure 1: God Mode — (1) God Mode navigation sidebar, (2) active instance settings section._

| Page | What it controls |
| --- | --- |
| General | Time zone, notification retention, anonymous rate limits, approval expiry, clarification and reopen windows, attachment limits, invitation lifetime, MCP write limits, content security policy mode (report only or enforce) |
| Features | Instance defaults for feature flags |
| Authentication | Sign-in methods, Microsoft Entra connections, SCIM |
| Organisations | Customer organisations, their request catalogue and identity connection |
| Users | Suspend, unsuspend, sign out and deactivate accounts |
| Notifications | Email provider |
| Storage | Storage usage and the S3 draft configuration |
| Plugins, Jobs | Plugin configuration and scheduled job cadence |
| Webhooks, Deliveries | Webhook secrets and delivery history |
| API keys, MCP | Keys across the instance and MCP usage |
| Audit | Audit log with export |
| Imports | Import runs |
| Observability | Health and the local factor policy |

Destructive actions, such as deleting a project or deactivating a user, open a pending action. The requester approves it in a browser session under Account, Pending actions. Nothing is removed before that approval.

### Webhook payload context

When TaskDesk builds a new envelope for an applicable event, outbound webhook and automation `call_webhook` payloads can carry display context for integrations: `data.workItem` can include `priority`, `stateName` and `assigneeName`, and transitions can add `fromStateName` and `toStateName` in `data.details`. Names are resolved only inside tenant scope, and email-shaped actor or assignee names are withheld in that new projection. Retries and manual redelivery do not rewrite a stored delivery body; they send the stored payload.

Internal comments stay inside the instance. Stored `work_item.commented` bodies are delivered or redelivered only when `data.details.visibility` is exactly `public`.

### Custom instance logo

Under **God Mode → General**, Instance Administrators can upload a custom logo (`PNG`, `JPEG`, or `WebP`, up to 512 KB) to replace the default `TaskDesk` mark across sign-in pages (both agent and customer portal), onboarding, and shell headers. Click **Reset to default** at any time to restore the built-in logo.

### Feature flags

Most features are off by default: cycles, modules, estimates, intake, SLA, approvals, time tracking, cost tracking, knowledge base, service catalogue, customer portal, reports, automations, timeline, calendar, pages, MCP, public boards and development links. SCIM and import are on by default. Turn features on under God Mode, Features. Workspace and project settings can override flags below the instance, except SCIM and MCP, which only exist at instance level.

## Workspaces and roles

Workspace settings sit under Settings, Workspace: general, members, teams, roles, states, labels, custom fields, workflows, SLA policies, calendars, request types, rates, time activities, webhooks, automations, canned responses, work item templates, customer invitations and a danger zone.

Built-in roles, from most to least authority:

| Role | Intent |
| --- | --- |
| `owner` | Everything, including deleting the workspace and transferring ownership. Cannot be edited. |
| `admin` | Everything except deleting the workspace or transferring ownership. |
| `manager` | Runs delivery: projects, members, policies, workflows, reports. |
| `lead` | Assigns work, triages intake and decides approvals within reach. |
| `member` | Creates and updates work, comments internally, logs time. |
| `viewer` | Read-only. |
| `customer` | Portal only, with a short fixed capability set. |

Projects have three built-in roles: `project-lead`, `project-member` and `project-viewer`. Owners, admins and managers reach every project in the workspace on top of any direct project grant, and they can assign themselves as Project Lead from Project Settings, Members when they hold `project:self_assign_lead` (which requires Manage project members and the full Project Lead capability set). Other staff reach the projects they belong to, directly or through a team that owns the project. You can create custom roles in Settings, Roles. You cannot create or edit a role that ranks at or above your own highest rank.

Invite staff from Settings, Members. Invitations expire after the lifetime set in God Mode, General.

![Workspace Settings — Members](<../assets/guide/entra-workspace-invite.png>)

_Figure 2: Workspace Settings → Members — (1) Invite staff member, (2) workspace members and roles._

## Customer portal

1. Turn on `feature.customer_portal`.
2. Set `TASKDESK_PORTAL_URL` to the portal origin. The portal is recognised by its exact host and port.
3. Create a customer organisation in God Mode, Organisations, and choose which request types its customers can see.
4. Define request types and their forms in Settings, Request types.
5. Give customers access to specific projects if they should see project pages. Organisation membership alone does not grant project access.
6. Invite customers from Settings, Customer invitations, or connect an organisation-bound Entra connection.

Before opening the portal to external customers:

- Complete an external penetration test.
- Review allowed attachment extensions and size caps. TaskDesk has no built-in attachment malware scanning.

See the [Portal guide](portal-guide.md) for what customers see.

## Sign-in

God Mode, Authentication holds a table of sign-in methods for staff and for customers: password, magic link and email one-time code. Staff password sign-in cannot be turned off, because it is the recovery path. A separate switch controls staff self-registration without an invitation. Saving needs fresh verification and applies to both portals at once.

### Microsoft Entra SSO

Add an Entra connection in God Mode, Authentication. You enter the tenant ID, application (client) ID and client secret, the OIDC scopes, and the email domains. Choose the staff portal, or the customer portal for one organisation. The connection is created disabled. The editor shows the issuer and the redirect URI to register in Entra. Enable it when the configuration is healthy.

Just-in-time access creates accounts at first sign-in with a default role and an optional required Entra app role. Group mappings turn Entra group claims into roles. Email domains are stored for discovery and collision checks, and the customer portal routes sign-in by typed email domain.

### SCIM

Each connection has SCIM settings. The base URL is the agent origin plus `/scim/v2`. TaskDesk returns the bearer token once, and you can rotate or revoke it. SCIM provisions users and groups and maps groups to roles. Deactivation removes memberships and revokes sessions and personal API keys. Feature flag `feature.scim` is on by default.

### Two-factor authentication

Users enrol a TOTP app and receive backup codes under Account, Security. Administrators set the requirement under God Mode, Observability, Local factor policy: off, optional, required for staff, required for one role, or required for everyone. Upstream MFA claimed by an identity provider is not accepted as proof for this policy.

### Session lifetime and sign-in throttling

The same Local factor policy card sets the staff session maximum lifetime, 1 to 90 days (default 30). A staff session older than that is signed out even if it is still in use. Customer portal sessions are not affected.

Sign-in attempts are also limited per account, on top of the per-address limit: 10 attempts in 15 minutes for one email (or, for TOTP and backup codes, one account) from one address, and 100 in 15 minutes from all addresses together. Once a limit is reached, further attempts get HTTP 429 until the window passes. The limits hold across replicas. Password hashes use argon2id. Older bcrypt hashes still sign in and are upgraded at the next successful sign-in.

## Deleted comments

Deleting a comment removes its text from the comment history and from the work item's audit entries. When a legal hold applies, the text is kept until the hold is released. Audit rows written before this change keep their text.

## Email

God Mode, Notifications sets the email provider: SMTP, or Amazon SES through its SMTP interface on port 587 with STARTTLS. The editor has a test action. Users also get an in-app inbox. They set their own preferences and quiet hours under Account, Notifications.

## Storage

Attachments use the filesystem volume by default. God Mode, Storage shows usage and lets you prepare and test an S3-compatible configuration, either external S3 or the bundled SeaweedFS from the Compose `s3` profile. Saving or testing that draft does not switch the active backend or move existing files. Set the maximum file size, files per work item and allowed extensions in God Mode, General.

## Import from Plane

Only instance administrators can import. Open God Mode, Imports, create a Plane source and start a run. Turn `feature.import` off to disable imports (it is on by default).

What comes in: projects (all, or one you name), work items with state, priority, labels, type, estimate and parent, cycle and module membership, relations, comments and attachments. Comments are imported as internal.

What does not come in: members and project roles. Assignees and authors are matched to existing TaskDesk users by email, and unmatched ones become placeholders. Invite staff and add project members yourself.

1. Create an API key in Plane and enter it with the workspace slug. The key is never shown again.
2. The importer reads Plane over its REST API. The Plane API address must be a public `https` URL. Plain `http` and private or internal addresses are refused. If yours is private, export from Plane and use the CSV import instead.
3. Discover, review the mapping, then run the dry run. Fix what it reports.
4. Apply. A run that writes more than 50 records needs an approval with fresh verification in the browser, bound to the dry run you reviewed.

The [technical contract](https://github.com/ThomasHeinThura/ticketing/blob/main/docs/technical/import-and-cutover.md#plane) has the full field mapping and edge cases.
