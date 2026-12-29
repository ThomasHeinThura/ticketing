# Changelog

All notable changes to TaskDesk are recorded here and maintained alongside releases.
The release workflow creates GitHub release notes for a selected source SHA but does not
write this file. At every stage close, add a short human-written summary of what actually
shipped.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [2.2.1] - 2026-12-30

### Fixed
- Prospective `'resolved'` SLA pause continuity across completion, reopen, and collision boundary edge cases (`#1549`).
- Team roster vs. person deactivation lock ordering, clean `SIGTERM` graceful shutdown drain, conflict-safe `pending_action` insert (`409 Conflict`), non-PII integer `status` on `http.request` logs, removal of duplicate `"module":"http"` Pino binding, and omission of unconfigured Better Auth social providers from startup warnings (`#1564`).
- Portal reach enforcement, cross-session composer `customerCanRead` refresh, realtime subscription fencing, hiding Public reply controls on archived projects, minor UI polish, and `v2.2.0` default image tags (`#1563`).
- Consistent lock ordering locking projects before work items and serializing import hierarchy updates (fixes `#1529`, `#1565`).
- Timeline Unicode-safe `getInitials` for WCAG 2.5.3 labels, unclipped Calendar month pills on desktop (`min-h-8 sm:h-auto`), mobile `390px` `sla_attainment` filter label stacking, and updated `amd64` visual baselines (`#1566`).
- Explicit space separator between `<Avatar>` and title inside `GanttTaskBar` so rendered DOM text matches the accessible name on visible timeline bars (`WCAG 2.5.3`), with an in-viewport Playwright Axe regression guard (`#1567`).

## [2.2.0] - 2026-12-28

### Added
- Redesigned Reports UI with interactive charts, drill-down views, KPI overview, and a Custom Report Builder supporting `sla_event`, `stateGroup` filters, and custom date windows (`#1553`, `#1554`).
- Bounded, audited **Apply to open items** SLA activation with dry-run preview (`#1553`, `#1554`).
- Overdue blocking-prerequisite reminders (`prerequisite.overdue`) with backfill migration `0269` and contract-compatible portal inbox/read-all v2 routes (`#1547`).
- Import Resume/Finish lifecycle with lease fencing, operator anomaly alerts for instance admins, and a dry-run/dismiss CLI for held pre-upgrade email (`#1545`).
- Instance time zone selection during onboarding (`#1544`) and support for team leads editing team-shared saved views (`#1550`).

### Changed
- Report calculations count imported items on the date of their imported `created` activity with snapshot invalidation triggers and index (`#1553`, migration `0270`).
- Calendar, Project Timeline, and Workspace Timeline project due dates in the instance time zone; realtime refreshes use jitter and trailing coalesce; reserved feature flags `feature.public_boards` and `feature.dev_links` are hidden from admin lists (`#1544`).
- Consolidated dependency updates (`#1560`, superseding `#1555`–`#1559`): `nodemailer` `11.1.0`, `framer-motion` `15.0.3`, Storybook `11.1.0`, Playwright `1.66.1`, TypeScript `7.1.2`, Biome `2.6.12`, `axe-core` `4.14.1`, `i18next` `27.2.16`, `hono` `5.0.5`, and `better-auth` `1.7.32`. **Upgrade note:** on environment-only SMTP installs (no saved God Mode email configuration), confirm `SMTP_FROM` uses bare (`no-reply@example.com`) or `Name <address>` syntax and trigger a real system email (such as a password reset) after upgrading — Nodemailer 11 rejects malformed reversed or quoted sender strings with `EENVELOPE`.

### Fixed
- Stopped WebSocket reconnect storms, PostgreSQL `LISTEN` teardown races, and disabled-cycles fetches (`#1552`).
- Resolved workspace service keys consistently across webhook list and delivery history (`#1546`).
- Added lockless SLA scan pre-checks, canonical ticket `customerCanRead` checks, and normalized staff-only Page link blocking (`PG-2`) (`#1543`).
- Allowed a succeeding suite to supersede a cancelled suite for the same required check in `release.yml` (`#1548`).
- Enforced `serious` as well as `critical` accessibility failures in the release screen sweep, seeded General request types on portal enable/project creation without restart, and aligned `project:archive` copy (`#1544`).

