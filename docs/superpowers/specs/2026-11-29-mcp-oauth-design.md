# Remote MCP with OAuth sign-in: decision document

Date: 2026-11-29. Status: Decided 29 Nov 2026 (council: Sonnet proposals + judge, Sol high review, coordinator). Risk tier: high on every slice (auth, MCP/API keys, migrations, security headers). Enablement stays blocked until slices 0 to 4 are merged and tested (see section 7).

## 1. Intent and why

Users should connect Claude Code, Claude Desktop and claude.ai connectors, Codex, Copilot Studio and Microsoft 365 Copilot to TaskDesk by signing in. Today they paste a `tdk_` API key into a local stdio process. That key is long-lived, sits in a config file, and cannot be tied to a sign-in or to MFA.

The goal is one URL, `<agent-url>/api/mcp`. The client discovers the rest, opens the normal TaskDesk sign-in (local password and TOTP, magic link, or Entra SSO), and the user approves a capability-limited grant.

## 2. Goals, non-goals, anti-goals

Goals
- A Streamable HTTP MCP endpoint served by the API, on the agent host only.
- OAuth 2.1 per the MCP authorization spec: RFC 9728 and RFC 8414 metadata, PKCE S256, audience binding (RFC 8707), refresh rotation.
- Every existing control keeps working unchanged: RBAC intersection, rate limits, burst auto-disable, idempotency, audit, pending actions, SCIM deactivation.
- Stdio plus API key keeps working.
- No new third-party dependency.

Non-goals
- Customer (portal) access to MCP.
- Accepting Entra-issued access tokens (see section 5).
- Dynamic client registration in v1 (deferred, see section 5).
- A scope vocabulary or `mcp:*` capabilities (MC-19 forbids them, `docs/technical/feature-contracts-p4.md:2883`).
- Stateful MCP sessions, SSE resumability, device flow, token exchange.

Anti-goals
- No new better-auth session minted from OAuth. Migration `0060_revoke_pre_oauth_removal_sessions.sql` exists because that confused sessions with logins.
- No bearer session tokens. No widening of any `DELEGATED_SURFACES` member.
- No token that works on raw `/api/*`.

## 3. Current state (verified)

