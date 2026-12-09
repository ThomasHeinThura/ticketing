---
title: Microsoft Entra single sign-on and SCIM
nav_order: 7
---

# Microsoft Entra single sign-on and SCIM

This guide connects TaskDesk to Microsoft Entra ID. It covers three things:

- Single sign-on for staff, on the agent host.
- Single sign-on for the customers of one organisation, on the portal host.
- SCIM provisioning, so Entra creates, updates and deactivates people in TaskDesk.

Only instance administrators can do this. Everything is set in God Mode, under Authentication providers. Nothing here needs a code change or a restart.

Entra is the only identity provider TaskDesk supports for this. Each connection is for the staff portal or for one customer organisation, never both.

This guide covers the Entra connections in God Mode. It does not cover the older `CUSTOM_OAUTH_*` environment variables, which drive a separate generic "Continue with OIDC" button.

Entra-side screens and error codes (AADSTS...) in this guide come from Microsoft behaviour, not from this repository. Microsoft renames portal screens from time to time. Check them against the current Microsoft Learn pages if a label differs.

## What is built and what is not

Read this first. It saves a wasted afternoon.

| Item | State |
| --- | --- |
| Staff sign-in button for an Entra connection on the agent sign-in page | Built. Enabled staff connections appear as `Sign in with <name>` buttons on `/auth/sign-in`; the direct start link also works |
| Customer sign-in through Entra | Built. The portal sign-in page asks for an email address and routes by its domain |
| "Test connection" and "Test SCIM" buttons | Not built. Use the checks in [Check it works](#check-it-works) |
| SCIM last-sync time on the SCIM tab | Not shown. The tab shows only "A bearer token is issued." or "No bearer token is issued." |
| Client certificate as the Entra credential | Not supported. TaskDesk uses a client secret only |
| Looking up groups through Microsoft Graph | Not supported. If Entra sends too many groups, TaskDesk grants no group roles for that sign-in |
| SCIM `/Bulk` | Not implemented |
| Customers setting up their own identity provider | Not built. An instance administrator does it |
| SAML, Okta, Google Workspace | Not built |
| Upstream MFA mode on a connection | Shown read-only. It is not enforced |
| God Mode sign-in with SSO | Not offered. `/god-mode/sign-in` takes a password and a TOTP code only |

Two on-screen texts are out of date. Ignore them:

- On the SCIM provisioning tab, a grey note says token presence and last synchronisation are not reported. The token line above it is accurate. Only the last-sync time is missing.
- Under Email domains, the help text says "Typed-domain sign-in routing is not active". It is active for customer connections. The portal sign-in page routes by the typed email domain. The same sentence in the [Administration](administration.md) guide is also stale.

## Rules that never change

- An identity provider can never make someone an instance administrator. No claim, group, app role or SCIM attribute can do it, and the mapping forms do not offer it.
- No identity provider can grant full visibility ("sees all"). Group mappings cannot either.
- Entra decides who may sign in. TaskDesk decides what they may do. The app role you require at sign-in only admits a person. It never gives them a TaskDesk role.
- Email never links accounts. A person is identified by the Entra object ID (`oid`) plus the tenant ID (`tid`). A second connection with the same email does not merge with the first.
- Scope comes from the connection, never from the request. A sign-in or SCIM payload that tries to name an organisation, workspace, role or portal is refused.
- A staff connection can only grant staff roles up to its "Maximum role rank". A customer connection can only grant the Customer role in its own organisation.

## Before you start

You need:

- A working install on HTTPS, with `TASKDESK_AGENT_URL` and `TASKDESK_PORTAL_URL` set to the real public addresses (see [Install and deploy](install-and-deploy.md)). TaskDesk builds each redirect URI from these values when you create a connection. Check them first.
- Instance administrator access, and a way to pass fresh verification. Every protected change asks for your password, an authenticator code or a backup code. If you signed in through Entra, it asks you to confirm through your organisation's sign-in instead.
- `TASKDESK_ENCRYPTION_KEY` set and backed up. TaskDesk uses it to encrypt the client secret. If you lose it, the stored secret cannot be read. For planned key rotation, see `TASKDESK_ENCRYPTION_KEY_PREVIOUS` in the install guide. The re-encryption job also covers connection client secrets.
- An Entra tenant where you can register applications and assign users. You need Application Administrator or equivalent.
- The Entra tenant ID (a UUID). Domain names such as `contoso.onmicrosoft.com` are refused, and so are the `common` and `organizations` authorities. A connection is bound to one specific tenant.
- Outbound HTTPS from the TaskDesk server to `login.microsoftonline.com`. TaskDesk reads the tenant's discovery document there, and refuses any endpoint outside Microsoft's login domain.
- For SCIM: the agent host must be reachable from the internet by Entra's provisioning service, over HTTPS.
- Some test people: one who should be allowed in, one who should not, and ideally one guest account.

Placeholders in this guide:

| Placeholder | Meaning |
| --- | --- |
| `agent.example.com` | Your staff host |
| `portal.example.com` | Your customer host |
| `<your-tenant-id>` | The Entra directory (tenant) ID |
| `<client-id>` | The Entra application (client) ID |
| `<connection-id>` | The ID TaskDesk gives the connection. It is in the redirect URI and in the page address |

## How the setup fits together

The redirect URI contains the connection ID, and TaskDesk only knows that ID after you save the connection. So the order is:

1. Register the application in Entra and create a client secret. Leave the redirect URI empty for now.
2. Create the connection in TaskDesk. It starts disabled.
3. Copy the Redirect URI that TaskDesk shows, and add it to the Entra application.
4. Enable the connection and test.

The redirect URI cannot be changed after creation. If you change `TASKDESK_AGENT_URL` or `TASKDESK_PORTAL_URL` later, the stored URI no longer matches and sign-in fails closed. You then have to replace the connection. See [Replacing a connection](#replacing-a-connection) first, because it has side effects.

## Part 1. Register the application in Entra

Do this once per connection. Use a separate registration for staff and for each customer organisation.

1. In the Entra admin centre, open App registrations and choose New registration.
2. Name it, for example `TaskDesk staff`.
3. Under Supported account types, choose "Accounts in this organizational directory only". TaskDesk checks that every ID token comes from the tenant you enter, so a multitenant app adds nothing.
4. Leave the redirect URI blank for now and register.
5. On the Overview page, copy the Application (client) ID and the Directory (tenant) ID.
6. Open Certificates and secrets, choose New client secret, and copy the secret Value straight away. Do not copy the Secret ID. Entra shows the Value once.

Put a reminder in your calendar for the secret's expiry date. TaskDesk does not warn you. When the secret expires, sign-in fails at the token step.

### Define the app role that admits people (optional when JIT is off)

When **Enable just-in-time provisioning** is **on**, TaskDesk requires every sign-in (including repeat sign-ins) to carry one exact Entra app role so arbitrary tenant users cannot auto-create accounts. When **Enable just-in-time provisioning** is **off** (login-only / invitation-only / SCIM), **Required Entra app role** is optional — leave it blank if your Entra app has no App Roles, or set a role value if you still want Entra-side app-role gating.

1. In the app registration, open App roles and choose Create app role.
2. Display name: `TaskDesk user`. Allowed member types: Users/Groups. Value: a fixed string such as `taskdesk.user`. Enable it.
3. Keep the value exactly as typed. TaskDesk compares it byte for byte, so case matters.
4. Open Enterprise applications, find the same application, then Users and groups. Assign each person or group who may sign in to this role.
5. Under Properties, set "Assignment required?" to Yes. Then people without the role cannot reach the app at all.

### Add the claims TaskDesk reads

Open Token configuration.

1. Choose Add optional claim, token type ID, and add these:
   - `acct` (account type). This is required. TaskDesk admits only `acct` equal to `0`, a member of your tenant. A missing `acct`, or `1` (guest), is refused.
   - `email`, and `upn` if you have it. TaskDesk uses the first usable value of `email`, then `preferred_username`, then `upn` as the contact address.
2. If Entra offers to add the Microsoft Graph `email` permission, accept it.
3. If you want group mappings, choose Add groups claim. Pick "Groups assigned to the application", and set the ID token format to Group ID (the object ID). Never choose display names, because TaskDesk matches object IDs only.

Notes on claims:

- `roles` arrives on its own once the app role exists and is assigned.
- At least one of `email`, `preferred_username` or `upn` must hold a usable address. If none does, or the value is malformed, sign-in is refused. Add the `email` claim to avoid this.
- `name` fills the display name if present. It is optional.
- If `email_verified` is present and is not `true`, TaskDesk refuses the sign-in.
- Entra caps the groups claim. When a user is in too many groups, Entra sends an overage marker instead of the list. TaskDesk then grants no group roles for that sign-in and retires that person's earlier group roles from this source. Use "Groups assigned to the application" to stay under the cap.

### API permissions

You do not need to add any. The default delegated `User.Read` permission is harmless. TaskDesk asks for the scopes `openid profile email` on every sign-in and reads only the ID token. It never calls Microsoft Graph, so no admin consent is needed.

## Part 2. Staff single sign-on

### Create the connection

1. Sign in to TaskDesk as an instance administrator and open God Mode from the workspace switcher.
2. Open Authentication providers.
3. Choose Add Entra connection.

![God Mode Authentication providers](<../assets/guide/entra-god-mode-auth.png>)

_Figure 1: God Mode → Authentication providers — (1) Add Entra connection, (2) local sign-in methods._

4. Fill in the form:

![Create Microsoft Entra connection](<../assets/guide/entra-god-mode-new.png>)

_Figure 2: New Entra connection form — (1) connection details, (2) optional Required Entra app role._

| Field | Enter |
| --- | --- |
| Connection name | A label for administrators, for example `Contoso staff` |
| Entra tenant ID | `<your-tenant-id>`. It cannot be changed later |
| Application (client) ID | `<client-id>` |
| Client secret | The secret Value from Entra. It is stored encrypted and never shown again |
| Requested OIDC scopes | Leave empty. `openid`, `profile` and `email` are always requested |
| Email domains (one per line) | Optional for staff. A domain can belong to one connection only. See the warning below |
| Enable just-in-time provisioning | Off to start with. See [Just-in-time access](#just-in-time-access) |
| Required Entra app role | Optional when JIT is off (leave blank for login-only / invitation-only). Required when JIT is on, matching the exact value from Entra (for example `taskdesk.user`) |
| Default workspace ID | Required when just-in-time is on. An internal workspace |
| Default role ID | Required when just-in-time is on. A role in that workspace |
| Maximum role rank | A whole number from 0 to 10000. The highest rank this connection may ever grant |

5. Choose Create disabled connection and pass the fresh verification step.

Email domains also block sign-in. If a person's address domain is bound to a different connection, for example a customer connection, their staff sign-in is refused. If two connections match one domain, sign-in is refused as ambiguous. Keep each domain on one connection.

With just-in-time on, the form will not save without a Default workspace ID and a Default role ID.

If TaskDesk answers that the change was rejected, the likely causes are a tenant ID that Microsoft does not recognise, a server that cannot reach `login.microsoftonline.com`, an email domain already used by another connection, or an ID that does not exist.

The workspace and role fields take raw IDs. The roles of a workspace are listed by `GET /api/workspace/{workspaceId}/roles` (see [API and MCP](api-and-mcp.md)). The mapping forms below show roles by name and rank, so use those if you want to avoid IDs.

The page now shows facts you need:

- Issuer. It should read `https://login.microsoftonline.com/<your-tenant-id>/v2.0`.
- Redirect URI. For staff it has this shape:

```
https://agent.example.com/api/auth/identity/<connection-id>/callback
```

- Health, Configuration version, and Client secret (Configured, hidden).

### Add the redirect URI to Entra

1. Copy the Redirect URI exactly.
2. In the Entra app registration, open Authentication, choose Add a platform, then Web.
3. Paste the URI and save. Do not add a trailing slash, and do not change the case.
4. Leave implicit grant and hybrid flow boxes unticked. TaskDesk uses the authorization code flow with PKCE.

### Enable the connection

1. Back in TaskDesk, on the connection's Connection tab, turn on "Connection enabled".
2. Choose Save changes and pass fresh verification.
3. Health should change to Healthy within about ten minutes. A background job checks each enabled connection's discovery document and reports problems there and on God Mode, Health.

Saving sends only the fields you changed. If someone else saved first, TaskDesk keeps your edits on screen and asks you to reload the latest settings.

### Staff sign-in link

Enabled staff connections appear as a `Sign in with <name>` button on `/auth/sign-in`. Staff can also start sign-in from this direct link on the agent host:

![Agent sign-in page](<../assets/guide/entra-sign-in-page.png>)

_Figure 3: Agent sign-in page (`/auth/sign-in`) — (1) email, (2) password, (3) Sign In (enabled Entra connections appear as `Sign in with <name>` above)._

```
https://agent.example.com/api/auth/identity/<connection-id>/start
```

Take `<connection-id>` from the Redirect URI. It is the segment between `identity/` and `/callback`. Give staff the link as a bookmark or a link on your intranet. After a good sign-in they land on `/agent`.

The start link also accepts optional `returnTo` and `invitationId` query parameters.

The sign-in is rejected on the portal host. Staff connections work on the agent host only.

### Entra for login only (roles from TaskDesk invitations)

If you want Entra solely for authentication while keeping all workspace roles managed by TaskDesk invitations (no Entra groups, no group mappings, and no default JIT role):

- **Entra side:** Use a single-tenant app registration with the Web redirect URI (`https://agent.example.com/api/auth/identity/<connection-id>/callback`), a client secret Value, and optional ID token claims `acct` (required, `acct=0`) and `email`. No Entra App Roles, no `groups` claim, and no Microsoft Graph permissions are needed (you can still set **Assignment required?** to **Yes** under **Enterprise applications → Properties** to restrict who can sign in).
- **TaskDesk side:** Leave **Enable just-in-time provisioning** off, leave **Required Entra app role** blank, leave **Default workspace ID** and **Default role ID** empty, set **Maximum role rank** to `0`, leave **OIDC group mappings** empty, leave **SCIM** off, and turn **Connection enabled** on.
- **Onboarding staff:** A workspace administrator invites the person by their Entra email with the desired TaskDesk workspace role. On first Entra sign-in (from `/auth/sign-in` or via the invite link), TaskDesk creates the account, binds the Entra `oid`, and automatically consumes the pending staff invitation(s) to apply the invited workspace role(s). Subsequent sign-ins keep the TaskDesk roles untouched.

![Workspace members and invitations](<../assets/guide/entra-workspace-invite.png>)

_Figure 4: Workspace Settings → Members — (1) Invite staff member, (2) workspace member directory and roles._

- **Existing local accounts:** Email alone never auto-links an existing local account (`IP-18`). An existing local user signs in once locally and links Entra under **Account → Security**.

### Linking an existing local account (already in TaskDesk, no SSO yet)

If your database already has staff accounts created with a local password or email code (before Entra SSO was turned on), clicking **Sign in with \<name\>** straight away fails closed with `identity_error=account_exists_requires_linking`. TaskDesk never merges an Entra login onto an existing local account by email alone.

To link an existing local account once:

1. Sign in on `/auth/sign-in` using your **existing local password** (or email code).
2. Open **Account → Security** (`/dashboard/settings/account/security`).
3. Scroll to **Connected sign-in methods** and click **Link** beside your Entra provider.
4. Complete the Microsoft Entra sign-in prompt and confirm the one-time link back in TaskDesk.
5. From then on, sign in directly with **Sign in with \<name\>** — your existing workspaces, projects, and roles stay intact.

![Account security — Connected sign-in methods](<../assets/guide/entra-existing-account-security.png>)

_Figure 5: Account → Security — (1) Connected sign-in methods card for linking Entra to an existing local account, (2) two-factor authenticator setup._

| Scenario | How the person connects Entra | Role & workspace result |
| --- | --- | --- |
| **New invited user** (no local account yet) | Admin invites them under **Settings → Members**; user clicks **Sign in with \<name\>** on `/auth/sign-in` | Account is created, Entra `oid` is bound, and pending workspace invite(s) apply automatically |
| **Existing local user** (already in DB, no SSO yet) | User signs in once with local password/email code, then links Entra under **Account → Security → Connected sign-in methods** | Entra `oid` is linked to the existing account; existing workspace memberships and roles are preserved |

> [!NOTE]
> Administrator impersonation sessions cannot start identity linking, and Entra never grants instance administrator privileges or overrides workspace roles when just-in-time provisioning is off.

### Just-in-time access

Just-in-time access (JIT) creates a TaskDesk account the first time an admitted person signs in.

- JIT on: the first sign-in creates the person. TaskDesk gives them the Default role in the Default workspace. It never picks a workspace from Entra data.
- JIT off: only people who already exist can sign in. They exist because you invited them, or because SCIM created them. The app role and `acct` checks still apply.

A person who already has a local TaskDesk account, but no invitation and no SCIM record, cannot sign in through Entra with JIT off. They link the account themselves. They sign in locally, then open Account, Security, and use the identity provider section. That link also requires the app role and `acct` equal to `0`. Email alone never links.

If you use SCIM, you usually leave JIT off. Entra then creates people before they sign in, and their first sign-in links to the record SCIM made. With both on, the first sign-in links to the SCIM record and never creates a duplicate.

Lowering the Maximum role rank takes effect at once. TaskDesk ends this connection's grants above the new rank. Direct grants and grants from other sources are not touched. Raising it later does not bring them back.

### OIDC group mappings

Group mappings turn Entra groups into TaskDesk roles at sign-in. They need the groups claim from Part 1.

1. Open the connection and choose the OIDC group mappings tab.
2. Choose Add group mapping.
3. Enter the Entra group object ID (a UUID) as External group ID. Copy it from the group's page in Entra. Add a Display name if you like. It is a label only and is never used as evidence.
4. Choose the Workspace and the Eligible role. The list shows each role with its rank. Roles above the connection's ceiling are not offered.
5. Leave "Mapping enabled" on and choose Create mapping. Pass fresh verification.

Behaviour to expect:

- A mapping gives the role at that person's next sign-in. Saving it grants nothing by itself.
- Removing someone from the group in Entra takes effect at their next sign-in. Without SCIM, TaskDesk cannot see changes between sign-ins.
- Disabling or changing a mapping ends the grants it made.
- Two groups that map to the same role give one role. Two groups mapped to different roles of equal rank conflict, and TaskDesk grants neither.

## Part 3. Customer single sign-on

A customer connection belongs to exactly one organisation. An instance administrator sets it up. Customers cannot.

1. In Entra, register a separate application as in Part 1. Use the customer organisation's own tenant if it has one. The customer tenant's administrator must create the app role, assign people, and send you the tenant ID, client ID and secret over a safe channel.
2. In TaskDesk, open God Mode, then Organisations. On the organisation's card, open its identity page with the button labelled Organisation. The page is titled Organisation identity. Some messages in the product call the same page the organisation's "Identity tab". It is one page.
3. Choose Add Entra connection. The form is the same as for staff, with these differences:
   - There is no workspace and no rank ceiling. People get the Customer role in this organisation only.
   - Email domains matter. Add every domain whose users should be sent to Entra, for example `customer.example.org`. A domain can belong to one connection.
4. Choose Create disabled connection. The Redirect URI is on the portal host:

```
https://portal.example.com/api/auth/identity/<connection-id>/callback
```

5. Add it to the customer's Entra application as a Web redirect URI, then enable the connection as in Part 2.

How customers sign in:

1. They open the portal sign-in page and type their email address.
2. If the domain is bound to an enabled connection, the portal sends them to Entra. Otherwise it continues with the local methods (password, email code or magic link). An unbound or unknown domain falls back to local methods without any message.
3. After Entra, they land on the portal as a customer of that organisation.

Good to know:

- An organisation can have one connection.
- With JIT off, a customer can sign in through Entra only if they were invited, or created by SCIM. With JIT on, the first sign-in creates them with the Customer role.
- The portal reveals only that a typed domain has a single sign-on binding, and the public Entra address it redirects to. It lists no organisations and does not say whether a TaskDesk account exists.
- Disable local sign-in methods for customers under God Mode, Authentication providers, Sign-in methods if customers must use SSO only. The page says "No local method is on for customers" when that is the case.

## Part 4. SCIM provisioning

SCIM lets Entra create people before they sign in, update them, and deactivate them when they leave. It sits on each connection's SCIM provisioning tab. For staff it is on the staff connection. For customers it is on the organisation identity page.

The SCIM address is on the agent host for both staff and customer connections:

```
https://agent.example.com/scim/v2
```

The tab shows it as "SCIM base URL".

### Turn the feature on

SCIM is controlled by the instance feature `feature.scim`, shown as "SCIM provisioning" under God Mode, Features. It is on by default. When it is off, every SCIM call answers 404.

SCIM calls also need the connection itself to be enabled and its SCIM switch to be on. A disabled or deleted connection, or SCIM switched off, is refused.

### Configure SCIM in TaskDesk

1. Open the connection and choose the SCIM provisioning tab. The connection must be enabled.
2. Under Bearer token, choose Issue or rotate token and pass fresh verification.
3. TaskDesk shows "New token. copy it now" once. Choose Copy token, store it in Entra (next section), then choose "I have stored the token". It cannot be shown again.
4. Under Resources and matching:
   - Provisioned resources: Users are always on. Tick Groups if you want group mappings.
   - User deactivation policy: "End sourced memberships" or "Keep sourced memberships". See [What deactivation does](#what-deactivation-does). The choice applies to future deactivations only.
   - Supported match attributes: `externalId` and `userName` are always on. Add others only if Entra filters on them. A filter on an attribute not in this list returns `400 invalidFilter`.
5. Choose Save SCIM settings.
6. Choose Enable SCIM. It fails with a hint if no token is issued yet.
7. Under Profile attribute mapping, check the defaults. Display name source is `displayName`, Contact email source is `emails.primary.value`, Job title source is `title`, Locale source is `preferredLanguage`. Change them only to match what Entra sends. Choose Save profile mapping. This affects future SCIM writes only.

Every change asks for fresh verification, used once. Rotating or revoking the token also disables SCIM. After you give Entra the new token, come back and choose Enable SCIM.

The token is exactly 43 URL-safe characters (letters, digits, `_` and `-`). A pasted token with a trailing newline, spaces or quotes gets 401.

### Configure provisioning in Entra

1. In Enterprise applications, open the TaskDesk application and choose Provisioning. Set the mode to Automatic.
2. Tenant URL: `https://agent.example.com/scim/v2`. Secret token: the bearer token from TaskDesk.
3. Choose Test connection. It should succeed.
4. Under Mappings, open Provision Microsoft Entra ID Users. Trim the list to this:

| TaskDesk needs | Entra source | Notes |
| --- | --- | --- |
| `userName` | `userPrincipalName` | Required |
| `externalId` | `objectId` | Required. It must be the object ID. The Entra default is `mailNickname`, which breaks sign-in linking |
| `displayName` | `displayName` | Required with the default profile mapping |
| `emails[type eq "work"].value` | `mail` | Required with the default profile mapping. Send one address, or mark one as primary |
| `active` | the default `Switch(...)` expression | Entra's `"True"` and `"False"` strings are accepted |
| `title` | `jobTitle` | Optional |
| `preferredLanguage` | `preferredLanguage` | Optional |
| `name.givenName`, `name.familyName` | `givenName`, `surname` | Optional |

   TaskDesk validates SCIM bodies strictly, and there are two different failures:

   - An attribute TaskDesk does not know, such as addresses, phone numbers, `userType`, `timezone` or `nickName`, returns `400 invalid_resource`.
   - A key whose name means organisation, workspace, portal, role, capability, reach, sees-all, admin, staff or customer returns `400 forbidden_attribute`. The check looks at every depth. It ignores case, underscores, dots and hyphens. Entra's default `roles` or `organization` mappings trigger it.

   Delete every mapping not in the table. The enterprise extension is tolerated unless it carries a forbidden key, but the safe step is to remove it, along with manager.

5. Open Provision Microsoft Entra ID Groups, only if you ticked Groups. Keep `displayName`, `externalId` (from `objectId`) and `members`. Remove the rest.
6. Under Settings, set Scope to "Sync only assigned users and groups". Set the status to On and save.
7. Use Provision on demand with one test user before you let the full cycle run. Entra's own cycle then repeats on its schedule, about every 40 minutes.

### SCIM group mappings

A SCIM group mapping gives a role to people in an Entra group, from the directory sync rather than from sign-in.

1. On the SCIM provisioning tab, under Group mappings, choose Add group mapping. It needs the Groups resource and SCIM to be enabled.
2. External group ID: the Entra group object ID, copied exactly. It cannot be changed later.
3. Choose the Workspace and Eligible role, leave "Mapping enabled" on, and choose Create mapping.
4. The mapping takes effect after Entra's next group sync. Saving alone grants nothing.

Mappings are never deleted. Disable one to keep its history.

OIDC mappings and SCIM mappings are separate. A role given by sign-in is not given back by SCIM, and the other way round. If you use both, make the two mappings agree.

### What deactivation does

When Entra deactivates or deletes a user (`active=false`, or DELETE), TaskDesk:

- Marks the person inactive.
- Ends every session. The next request from the person's browser fails.
- Revokes every personal API key they own.
- Ends all grants that came from identity providers, on every connection the person is linked to.
- With "End sourced memberships", also ends direct memberships. With "Keep sourced memberships", direct memberships stay dormant until the person is active again.

It keeps their work items, comments, approvals, activity and the audit history. They show as a former member. Deactivation is not erasure. Erasing personal data is a separate administrator action.

When Entra reactivates a user, the same person comes back. TaskDesk does not create a duplicate and does not restore old grants. SCIM roles are rebuilt from current group mappings. Sign-in roles wait for the next sign-in. Direct memberships kept by the "Keep" policy return.

SCIM never deletes a person.

### SCIM limits

- One request body: 2 MiB at most.
- 600 authenticated requests a minute per connection. More get 429 with a `Retry-After` header.
- 20 failed authentications a minute per client address. More get 429. Entra retries a wrong token, so a misconfigured job can use up this limit and slow correct calls from the same address too.
- Filters accept one attribute, the `eq` operator and one quoted value. Anything else gets `400 invalidFilter`.
- A list returns at most 100 results per page (`filter.maxResults` in `ServiceProviderConfig`). Patch is supported. Sort, ETag and change-password are not.

## Replacing a connection

Use this when `TASKDESK_AGENT_URL` or `TASKDESK_PORTAL_URL` changed after you created the connection, or the stored redirect URI is wrong.

1. Open the connection, choose the Connection tab, and find "Delete identity connection".
2. Choose the delete button. TaskDesk shows "Requesting deletion..." because the deletion is a request. It is an exact-target pending approval and needs an instance administrator. Look for it under Pending actions in the sidebar.
3. When it is approved, the connection stops sign-in and SCIM access, and sessions and access granted by this connection are revoked. People are not deactivated. Linked identity history is kept.
4. Create a new connection as in Part 2 or Part 3. It gets a new ID. So you must give staff the new sign-in link, add the new Redirect URI to Entra, and issue a new SCIM token and update Entra's provisioning secret.

## Check it works

Run these checks after the first setup, with the test people you prepared.

1. Health. In God Mode, open Authentication providers. The connection shows Enabled, with no "Configuration invalid" or "Provider check degraded" badge. Open the connection: Health reads Healthy.
2. Staff sign-in. In a private window, open the staff sign-in link. Sign in with the allowed person. You land on `/agent`.
3. Refusal. Repeat with a person who does not have the app role. Sign-in returns to the sign-in page with a generic failure. Repeat with a guest account. It must fail too.
4. Customer sign-in. In a private window on `portal.example.com`, enter an email address in a bound domain. You are sent to Entra and return as a customer of that organisation only.
5. History. Open the connection's Provisioning history tab. You see "Authentication failed" or "Request denied" rows for the refusals. The tab does not show the reason. Raw claims are never shown.
6. SCIM address. From your own computer, check the discovery document. The discovery endpoints (`ServiceProviderConfig`, `ResourceTypes`, `Schemas`) also need the bearer token and `feature.scim` on. The image has no `curl`, so run it from a workstation:

```sh
curl -s -H "Authorization: Bearer <scim-token>" \
  "https://agent.example.com/scim/v2/ServiceProviderConfig"
```

   You get a JSON document with status 200.
7. SCIM list. List users and try a filter. `userName` and `externalId` always work. Other attributes need the matching "Supported match attributes" option first.

```sh
curl -s -H "Authorization: Bearer <scim-token>" \
  "https://agent.example.com/scim/v2/Users?startIndex=1&count=5"
curl -s -H "Authorization: Bearer <scim-token>" \
  "https://agent.example.com/scim/v2/Users?filter=userName%20eq%20%22person%40example.com%22"
```

8. Bad token. Send the same call with a wrong token. You get 401 and nothing changes.
9. Provision on demand. In Entra, provision one test user. The Provisioning history tab shows "User created". The person appears under God Mode, Instance users.
10. Link on first sign-in. That person signs in through the staff link. They are signed in as the SCIM-created person, with no second account.
11. Deactivation. Unassign or disable the user in Entra, then provision on demand. The Provisioning history shows "User deactivated". The person's open TaskDesk tab is signed out on its next click.

Never paste a token or client secret into a ticket or chat. The History tab and audit log never contain them.

## The 25-case validation

The owner runs this on a real Entra tenant before relying on the connection. The automated tests cover the same 25 cases against a simulated identity provider. A simulated provider cannot prove real Entra behaviour, so the owner's run is a separate sign-off.

Where a case needs two tenants, two organisations or two connections, set them up first. Record each result with the date, the tester, and a screenshot. Do not record tokens or secrets.

| # | Case | What to do | Pass when |
| --- | --- | --- | --- |
| 1 | Staff sign-in stays in the agent app | Sign in through a staff connection | You reach `/agent`. The same session does nothing on the portal host |
| 2 | Customer sign-in is tied to one organisation | Sign in through a customer connection | You see only that organisation on the portal |
| 3 | Portals are isolated both ways | Open a staff start link on the portal host. Open a portal address while signed in as staff | The start link fails. Neither session works on the other host |
| 4 | A SCIM token cannot touch another organisation | With two customer connections, call `GET /scim/v2/Users` using token A | Only organisation A's people are returned. Organisation B's are not |
| 5 | Wrong tenant, audience, role or guest is refused | Sign in as: a user without the app role, a guest (`acct` 1), a user with no `acct` claim. Then remove the app role from someone who signed in before and have them sign in again | Each fails. The repeat sign-in fails, and that person's earlier sign-in and JIT roles from this connection end. Direct grants and other sources stay. An invalid token or invalid server configuration changes no grants. With JIT off, a linked invited or SCIM person still needs the app role |
| 6 | A customer connection cannot create staff or authority | Send a SCIM create with a `role` attribute using a customer token. Try to map a customer group to a staff role | The create returns 400 `forbidden_attribute`. The mapping form offers only the Customer role |
| 7 | SCIM create works within the connection | Create a user through Entra. Send the same create again | One person exists. The repeat gets a generic 409 and no second person appears |
| 8 | SCIM filters work | List with `filter=userName eq "..."` and `filter=externalId eq "..."` | A correct ListResponse with the right user. A compound filter gets 400 `invalidFilter` |
| 9 | SCIM updates cannot change reach or authority | PATCH a user with a role or organisation attribute | 400 `forbidden_attribute`. Nothing changes |
| 10 | Deactivation revokes access and keeps history | Deactivate a signed-in user with a personal API key | The next request signs them out. The key stops working. Their work items and comments stay |
| 11 | Reactivation makes no duplicate | Reactivate the same user | The same person returns. No duplicate. Old grants do not return |
| 12 | Group mappings obey scope and rank | Create OIDC and SCIM mappings. Try a role above the ceiling | Granted roles arrive only after sign-in or sync. The above-ceiling role cannot be chosen. Two groups give one role |
| 13 | Nothing grants instance administrator | Put a user in every mapped group. Remove a directly granted administrator from a group | No one becomes an instance administrator. The direct grant survives |
| 14 | Token rotation works and never leaks | Rotate the SCIM token | The old token gets 401 at once. The new one works after Enable SCIM. The token appears nowhere in history |
| 15 | Protocol failures block sign-in | Reuse a finished sign-in link. Wait more than five minutes mid sign-in, then continue. Sign in without the app role | Each fails with the generic failure and no account change |
| 16 | A second provider does not auto-link | Create a second connection in another tenant. Sign in there with the same email as an existing person | Refused. The accounts do not merge. Linking works only through the identity provider section under Account, Security |
| 17 | Every identity event is audited | After the cases above, read the audit log and the Provisioning history | Connection changes, token changes, mapping changes and denials all appear, with no claims or tokens |
| 18 | An imported placeholder cannot be claimed by SSO | Sign in through SSO with the email of an imported placeholder person. Skip if you have no import | The placeholder is not claimed by that sign-in |
| 19 | Discovery documents work | Call `ServiceProviderConfig`, `ResourceTypes` and `Schemas`. Run Entra's Test connection | Status 200 and a successful test |
| 20 | Pagination works | `GET /scim/v2/Users?startIndex=1&count=2` | `totalResults`, `startIndex` and `itemsPerPage` match |
| 21 | A bad token is refused | Call with no token and with a garbage token | 401 with a SCIM error body. Nothing changes |
| 22 | Entra's quirks are tolerated | Run Entra provisioning for a user. Run it again | Capitalised operations and `"True"` or `"False"` are accepted. A repeated create gets 409, not an error loop |
| 23 | Disabling a connection ends its sessions | Turn off "Connection enabled" while a user is signed in through it | Their sessions end at once. Direct and other-source roles stay. SCIM calls are refused |
| 24 | No automatic account linking | Covered by an automated check of the built configuration. Repeat case 16 for the real-tenant evidence | Case 16 passes |
| 25 | Session revocation is immediate | Deactivate a user while their tab is open. Change a mapped role while they are signed in | The deactivated user is signed out on the next request. The role change applies without ending the session, within 30 seconds |

When all 25 pass, record the date and the tenant (by its placeholder name, not its ID) in your UAT sign-off.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Creating the connection is rejected | Tenant ID is not a UUID or Microsoft does not know it. The server cannot reach `login.microsoftonline.com`. The email domain is bound to another connection. The organisation already has a connection. A workspace or role ID does not exist. JIT is on without a Default workspace and Default role | Check the tenant ID. Test outbound HTTPS from the server. Remove the duplicate domain. Check the IDs |
| Fresh verification fails | Wrong password or code, or the code was used already | Enter a new code. Each one works once. After too many tries, wait a few minutes |
| "This configuration changed in another session" | Someone saved first | Choose Reload latest settings and repeat your edit |
| Entra says the redirect URI does not match (AADSTS50011) | The Entra Web redirect URI differs from TaskDesk's. Or `TASKDESK_AGENT_URL` or `TASKDESK_PORTAL_URL` changed after creation | Copy the Redirect URI from TaskDesk again. If the environment URL changed, follow [Replacing a connection](#replacing-a-connection) |
| Entra says the client secret is invalid (AADSTS7000215) | You copied the Secret ID, the secret expired, or it was replaced | Create a new secret in Entra. In TaskDesk use "Replace client secret (optional)" and save |
| Sign-in returns to the sign-in page with a generic failure (`identity_error=sign_in_failed`) | Several causes share this one message: JIT is off and no valid pending staff invitation exists for the email, missing `acct` claim or guest account (`acct=1`), missing or mismatched `Required Entra app role`, no usable email address in the token, wrong tenant, expired or reused sign-in link, an existing local account with that email not yet linked under **Account → Security**, an email domain bound to another connection, or a deactivated person | Work down the next rows. Check the Entra sign-in logs and TaskDesk's Provisioning history tab. If the user already has a local account, link Entra under **Account → Security** |
| The app role is missing from the token | The user or group is not assigned to the role. The role value in TaskDesk differs by a character or case | Assign the user in Enterprise applications, Users and groups. Make "Required Entra app role" match the Entra value exactly |
| Every user is refused as a guest | The `acct` optional claim is not added, or the user really is a guest | Add `acct` as an optional ID token claim. Guests are never admitted |
| The connection shows "Configuration invalid" | The stored settings fail checks, such as a malformed JIT policy or claim mapping, or the stored redirect URI no longer matches | Open the connection, correct the fields and save. If it is the redirect URI, replace the connection |
| The connection shows "Provider check degraded" | The tenant's discovery document could not be read recently | Check outbound HTTPS and Microsoft service status. It clears on the next successful check |
| Group roles are missing | No groups claim, a group overage, or the mapping uses a name instead of the object ID. The role is above the ceiling. The user has not signed in or synced since | Add the groups claim as Group ID. Use "Groups assigned to the application". Check the mapping and the ceiling. Sign in again |
| A staff member asks where the Entra button is | There is none on the agent sign-in page | Send them the staff sign-in link |
| A staff member with a local account cannot sign in through Entra | JIT is off and the account has no invitation or SCIM link | Have them sign in locally and link the provider under Account, Security. Or turn on JIT, or provision them with SCIM |
| A customer's typed email does not go to Entra | The domain is not in the connection's Email domains, the connection is disabled, or the organisation is inactive or deleted. An unbound domain falls back to local sign-in without a message | Add the domain and enable the connection. The page then redirects after the email is entered |
| Entra "Test connection" returns 401 | Wrong token (including a stray newline or quotes), token rotated or revoked, SCIM disabled, or the connection is disabled or deleted | Issue a new token, paste it into Entra, then choose Enable SCIM. Make sure the connection is enabled |
| Entra "Test connection" returns 404 | `feature.scim` is off, or the tenant URL is wrong | Turn on SCIM provisioning under God Mode, Features. Use `https://agent.example.com/scim/v2` on the agent host with no extra path |
| Entra returns 429 | Request or failed-login limits reached | Wait for the `Retry-After` time. Fix a wrong token that Entra keeps retrying, because it can also block correct calls from the same address |
| Users fail with 400 `invalid_resource` | Entra sends an attribute TaskDesk does not accept. Or `userName`, `externalId`, a display name or an email is missing | Remove extra mappings as in Part 4. Check the four required attributes |
| Users fail with 400 `forbidden_attribute` | A mapping carries a key named like organisation, workspace, portal, role or capability | Delete that mapping, including Entra's default `roles` or `organization` |
| Users fail with 409 | The `externalId` or `userName` already exists on this connection. Or the email belongs to another person | This is not an error to retry. Check for an existing person. Entra reconciles on its next cycle |
| A provisioned person cannot sign in, or gets a second account | `externalId` is not the Entra object ID, so the sign-in cannot link | Change the Entra `externalId` mapping to `objectId`, delete the wrong person, and provision again |
| SCIM is on, but nothing arrives | Provisioning status is off, or the scope excludes the user | Set scope to "Sync only assigned users and groups", assign the user, and use Provision on demand |
| SCIM group role does not apply | The Groups resource is off, the mapping is disabled, or no sync has arrived since the mapping was saved | Tick Groups, enable the mapping, and run a group sync |
| A deactivated person is still active | The deactivation never reached TaskDesk | Check Entra's provisioning logs. Deactivate in God Mode, Instance users meanwhile |
| Roles of a signed-in person did not change after an Entra change | Sign-in roles change only at the next sign-in. Role edits apply within 30 seconds, without ending the session | Ask them to sign in again, or use SCIM for changes between sign-ins |
| You lost the encryption key | Stored secrets cannot be decrypted | Restore the key. If it is gone, replace the client secret on each connection |

## Related guides

- [Administration](administration.md) for God Mode, roles and features.
- [Install and deploy](install-and-deploy.md) for `TASKDESK_AGENT_URL`, `TASKDESK_PORTAL_URL` and `TASKDESK_ENCRYPTION_KEY`.
- [Portal guide](portal-guide.md) for what customers see.
- [API and MCP](api-and-mcp.md) for the API used to look up IDs.
- [Troubleshooting](troubleshooting.md) for start-up and general sign-in problems.