## [2.1.1] - 2026-12-25

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.1.1)

### Fixed
- Accepted Microsoft Entra ID backdated `iat` (`-6 min` window) and stale `auth_time` fallback on `prompt=select_account` SSO step-up while keeping strict `auth_time` checks for legacy proofs (`#1542`).

## [2.1.0] - 2026-12-25

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.1.0)

### Added
- Workspace Timeline (`#1536`): one schedule across every project a person can read, with project lanes, milestones and a Weeks/Months scale. Off by default behind `feature.timeline`.
- All Tasks page, Projects card view, Inbox Read tab with mark-unread and Clear read, and a searchable legal-hold picker (`#1535`).
- Settings search with `/` and `Cmd+K` across every settings page (`#1534`).
- 25 more MCP tools for service calendars, SLA policies, teams, labels and organisations (`#1533`, migration `0267`).
- Import `finish` step, plus Health checks for stuck mail, stale imports and other silent failures (`#1530`).

### Changed
- Immediate email now covers assignment, due, overdue, SLA, automation, webhook and budget events (`#1530`, migration `0266`). Mail of these kinds still unsent at the upgrade is held and never sent automatically.
- Overdue is decided by the instance time zone: an item becomes overdue at 00:00 the day after its due date (`#1532`).
- Project Timeline: workflow-state colours, a milestone row, a Months scale and touch resizing (`#1536`).
- One scroll area per screen and consistent scrolling tables across the agent, settings, God Mode and portal (`#1531`).

- Service calendars are available without `feature.sla`, so a managed service can be created while SLA is off.
- New milestones are private until someone shares them with the customer. Existing milestones keep their setting.
- Staff can reply publicly on a ticket shared with the customer's organisation, even without a named requester.

### Removed
- `install.sh --skip-verify` and `scripts/deploy.sh --no-verify`: every install and deployment checks the release signature. An overlay that names a different image is refused, and a restore checks an image that is not on the host yet.

### Fixed
- Turning `feature.import` off now refuses new import writes and stops a running import at its next step. It changed nothing before.
- The approval page opens again for deletions requested through MCP. It answered an error instead of the request.
- Moving a timed due date keeps its stored time of day, and the workspace timeline and quick actions show the same due day as the due-date field.
- A work item stored with its start after its due date can be edited again; only a change to its dates is refused.
- Finishing an import saves its retry receipt with the result, so a retry after a crash returns that result.
- Overdue reminders use the time zone in force when they send.
- Clearing the inbox no longer strands email that is still waiting to be sent.
- Inbox reads no longer take seconds: PostgreSQL JIT compilation is off for them and access checks are shared by notification type. Many portal inbox reads at once no longer use up the database connections and return errors.
- Failed requests are no longer shown as an empty timeline, an empty deleted-projects list or endless loading.

### Security
- Identity confirmation is on and locked by default for sensitive administration. A workspace can only make it stricter. Turning it off, unlocking it, or locking it off needs a fresh proof. An instance that already stored a value keeps it (migration `0268`).
- An AI assistant connected over Remote MCP can no longer add or invite a workspace member by itself. The request waits until the same person approves it in the browser.
- WebSocket messages are limited to 16 KiB before they are buffered.

## [2.0.0] - 2026-12-21

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0)