- Better Auth 1.7.10 has no MCP, OIDC-provider or OAuth-provider plugin. The installed `dist/plugins` list has `jwt`, `generic-oauth`, `bearer`, `device-authorization` and others, but nothing that issues authorization codes. The plugin allow-list (`packages/permissions/src/better-auth-plugins.ts:30-81`) would also block an unlisted one.
- `@modelcontextprotocol/sdk` 1.32.1 is already a direct dependency of `apps/api` (`apps/api/package.json:39`) and is unused so far. It has a Fetch-based Streamable HTTP transport that fits Hono. Its `server/auth` helpers are Express-based, so we do not mount them.
- OAuth, bearer and device flows were removed on purpose (issue #6, `apps/api/src/auth.ts:664-666`). `MC-3` and the "Out of scope" line (`feature-contracts-p4.md:2755`, `:2986`) make personal API keys the sole MCP credential. `retained-constraints.md:266` says the same.
- A Bearer token must verify as an API key, else 401 (`apps/api/src/utils/authenticate-api-request.ts:191-193`). There is no third credential kind.
- `enforceVerifiedApiKey` (`authenticate-api-request.ts:103`) only audits and applies request rules after verification. The checks that a key is enabled, not expired, and owned by an active, unbanned staff person live in `verifyApiKey` (`apps/api/src/utils/verify-api-key.ts:155`). A new token path must run those checks itself.
- Deactivation (SCIM or God Mode) deletes sessions and sets `apikey.enabled=false` for every key of the owner in one transaction (`apps/api/src/identity/repository.ts:3468-3483`).
- Rate limiting classifies each request by method and path (`apps/api/src/api-key/rate-limit.ts:94`, `apps/api/src/api-key/enforce.ts:96`). A `POST /api/mcp` would count as a write, including reads and handshakes.
- `pending_action.credential_type` is limited to `session` and `api_key` (`apps/api/src/database/schema.ts:6375-6379`). Approval re-reads the key row and refuses a key that is disabled or past `expiresAt` (`apps/api/src/pending-action/required-access.ts:971-989`).
- `api_key_mcp_requires_person` (`schema.ts:7339`) fits a person-owned grant key.
- The Entra validator is for ID tokens only: RS256, nonce required, client id as audience (`apps/api/src/identity/oidc-token.ts:49-128`). Admission rules run at sign-in only.
- `packages/mcp` has 34 tools plus six import-bundle tools. `validate_import_bundle` reads local files (`packages/mcp/src/tools/import-bundle.ts:19-92`). Tools take an explicit `workspaceId`. No tool lists workspaces, although the contract does (`feature-contracts-p4.md:2909`).
- `GET /api/me/identity` returns only the user, person id and credential type (`apps/api/src/me-identity/index.ts:14`). The workspace list route is session-only (`apps/api/src/workspace/index.ts:153`), and `retained-constraints.md:821` keeps that boundary.
- `mcp_tool_invocation` is documented as low-trust client diagnostics (`apps/api/src/database/schema-mcp-telemetry.ts:14`). Its tool-name CHECK would reject `list_workspaces`, and the usage aggregate labels its rows client-reported (`apps/api/src/instance/mcp-usage/index.ts:160`).
- `authGuard` has no prefix exemptions (`apps/api/src/index.ts:2200-2204`). CORS is closed by default (`index.ts:1311-1356`). The SPA fallback skips `/api` only (`index.ts:863-867`).

Council checks on the proposals: all three agreed on facts. The council found one real defect that two of them skipped. If the access token is the key's own secret with a 1 h `expiresAt`, a pending action approved after the hour fails, because `required-access.ts:989` rejects expired keys. The design below avoids this. The Sol review then found six more gaps, now folded into sections 6 and 7.

## 4. Approaches considered

A. Own authorization server, token is an MCP key (all three proposals).
- Pro: every login method works. Deprovisioning, rate limits, audit, pending actions and idempotency reuse existing code. No new credential kind, no CHECK change on `pending_action`.
- Con: we own a small OAuth server. Reverses a recorded decision.

B. Delegate to Entra (validate Entra access tokens, map `tid` and `oid`).
- Pro: no authorization server of our own.
- Con: local-password users cannot connect. Entra has no dynamic client registration. Each customer needs an app registration and exposed scope, which breaks "one shipping image". The validator and sign-in admission rules do not fit access tokens. It bypasses `person.active`, step-up and the SCIM transaction unless re-checked per call.

C. Both. Double the review surface for no extra client coverage in v1.

## 5. Decision and rationale

Choose A. Entra stays involved only as a sign-in option on the existing sign-in page, so admission rules, MFA and "IdP data never grants admin" apply unchanged.

Grafted from the proposals:
- From the minimal lens: the token is backed by a person-owned `is_mcp` key row. Hand-written Hono handlers. Tools run in-process. Drop import tools remotely.
- From the security lens: tokens are opaque, separate from the key secret. Refresh rotation with family revocation. Pre-registered clients only. Origin check on `/api/mcp`. Narrow, credential-less CORS. Instance-tier capabilities never grantable. Step-up for write grants. Metadata URLs derive from configured `TASKDESK_AGENT_URL`, never from the Host header.
- From the product lens: one copy-paste URL. A God Mode "MCP connectors" page. A "Connected apps" list in Developer settings. Add `list_workspaces`.

Council corrections:
- One long-lived grant key row per grant, never shown to anyone, with a random secret that is discarded. Its `expiresAt` equals the absolute grant expiry. Short-lived access tokens live in their own table. Pending actions point at the grant key row, so `required-access.ts` needs no change and approval works after the access token expired.
- The grant key row is not a usable credential on its own. Only a `tdo_` access token reaches it, and only through `/api/mcp`.

## 6. Design

### 6.1 Data model (migrations in slice 1, telemetry change in slice 2)

- `oauth_client(id, client_name, redirect_uris text[], is_public, secret_hash null, created_via admin, enabled, created_at, last_used_at)`. Public and confidential clients are both pre-registered by an admin. The `created_via` column keeps room for DCR later.
- `oauth_grant(id, client_id, person_id, api_key_id unique, family_id, refresh_hash, refresh_idle_expires_at, absolute_expires_at, revoked_at, last_used_at)`.
- `oauth_refresh_token(hash pk, grant_id, family_id, consumed_at null)`. Every refresh token ever issued for a grant keeps its hash row until the grant expires, so replay of any older token (R0 after R0 to R1 to R2) is detected. Rotation is one atomic statement: mark the presented row consumed only if it is unconsumed, then insert the next row. A concurrent second use loses the race and counts as reuse.
- `oauth_access_token(hash pk, grant_id, expires_at)`. Short rows, pruned on expiry.
- `oauth_authorization_request(id, client_id, redirect_uri, code_challenge, resource, state, bound_user_id null, expires_at)`. 10 minutes, single use. Parameters live server-side so `safe-redirect.ts` (`apps/web/src/lib/safe-redirect.ts:19-34`) needs no relaxation.
- `oauth_auth_code(code_hash pk, request snapshot, step_up_id null, expires_at)`. 60 seconds, deleted on first use.
- `oauth_step_up(id, person_id, client_id, capabilities_hash, expires_at, used_at null)`. One use, bound to the client and the exact consented capability set.
- `api_key.oauth_grant_id uuid null`, `api_key.origin manual|oauth`. Key listings and edit endpoints label OAuth keys and block editing.
- Instance settings: remote MCP on/off, allowed browser origins, lifetime caps.
- Telemetry (slice 2): add `list_workspaces` to the `mcp_tool_invocation` tool-name CHECK, and add a persisted `source` column (`client` or `server`). The usage aggregate and the usage UI show the source, so server observations are never presented as client-reported.
- No change to `pending_action`, `idempotency_key` or `api_key_rate_limit_counter`.

### 6.2 API and route policies (agent host only)

| Path | Policy |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/api/mcp` | public, reason stated. Mounted above `hostRoutingGuard` and the SPA fallback. |
| `GET /.well-known/oauth-authorization-server` | public, same. |
| `GET /api/oauth/authorize` | public. Validates request, stores it, redirects to the SPA consent route. |
| `GET/POST /api/oauth/consent/{id}` | session-only, agent browser session, CSRF, bound to the first signed-in user. |
| `POST /api/oauth/token` | public, client auth (secret for confidential clients, PKCE for public), per-IP and per-client limits. |
| `POST /api/oauth/revoke` | public, client auth (RFC 7009). |
| `POST/DELETE /api/mcp` | own bearer check (`tdo_`). GET returns 405 (no long-lived stream). |
| `GET /api/mcp/workspaces` (name to be fixed in slice 0) | `tdo_` or key, capability and reach filtered, see 6.6. |

There is no registration endpoint in v1. The metadata document does not advertise one.

All of it returns 404 when `feature.mcp` or the remote setting is off, and on the portal host. A 401 from `/api/mcp` carries `WWW-Authenticate: Bearer resource_metadata="..."`. `authGuard` gets no prefix exemption. Each route has a declared policy, so `pnpm check:route-policy` stays the gate. Auth endpoints reuse the 10/min/IP class. Body limit 64 KiB on OAuth routes, 1 MiB on `/api/mcp`.

### 6.3 Sign-in, consent, tokens

1. The client discovers metadata and uses its pre-registered client. It calls authorize with PKCE S256, exact `redirect_uri` and `resource` equal to our MCP URL.
2. The browser lands on the existing sign-in page, then the consent screen. Local TOTP, magic link and Entra SSO all work, including MFA enrollment gating.
3. Consent shows the client name and the redirect host. It offers only capabilities the user already holds. The default is the read set (`capability-set.ts:14-17`). Write is an opt-in toggle. Choosing write needs a one-use step-up (fresh re-authentication) bound to this client and the exact consented capabilities. A step-up for one client or one capability set cannot be reused for another. Instance-tier capabilities are never offered.
4. Token endpoint: code single use, S256 verifier, exact redirect, client check. It creates the grant, the grant key row (`is_mcp`, capabilities subset, `expiresAt` = absolute expiry) and an access token `tdo_...` of 15 minutes. It returns a refresh token.
5. Refresh rotates every use, atomically (see 6.1). Presenting any consumed refresh token revokes the whole family and disables the key, with a notification.
6. Lifetimes: access 15 min, refresh idle 7 days, absolute 30 days. The owner can lower each cap in instance settings. Lowered caps are enforced on every access-token use and on every refresh, so a lowered cap also ends grants that already exist. The owner cannot raise a cap above these defaults.

### 6.4 Credential verification, admission and accounting

The MCP handler verifies the `tdo_` token with the same checks a pasted key gets, not only `enforceVerifiedApiKey`:
- token hash lookup, token not expired, grant not revoked, absolute and idle caps (as lowered by the owner);
- grant key row exists, `apikey.enabled` is true, `expiresAt` not passed;
- owner exists, is not banned, `person.active` is true, and the person is staff (the same rule as `apiKeyOwnerIsActive` in `verify-api-key.ts`).

The refresh path runs the same owner and key checks. A grant revoked by deactivation stays revoked after the person is reactivated. Reactivation never re-enables the grant key, and the user must consent again.

Rate limits and quotas stay canonical:
- The outer `POST /api/mcp` gets transport admission only: feature flag, key enabled, IP allow-list, an Origin check, and a separate per-token transport limit. It does not charge the key's read/write budget.
- Each internal tool call goes through in-process `app.fetch` with its real method and path. `authGuard`, policy evaluation and the canonical rate-limit classification (read, write, bulk) run on every call, once.
- The trusted client IP of the outer request is passed to the internal call through `c.env`, never a header, so allow-lists and per-IP counters see the real client.
- Burst auto-disable keeps working on the grant key and also revokes the grant.

`authenticateApiRequest` accepts a `tdo_` token only when a request-scoped runtime flag is set (set in `c.env`, never a header). Any other use returns 401. A mandatory test covers a `tdo_` token on `/api/work-items`, `/api/me/api-keys` and the portal host.

### 6.5 Permissions

Authority is owner RBAC ∩ consented capability subset ∩ reach ∩ policy ∩ feature (MC-19), identical to a pasted key. The credential kind stays `mcp_key`. `session_required` guards already refuse key principals, so a connector cannot mint keys or create workspaces. The only OAuth scope string is `mcp`, accepted and echoed. No new permission semantics.

### 6.6 Tools

- Same tools as stdio. Refactor `packages/mcp` to export a registrar that takes a client, with an injectable `fetch`. The remote handler builds a stateless `McpServer` per request with the SDK Fetch transport. `apps/api` imports `@taskdesk/mcp` as a workspace package. MIT attribution is kept in `THIRD-PARTY-NOTICES.md` and in the package licence file.
- Not exposed remotely: `validate_import_bundle` and `import_bundle_*` (local files, `instance:admin`).
- Tools the grant cannot use are hidden from the list. The server still enforces.
- Workspace discovery. `list_workspaces` is read-only. It cannot use `/api/me/identity`, which has no workspace data, and the session-only workspace list stays closed to keys. Add a minimal route that returns only id and name of workspaces the key's owner can reach, filtered by the grant's capabilities and reach. It never returns members, settings or counts. It is a new permission contract, so slice 0 writes it into `feature-contracts-p4.md` and `retained-constraints.md` and it needs owner sign-off before slice 2 starts. The identity DTO is not widened.
- Telemetry: the server records its own tool invocations in `mcp_tool_invocation` with `source = server` (migration in 6.1). It does not post to `/api/mcp/tool-reports`.
- Destructive calls (`delete_*`, `decide_approval`, bulk over 50) return the existing 202 `pending_action_id`. The user approves in the browser at Pending Actions. A connector can never approve its own action. Output keeps the untrusted-content notice (MC-15).

### 6.7 Revocation and deprovisioning

- SCIM or God Mode deactivation: the existing transaction already disables the grant key by owner, which kills access tokens. Add `oauth_grant.revoked_at` and token deletion to that same transaction. Refresh also checks `person.active`.
- Role or membership reduction: the per-request RBAC re-read applies (MC-20).
- Revoke all of a person's grants on password change, MFA reset, "sign out everywhere", and deactivation. An admin "revoke all connected apps" action and the kill switch revoke instance-wide. Burst auto-disable also revokes the grant.
- Ordinary logout keeps grants (a closed tab must not break Claude Code). Document this.
- Entra users are not re-polled upstream. Offboarding relies on SCIM deactivation and the absolute cap. Say so in the guide.

### 6.8 UI (Kaneo and `packages/ui` only, i18n, `check:raw-elements` clean)

- Consent screen: SPA route `/agent/oauth/consent`, registered in `apps/web/src/lib/routes.ts`. Frame-ancestors none, POST with CSRF, shows the signed-in identity and a switch-account link.
- Developer settings (`/dashboard/settings/account/developer`): "Connected apps" table in the existing `api-key-table.tsx` pattern (client, capabilities, last used, revoke).
- God Mode `/god-mode/mcp`: toggle, allowed origins, pre-registered clients (secret shown once for confidential clients), lifetime caps, active grants, revoke all.
- MCP usage UI: show the telemetry source (client or server).

### 6.9 Security and abuse cases

- Open redirect: exact `redirect_uri` match. https or loopback http (any port) only.
- Code interception: PKCE S256 only, single-use 60 s codes bound to client and redirect.
- Phishing via client name: only admins register clients, so names are trusted. Consent still shows the redirect host and uses plain-text names. This risk grows if DCR is added later, and the DCR work must bring an unverified badge, a read-only default and a cap on unused clients.
- Authorize request replay by another user: the request id binds to the first authenticated user.
- Clickjacking and CSRF on consent: frame protection plus session CSRF.
- Metadata poisoning: issuer and resource come from config.
- DNS rebinding: validate `Origin` on `/api/mcp` from slice 2 on, independent of any other feature. CORS stays closed globally. A narrow, credential-less allow-list applies to metadata, token and `/api/mcp` only.
- Token passthrough: not applicable, we are the authorization server. Audience binding in 6.4.
- Refresh theft: rotation, retained consumed hashes, atomic use, family revocation.
- Step-up replay: one use, bound to client and capability set.
- Fingerprinting: all endpoints 404 when off.

### 6.10 Audit

Keep `mcp.request` rows (`apps/api/src/utils/mcp-request-audit.ts`) and `origin: mcp` stamping. Add `oauthGrantId` and `clientId` to the `after` payload. New events: client registered by admin, grant created (capabilities, step-up used), grant revoked (by user, admin, deactivation or security event), refresh reuse detected (high severity, notify user and admins), authorize denied.

### 6.11 Performance

Per call: one token hash lookup plus one grant and key join. No JWT, no JWKS. Measure against G11/G13 before merge. No threshold changes.

## 7. Rollout (ordered slices, one PR each, all high risk: independent Sol review, fresh `_test` database)

Enablement gate: the remote setting cannot be switched on in any shipped build until slices 1 to 4 are merged and green. Until then it stays default off and the endpoints return 404.

0. **Contracts and approvals** (low risk, docs only, merges first). Amend `MC-1`, `MC-3`, `MC-12/13`, "Out of scope" (`feature-contracts-p4.md:2753-2759`, `:2862-2866`, `:2986`), `retained-constraints.md:266`, and record the decision in `design-and-decisions.md`. Write the new workspace-discovery permission contract (6.6) and the telemetry source rule. Get owner sign-off on the discovery contract. Add the `@taskdesk/mcp` MIT notice to `THIRD-PARTY-NOTICES.md`. Tests: docs link check and the contract drift gate.
1. **Authorization server core.** Migration (clients, grants, refresh tokens, access tokens, requests, codes, step-up, key columns), discovery docs, authorize, token, revoke, grant key creation, pre-registered public and confidential clients via seed or God Mode API. Tests: PKCE (wrong verifier, wrong redirect, replayed code), `resource` mismatch, confidential client secret check, refresh rotation, replay of an older token after two rotations, concurrent refresh, lowered lifetime caps enforced on access and refresh, metadata from config, feature-off 404, portal-host refusal, route-policy gate, an "OAuth never creates a better-auth session" test.
2. **Remote endpoint.** `/api/mcp`, `packages/mcp` registrar refactor, workspace import with attribution, in-process dispatch, credential verification (6.4), transport admission versus canonical accounting, Origin validation and narrow CORS, telemetry migration with `source`, discovery route and `list_workspaces`. Tests: token refused on raw `/api/*` and `/api/me/api-keys`; disabled key, expired key, banned owner, inactive owner and non-staff owner each refused; reactivation does not revive a grant; reads and handshakes do not consume the write budget; a multi-request tool is charged per internal request; burst auto-disable and trusted client IP forwarding; every tool route policy-evaluated; destructive call gives 202 and browser-only approval (also after access token expiry); idempotency; audit origin; rate limit 429; Origin rejection; tool-name parity (`pnpm test:mcp`); usage aggregate shows source; stdio regression.
3. **Consent screen and Connected apps.** Write-grant step-up, one use, bound to client and capabilities (tests: reuse, other client, other capability set). Browser evidence on local SIT: local password plus TOTP and Entra SSO round trips, desktop and mobile, light and dark, keyboard focus.
4. **Revocation hooks and admin.** Deactivation transaction, password change, MFA reset and sign-out-everywhere hooks, God Mode page, kill switch, lifetime cap settings. Tests: SCIM deactivation kills access and refresh, ordinary logout keeps the grant, role downgrade narrows tools.
5. **Docs and cleanup** (low risk). `docs/guide/api-and-mcp.md:68`, `docs/guide/mcp-clients.md:16,362`, the architecture diagram, a per-client setup note with acceptance evidence for each promised client (Claude Code, Claude Desktop, claude.ai, Codex, Copilot Studio). Remove the stale `/api/auth/device` route (`index.ts:2095-2141`) and `KANEO_MCP_CLIENT_ID`.

Not scheduled: dynamic client registration (add only when a real client needs it, as its own high-risk slice with caps and rate limits) and Entra token federation.

## 8. Decisions taken

Coordinator decisions. The owner delegated these decisions to the council on 29 Nov 2026.

1. Reverse issue #6 and `MC-3` narrowly: OAuth and remote MCP are allowed behind a default-off instance flag, staff only, with capability-clamped, token-bound grants.
2. Pre-registered clients only in v1, both confidential and public. Dynamic client registration is deferred until a real client needs it.
3. Entra token federation is deferred. Confidential pre-registered clients cover Copilot Studio. Each promised client needs its own acceptance evidence before it is called supported.
4. Importing the `@taskdesk/mcp` workspace into `apps/api` is approved, with MIT attribution kept.
5. Lifetimes: access 15 min, refresh idle 7 days, absolute 30 days. The owner can lower the caps, and lowered caps are enforced on access and on refresh.
6. Write grants need a one-use step-up bound to the client and the consented capabilities.
7. Ordinary logout keeps grants. Password change, MFA reset, sign-out-everywhere and deactivation revoke them.

Gate carried into the rollout: the workspace-discovery permission contract (6.6) is new, so it needs owner sign-off in slice 0 before slice 2 begins.
