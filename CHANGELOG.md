# Changelog

All notable changes to TaskDesk are recorded here and maintained alongside releases.
The release workflow creates GitHub release notes for a selected source SHA but does not
write this file. At every stage close, add a short human-written summary of what actually
shipped.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- Action feedback and navigation resizing (#1456): reconciled pending progress indicators for email verification, clipboard copy, and pending-approval controls while preserving explicit privileged confirmations, added segmented OTP retry guards, and made the desktop Agent sidebar and Projects table columns resizable with keyboard support and local persistence.

## [2.0.0-rc.5] - 2026-12-12

Release-candidate series (`2.0.0-rc.1` through `2.0.0-rc.5`, #1425 to #1445) readying TaskDesk v2.0 for production pre-release.

### Added
- Remote MCP OAuth Dynamic Client Registration (RFC 7591) with configurable allowed redirect domains, Perplexity and Microsoft Copilot Studio defaults, and the God Mode Connect AI clients card (#1427, #1428, #1429).
- Custom instance logo upload in God Mode alongside the instance administrator guide (#1432) and the Microsoft 365 Copilot MCP connector guide (#1438).
- Explicit workspace state templates navigation and soft-delete button for custom state templates (#1440, #1444).
- Security confirmation toggle for sensitive actions and OAuth popup COOP scoping (#1436).

### Changed
- Post-Entra-SSO active workspace selection on callback and `/agent` load (#1425).
- Bidirectional Default workflow across all active workspace state templates, normalized keys, and clearer project workflow state names (#1440, #1442).
- Typography hierarchy, tactile button press motion, copy feedback, segmented OTP entry, and pinned God Mode sidebar scrolling (#1433, #1437).
- Finalized all 10 guides in `docs/guide/` with 15 annotated screenshots (#1426).

### Fixed
- Hidden unavailable password inputs and enabled linked Entra step-up from local sessions (#1431).
- Retry transient Rekor transparency-log errors during cosign release signing (#1445).

## [2.0.0-beta.2] - 2026-12-04

### Added
- Entra login-only staff invitations, optional `required_entra_app_role` when JIT is off, and local staff session Entra account linking (#1416, #1424).

### Fixed
- Accept Entra JWKS keys without an `alg` field and initialize companion SCIM rows (#1422).
- Security and stability hardening across idempotency secret exclusions, portal attachment reach checks, download token filename binding, portal WebSocket limits, `ntfy` header encoding, bounded report export scans, SLA batching, and deploy/restore scripts (#1419, #1420).
- Updated `dompurify` (`3.5.1`) and `engine.io` lockfile overrides (#1403, #1416).

## [2.0.0-beta.1] - 2026-12-03

First complete beta covering delivered stages P0 through P6 on the Kaneo interface (`42bb8011`):

### Added
- Agent workspace (`/agent`): home dashboard, inbox, My Work, global search, list/board/table/backlog/calendar/timeline views, work-item relations and hierarchy, bulk actions, saved views, Pages, Documents register, and pending-action deletion approvals.
- Service desk: custom types and workflows, SLA policies and service calendars, request types and conditional intake forms, triage queue, customer and CAB approvals, services/changes/releases/announcements, time tracking, rates, budgets, 20 fixed reports, custom report builder, and knowledge base.
- Dedicated customer portal host: dashboard, project selector, Work tab and milestone visibility, free-form tickets, requests, catalogue, approvals, knowledge base, announcements, releases, and person-bound signed attachments.
- Identity, governance, and AI integration: Microsoft Entra OIDC and SCIM, TOTP MFA, custom roles and teams, workspace customer organisation management (#1313, #1316, #1350, #1353), God Mode administration, SES/SMTP email, webhooks v2, API keys, `@taskdesk/mcp` stdio server, Remote MCP OAuth 2.1 endpoint and consent screen (#1314, #1352, #1355, #1356), and durable import adapters including `import.bundle` and Plane conversion (#1275).

### Security & Operations
- Enforced Content-Security-Policy by default, argon2id password hashing, cookie-session write rate limits, schema-safe rollback guards, Brotli static assets, and certified `en-US` localization (#1245, #1334, #1336, #1347, #1348, #1358).
- Completed installer re-run DNS validation fix (#623, earlier merged on `main`).

## [2.0.0-alpha.4] - 2026-10-15

Signed prerelease, source `d159704b` (#749).

<!--
Entries from here on follow this shape, oldest section at the bottom:

## [version] - release date
### Added
- What shipped, in user-facing language, not commit-message language.
### Changed
### Fixed
### Security
- Security-relevant fixes are called out here explicitly, even when the commit message
  that generated the entry didn't say "security" — see
  the security model.
-->

## [2.0.0-alpha.3] - 2026-10-10

Signed prerelease, source `b704f707`. The P0 claim binds to this release
(P0 stage review).

### Added
- Database migrations 0088 to 0118 (#618) and 0119 (#620), taking a fresh schema to 120
  migration rows. They are additive, apart from some constraint changes. 0119 adds
  tenant-composite foreign keys for saved views and notification deliveries.

### Changed
- File and attachment URLs are now built from the configured public origin, not from the
  request's Host or forwarded headers (#619).
- `deploy.sh` now decides whether a port is published from the container engine's own
  data, and reads image digests from registry bytes (#621).

### Fixed
- `deploy.sh` no longer aborts in production on a Docker Compose that prints `:0` for an
  exposed but unpublished port (#621). This stopped the `2.0.0-alpha.2` deploy.

### Security
- `deploy.sh` now takes the image digest from the registry's own bytes and judges port
  publication from the container engine, so a wrong digest or a published port is rejected
  from what the engine and registry report, not from parsed tool text (#621). The
  release-tag binding of the signature check (`--annotations "tag=${tag}"`) is older than
  #621; it was already in `deploy.sh` at `3096cb04`.

### Known issues
- Running `install.sh` a second time on a default production install (no S3 profile, no
  `files.<domain>` DNS record) stops with a DNS error. Nothing is changed. Fixed in #623
  (see Unreleased).
- `/api/public/health/live` returns `{"status":"ok"}`. The container-image doc said it also
  returned version and SHA. Corrected in #623.
- No release-to-release rollback is proven. Proof 3 rolled back to the edge image
  `sha-8ddb9de8` (schema 80, boot and reads only; old-image writes were not tested).
  `2.0.0-alpha.1` and `2.0.0-alpha.2` cannot complete a production install, so they are not
  a rollback target.

## [2.0.0-alpha.2] - 2026-10-10

Signed prerelease, source `511c917f`. **Superseded; do not install.** A production deploy
still fails at the port check (see Known issues).

### Fixed
- `deploy.sh` no longer fails on the padded `Digest:` line that newer `docker buildx`
  prints. It now stops on malformed output instead of continuing (#617).

### Changed
- Repository policy and the pull-request template check were reworked (#615, #616). These
  change how reviews are recorded, not product behaviour.

### Known issues
- A production deploy stops at the port check on Docker Compose versions that print `:0`
  for an unpublished port. Fixed in `2.0.0-alpha.3`.

## [2.0.0-alpha.1] - 2026-10-10

First signed prerelease, source `b64f8062` (#602 merge). **Superseded; do not install.**
`deploy.sh` fails on the digest line (see Known issues). Container image published to GHCR
with signature and provenance.

### Added
- The P0 foundation: CI gate matrix, policy registry with route-coverage test, Docker
  image, Compose files, `scripts/deploy.sh` and the one-line `install.sh`, observability
  and health endpoints, seed profiles, a PostgreSQL RLS prototype, and the shared UI
  foundation. See the pull-request list in the
  [GitHub release](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-alpha.1)
  (#394 to #602).
- Two entry points served by one image: the agent app on the agent host, and on the portal
  host only a "portal unavailable" notice (customer portal is disabled in this release).
- Pending actions: persisted deletion approvals with self-read, deny, cancel and expiry
  routes.
- Work-item, comment, attachment, workflow-transition and project-plan API routes.

### Changed
- **Sessions: the agent session cookie is now `__Host-tdk_agent_session` (Secure,
  host-only).** Sessions from an earlier image are not accepted after an upgrade. Users
  must sign in again. Cookies are not interchangeable after a rollback. (The portal
  cookie is `__Host-tdk_portal_session`.)
- Anonymous sign-in, account linking and the cookie cache are off.

### Known issues
- `deploy.sh` fails on the padded `Digest:` line from newer `docker buildx`. Fixed in
  `2.0.0-alpha.2`.
- No full E2E, screen-reader, keyboard, cross-browser, realistic-data, load or restore
  evidence exists. Thomas deferred these to before `2.0.0` on 2026-10-10 (see the
  decision log and the P0 stage review).

## Related

- [Status](docs/status.md) · [Roadmap](docs/roadmap.md)
- [CI gates](docs/technical/ci-gates.md) · [Design and decisions](docs/technical/design-and-decisions.md)