### Added
- MCP Wave 2 project tools (`#1518`, migration `0265`): exposed the remaining 20 project, stakeholder, member, state, ownership, reorder, and archive tools with atomic bounded idempotency receipts and a 50-project limit per API or MCP key reorder.
- MCP prerequisite updates (`#1496`, migration `0262`): authorized clients can update prerequisites with revision checks and an audit trail. The web app refreshes the current prerequisite after a revision conflict.
- MCP prerequisite creation (`#1499`, migration `0263`): authorized clients can create project prerequisites with durable replay.
- MCP project document links (`#1505`, migration `0264`): authorized clients can create project document links with durable replay.
- Project workflow state archive (`#1460`, closes `#1459`): staff with project settings permission can archive unused workflow states per project without affecting other projects in the workspace.
- Project overview clickable URLs (`#1464`): links in the Project Summary **Overview** (formerly **Objective**) field render as safe clickable links.
- Archived projects view and unarchive lifecycle (`#1463`): archived projects remain accessible in a read-only view with unarchive support instead of deletion, and writes to archived project resources are blocked.
- Controlled Project Lead self-assignment (`#1468`, migration `0250`): workspace owners, admins and managers can assign themselves as Project Lead from Project Settings, Members only when their workspace grant explicitly includes `project:self_assign_lead` alongside Manage project members and the full Project Lead capability set. Migration `0250` backfills uncustomized stock owner, admin and manager rows; customized admin or manager capability sets do not receive the new grant until an administrator opts in.
- MCP Wave 1 role-aware project coverage (`#1470`, closes `#1474`, migrations `0251` through `0261`): scoped project, roster, and resource reads are available alongside `/api/capabilities/effective` introspection. Project, health, milestone, contract, and inheritance writes use conditional/versioned checks and persist replays atomically. See the [API and MCP guide](docs/guide/api-and-mcp.md).
- Personal project list arrangement (`#1490`, closes `#1476`): each person can sort, filter by kind, pin, search, and custom-order projects across the sidebar and Projects page. Sort, kind, pins and custom order are saved per workspace through `GET`/`PATCH /api/me/settings/workspaces/{workspaceId}/project-list` with revision, 512-ID cap, and reach checks; search and pinned-only filtering stay transient. `lastProjectEditAt` powers **Recently updated** sorting.
- Outbound webhook display context (`#1481`, closes `#1475`): webhook and automation `call_webhook` payloads can include `priority`, `stateName`, `assigneeName`, and transition `fromStateName`/`toStateName`.

### Changed
- Consolidated dependency updates (`#1525`, closing `#1519`–`#1523`): upgraded Hono 5, Mermaid 13, jsdom 31, `@hookform/resolvers` 7, and safe minor/patch packages while holding 11 packages (`@playwright/test 1.63.0`, `@biomejs/biome 2.5.7`, `react 19.2.8`, `react-dom 19.2.8`, `@base-ui/react 1.7.0`, `tailwind-merge 3.6.0`, `lucide-react 1.29.0`, `i18next 27.2.10`, `axe-core 4.13.0`, `pdfjs-dist 6.4.299`, `@tanstack/react-virtual 3.14.22`) to protect bundle, G11, accessibility, and visual budgets. Added Hono 5 request-metric route attribution and dynamic read-only TipTap 3.35.3 accessibility attributes without synthetic autosave updates.
- Stable `v2.0.0` release defaults: updated default image tags in `compose.yml`, `deploy/.env.example`, and `scripts/deploy.sh` from `v2.0.0-rc.1` to `v2.0.0`, and cleared `scripts/ci/openapi-approved-breaks.json` to `[]` for stable `v2.0.0+` contract enforcement.
- Action feedback and navigation resizing (`#1456`): reconciled pending progress indicators for email verification, clipboard copy, and pending-approval controls while preserving explicit privileged confirmations, added segmented OTP retry guards, and made the desktop Agent sidebar and Projects table columns resizable with keyboard support and local persistence.
- Refined V2 project views and settings, added the release version/revision badge with changelog link in the sidebar, and optimized work-item assignment paint performance (`#1458`, `#1460`).
- Archived Stage 3A verification reports (`#901`, `#903`, `#910`) under `docs/archive/reports/` and refreshed stale markdown guides and operational docs (`#1457`).

### Fixed
- Server clock consistency, dependency floors, flake fix, and bundle headroom (`#1511`): `MilestonesPanel` and `ContractDialog` now use the server clock when available, `pnpm-workspace.yaml` overrides raise minimum `semver` versions (`>=6.3.2 <7` and `>=7.8.6 <8`, resolved to `6.3.2` and `7.8.6`, Dependabot `#58`), the `motion-rules.spec.ts` skeleton flake is fixed, and `agent-work-list` bundle headroom is restored.
- Session check before `401` redirect after rotation (`#1512`): checks the active session after token/MFA/password rotation before clearing the cache or redirecting to sign-in.
- Concurrent My work tabs share a CSRF token during first load (`#1494`).
- Project menus stay open while the deferred sortable enhancement upgrades them (`#1506`).
- Portal application provider tests wait for translations before rendering (`#1503`).
- Project Prerequisites overdue display uses the server clock when a readable server `Date` header is available, falling back to the browser clock until one is read (`#1467`).
- Atomic workflow publish and state-compatibility checks (`#1479`, closes `#1462`): workflow publication runs in one transaction and shares the `WF-9` compatibility analyzer with project state edits and workspace state-template edits. Changes that would strand work items without a usable exit or schedule transitions into archived states are refused with `409`, and transitions and restores re-check live bindings under lock.
- Restored vertical wheel and touch scroll chaining on `ScrollArea` tables, overlays, and the mobile settings sidebar (`#1488`, closes `#1487`).
- My work **Assigned to me** and **Watching** lenses now list only open state groups (`backlog`, `unstarted`, `started`), and stale My work queries are cancelled and refreshed across transitions (`#1492`, closes `#1491`).
- Honored project-lead assignment authority across project-scoped work-item assignment endpoints (`#1461`).
- Project member settings renders a read-only role badge on the caller's own row when self-assignment is not available, and the add-member dialog offers the caller only when self-assignment is available.
- The direct-grant authority note in project member settings now appears for workspace roles that do not see all projects (member, viewer, custom roles), matching server-side authority.
- Aligned the stock `Project lead` role descriptions with the current scope wording.
- Leaving or being removed from a workspace now revokes the departing person's self-issued direct project grants in that workspace, matching the existing `project_creator` grant cleanup.

### Security
- Release-train audit hardening (`#1524`): closed all 9 Medium and 4 Low findings from the independent release-train audit (`4659eae46..6a22afaea`), covering live replay authority (`user-preference`, `intake`, `time-tracking`, `imports/engine`, `service-management` CAB templates, `work-item` create/update, relations), atomic in-transaction idempotency receipts, Unicode/IDN webhook redaction, fixed `15_000 ms` migration `lock_timeout`, fail-closed `deploy.sh`/`restore.sh` upgrade recovery, and strict three-way session-probe classification.
- Remaining `#1469` parked idempotent replay revalidation (`#1513`, closes `#1469`): revalidates live authority, reach, and receipt consistency across the remaining `#1469` route families.
- Import record and link retries check current authority and destination bindings before returning a saved response (`#1495`).
- Retrying import creation checks current workspace authority and verifies the saved run before returning its receipt (`#1498`).
- Import engine replay hardening now covers source creation (`#1500`), run creation (`#1501`), mapping edits (`#1504`), and pause/resume retries (`#1509`), with pause and resume replays returning the saved receipt without repeating the write; oversized source creation responses are preserved as bounded replay receipts (`#1502`).
- Work-item relation creation receipts revalidate current reach, authority, and endpoint bindings before replay (`#1508`).
- Shared project ordering receipts revalidate current project reach and the stored ordering before replay (`#1507`).
- Budget notice regression coverage asserts that the outbox payload excludes budget and spent amounts (`#1510`).
- Cached `POST /work-items/bulk` `200` idempotent replays now repeat the original workspace and operation authority checks, revalidate live project reach, and apply credential-aware `work_item:read` before returning saved results (`#1483`, closes `#1465`).
- Outbound webhook and automation `call_webhook` projection withholds email-shaped actor/assignee display names, resolves names only inside tenant scope, and delivers stored comment bodies only when `data.details.visibility` is exactly `public` (`#1481`, closes `#1475`).
- Remote MCP OAuth grants are pinned to approved tool-catalog versions, and project writes persist idempotent replays atomically with cross-module lock-order hardening (`#1470`).

<!--
Entries from here on follow this shape, oldest section at the bottom:

## [version] - release date
### Added
- What shipped, in user-facing language, not commit-message language.
### Changed
### Fixed
### Security
- Retained release history entries remain unchanged below. -->

## [2.0.0-rc.5] - 2026-12-12

State templates now support soft deletion. Release signing retries transient failures.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-rc.5) · Source `52d17ac5e`

## [2.0.0-rc.4] - 2026-12-11

Default workflows can use all states. Fixed workspace state template navigation and key normalization.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-rc.4) · Source `4107cec9c`

## [2.0.0-rc.3] - 2026-12-10

Added a sign-in popup for security confirmations and improved verification code entry.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-rc.3) · Source `697510585`

## [2.0.0-rc.2] - 2026-12-10

Admins can set an instance logo. Fixed scrolling in God Mode and hid unavailable password options.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-rc.2) · Source `cae19b240`

## [2.0.0-rc.1] - 2026-12-09

MCP clients can register up to 20 redirect URIs.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-rc.1) · Source `f2e6dd0d2`

## [2.0.0-beta.2] - 2026-12-04

MCP setup requires HTTPS. Updated DOMPurify to 3.5.1 to address GHSA-hrxw-jjj6-2g2j.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-beta.2) · Source `aa8d71716`

## [2.0.0-beta.1] - 2026-12-02

Project keys can contain up to 15 letters. Unknown portal addresses now show a branded error page.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-beta.1) · Source `d6086e872`

## [2.0.0-alpha.4] - 2026-10-15

Legacy and native project connections now use the same read permission check.

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-alpha.4) · Source `d159704be`

## [2.0.0-alpha.3] - 2026-10-10

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-alpha.3)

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

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-alpha.2)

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

[Release notes](https://github.com/ThomasHeinThura/ticketing/releases/tag/v2.0.0-alpha.1)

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

## Early development history

**Planning milestones** (not releases — recorded so the first release notes have a
starting point):

- 2026-09-05 — planning corpus complete: ADRs 0001–0013, authoritative data model, five
  policy kinds, threat model, screen inventory (133 at that pass; 136 after the closure
  pass below), release plan, one-line installer and
  marketplace listing specified; six-reviewer audit run and every high-severity finding
  closed in the documents; the corpus pushed as `docs/v2-planning-corpus` (PR #1).
- 2026-09-05 (later) — documentation-closure pass: Thomas's confirmed decisions A–N
  recorded; Microsoft Entra OIDC + SCIM made core P3 delivery with an authoritative data
  model and a feature spec; universal deletion approval (`pending_action`) added as a
  cross-cutting control; deferred-scope list (antivirus, RLS, marketplace, integrations)
  recorded; external readiness review ("Conditional GO") filed and answered. P0 step 1 may
  start when this merges.
- 2026-09-06 — pre-P0 check applied: the corpus corrected against kaneo's real source
  (snapshot SHA proposed, fork-time removal list, environment migration table, inherited
  authentication defaults disabled), security and identity contradictions resolved, data
  model columns added, Radix → Base UI, PR template written, do-not 16 and the third
  absolute added, go-live rehearsal gate defined. P0 step 1 starts when Thomas confirms
  the SHA.
- 2026-09-15 — governance reset: merge execution delegated to the orchestrating Claude
  session once every required gate is green on the exact candidate (previously
  Thomas-only); subagent model routing simplified to Sonnet (implementation, ordinary
  review, project-alignment checking) and Opus (final independent security/critical review
  only, spawned explicitly), dropping an earlier multi-provider-router and non-Claude
  specialist-subagent experiment that had not worked out in practice; a live UAT deployment
  made an active near-term priority rather than a later item. See the
  decision log, 2026-09-15.

**P0 implementation is well underway** — dozens of pull requests have merged covering the
CI gate matrix, the permissions/policy registry, the deployment skeleton, and a substantial
part of the `organization()` plugin retrofit. This file does not enumerate them individually
— that is exactly the kind of live count that goes stale here; `status.md` and
`gh pr list --state merged` are the live record.

### Added

- **Stage P1 core work management & canonical `/agent` workspace (#859, #860, #861, #862).**
  - Unified `/agent` navigation: home workspace overview (`/agent`), personal notification inbox (`/agent/inbox`), personal cross-project assigned work items (`/agent/my-work`), and global search (`/agent/search`).
  - Project overview (`/agent/projects/{key}`) and project work surface (`/agent/projects/{key}/work`) supporting List, Board (with full URL filter support `VW-1`), and Table (`VW-19`–`VW-24` with column visibility, sorting, and server-synced `layout.<projectId>` preference `VW-2`).
  - Streamed CSV work-item export (`POST /api/work-items/export`, `VW-23`) with a 10,000-row cap (`422 export_limit_exceeded`), 30-second query timeout, and per-user rate limit (5 exports/minute).
  - Addressable work-item side pane (`?item={key}`, `VW-4`), full bulk action toolbar (assign, state transition, priority, labels, archive, and delete via `VW-3` / `WI-24`), and canonical project backlog ranking view (`/agent/projects/{key}/backlog`, `WI-11`–`WI-12`).
  - Canonical profile settings (`/agent/settings/profile`, `/agent/settings/profile/appearance`), workspace settings (`/agent/settings/general`, `members`, `labels`, `saved-views`, `danger`), and project settings (`/agent/projects/{key}/settings/general`, `statuses`, `labels`, `danger`) with slug/key-confirmed pending-action deletion guards.
  - Automated backup and restore scripts (`scripts/backup.sh` and `scripts/restore.sh`) covering PostgreSQL custom dumps (`pg_dump -Fc` + `pg_restore --list`), `taskdesk_taskdesk-data` attachment volume archives, SHA-256 verification, and 6-step application restore.

### Security

- **Stage P0/P1 tenancy, reach, and deletion hardening (#857, #858).**
  - Enforced API-key project role clamp (`#724`) so project-scoped API keys cannot exceed their bound project role.
  - Enforced `project:create` capability gate on project creation (`#708`).
  - Enforced workspace and project soft-delete reach guards across one-hop child routes (`#205`, `#731`), returning `404` on soft-deleted parent projects while preserving data for the 30-day restore window.
  - Added immutable audit trail entries on work-item comment creation, update, and deletion (`#682`).
  - Enforced unauthenticated `404` concealment across customer portal API routes (`#683`).

### Fixed

- **Installer re-run (#623, `f4f6b011`, merged 2026-10-10, not yet in a release).** A
  first production install writes `TASKDESK_FILES_HOST=files.<domain>` into `.env`. On the
  next run of `install.sh`, `2.0.0-alpha.3` checked that name in DNS and stopped with "DNS
  name files.<domain> does not resolve", even when the S3 profile was not in use. The
  installer now checks the files host only with `--profile s3` or an explicit
  `--files-host`. Nothing was changed when the old behaviour stopped; it failed safe. The
  published installer hash changed to `ab4e319e…`. The same change corrects the documented
  `/api/public/health/live` response (`{"status":"ok"}`) and adds a runbook note about
  re-signing in after the cookie rename. Evidence:
  `p0-installer-proof-4-20261010T115535Z` (re-run and S3 cases pass; see the
  P0 stage review).

## Related

- [Status](docs/status.md) · [Roadmap](docs/roadmap.md)
- [CI gates](docs/technical/ci-gates.md) · [Design and decisions](docs/technical/design-and-decisions.md)
