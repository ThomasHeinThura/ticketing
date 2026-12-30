# Handover — 12 November 2026 (Codex → Claude, fleet in Orca)

**Current (30 Dec 2026).** **`v2.2.1` is released and live on Local SIT, Technexus UAT, and Production** from `087138a5b` (`#1568`, `CI - fast` `52641290873` passed, Release run `52643008477`, published `2026-12-30T00:15:48Z`, signed multi-arch digest `ghcr.io/thomasheinthura/taskdesk@sha256:e7ea7c4fd10d1d82093427f0abd824199b983f8fca9dffbc776325399ec81b27`, `migrations=271`, zero new schema migrations, `cosign verify --annotations tag=v2.2.1` and `gh attestation verify` passed; 6 code PRs: `#1549`, `#1563`–`#1567` plus `#1568`; see [status](status.md)). Local SIT passed `88/88` smoke, `9/9` journeys, `138/138` permissions (`2` instance-admin journeys `NOT RUN`), `67/67` browser/Axe, and scrolled-in-view `SUP-7` Axe checks (`taskdesk:v221-sit3`, `feaf3baae`). Technexus UAT (signed `v2.2.1@sha256:e7ea7c4fd10d1d82093427f0abd824199b983f8fca9dffbc776325399ec81b27`) passed verified backup (`SHA256SUMS` `4/4` `OK`, `1,790` TOC lines), exact count parity (`87/9/74/2720/5`, `migrations=271`), `125/125` smoke, `39/39` browser/Axe/isolation checks (`0` serious/critical Axe violations on `SUP` and `OPS` timelines), and `0` errors in post-upgrade container logs (`2,256` lines). Production upgraded from signed `v2.2.0` (`migrations=271`, zero schema migrations) after a fresh verified maintenance backup, verified off-server copy (`SHA256SUMS` `4/4` `OK` on-server and off-server), and isolated restored-copy rehearsal (`restore_ok=true`, `migrate_rc=0`, exact count parity; disposable containers and network removed), passing signature verification, matching image digest, exact core-table parity, `notify.email` enabled and `feature.security_confirmation` unoverridden (default-on locked behavior), `HTTP/2 200` with HSTS + enforced nonce-based CSP + `nosniff`/`DENY`/`strict-origin-when-cross-origin` on both origins, portal isolation (`404`/`404`) and unauthenticated agent refusal (`401`), read-only Chromium checks `8/8` (`0` console/page/`5xx` errors, `0` horizontal overflow), and post-upgrade logs with `0` HTTP `5xx`, `0` deadlocks, `0` unhandled errors, `0` `EENVELOPE`, and `0` duplicate-module warnings.

**Previous baseline (29 Dec 2026).** **`v2.2.0` is released and live on Local SIT, Technexus UAT, and Production** from `79cc10b54` (Release run `52342546809`, signed multi-arch digest `ghcr.io/thomasheinthura/taskdesk@sha256:1c43e7dc5174a2435c92249292fcd82754cb8f232242c7e0a864c78712434a51`, `migrations=271`, `cosign verify` and `gh attestation verify` passed). Local SIT passed backup, migration `270 → 271`, `release-smoke.mjs` `88/88`, and Chromium checks (`taskdesk:v22-sit`, `777699d37`). Technexus UAT passed backup, upgrade, exact count parity, `release-smoke.mjs` `125/125`, and Chromium/isolation checks `21/21`. Production upgraded from signed `v2.1.1` (`migrations=269`) after a fresh verified maintenance backup, verified off-server copy, and isolated restored-copy migration rehearsal (`269 → 271`), passing exact count parity, migration `0270` verification, header/isolation checks, read-only Chromium checks `8/8`, and a clean post-upgrade log scan (see [status](status.md)). All eleven `v2.2.0` PRs are merged (`#1543`–`#1548`, `#1550`, `#1552`, `#1553`, `#1554`, `#1560` superseding `#1555`–`#1559`).

**Previous baseline (25 Dec 2026).** **`v2.1.1` released and deployed** from `f75162823` (Release run `51815267508`, signed multi-arch digest `sha256:bd091a416dab50810df54538402648cc6b23f915569121f1f5493833747e2c3d`, `cosign verify` and `gh attestation verify` passed). It is a zero-migration hotfix on top of `v2.1.0` (`4477151d1`, Release run `51800159924`, signed multi-arch digest `sha256:d1fe081c4046072749d4c87194aef1531da72b4b1208ccb80370f6cd2339d95d`, `migrations=269`) containing:

| PR | Branch | Change |
| --- | --- | --- |
| `#1542` (`f75162823`) | `fix/entra-sso-step-up-iat-window` | Accept Microsoft Entra ID backdated `iat` (`-6 min` window) and stale `auth_time` fallback on `prompt=select_account` SSO step-up while keeping strict `auth_time` checks for legacy proofs |
| `#1538` (`c556ec585`) | `fix/v2.1.0-decision-changes` | Calendars without SLA, private milestones, a working import switch, public replies on shared tickets, no signature bypass, the inbox speed test, and corrected documents |
| `#1539` (`e80def0fc`) | `fix/step-up-default-on` | Identity confirmation on and locked by default, with a protected switch (migration `0268`) |
| `#1540` (`4477151d1`) | `fix/mcp-invite-approval` | A person approves before an AI assistant adds or invites anyone |

Verification completed for `v2.1.1` (see [status](status.md) for details):
- **Technexus UAT:** Signed `v2.1.1` (`migrations=269`), `release-smoke.mjs` `125/125`, browser/security/isolation checks `26/26` (plus live Microsoft Entra ID and SMTP sign-in verified on `v2.1.0`).
- **Production:** Upgraded from signed `v2.1.0` to signed `v2.1.1` (`migrations=269`) after a verified maintenance backup and verified off-server copy (`SHA256SUMS` passed on-server and off-server); exact count parity confirmed and read-only HTTP/security-header/Chromium checks passed `17/17`.

The `v2.1.0` feature PRs merged earlier are:
- PR 1 `#1530` (`266a09196`): P0 email notification parity and audited backlog fence; import `finish` lifecycle and date validation; HTTP attribution split; WebSocket reconnect and limit fixes; CSP diagnostics; and God Mode Health 6 anomaly detectors with loop-free structured alerting.
- PR 2 `#1531` (`92b691c99`): canonical four-shell single-scroll-owner contract, `<Table>` scroll cues and `SplitView`, layout AST gates (`L1–L4, L6–L7`), geometry suite, and G8 visual refresh.
- PR 3 `#1532` (`0d7c12f3a`): timezone-aware overdue rules (`00:00` next day in `instance_setting.timezone`, DST-safe), additive `GET /api/config` `timezone`, cancelled-aware project lifecycle progress and status, and due-date picker alignment.
- PR 5 `#1533` (`d170c2dba`): invitation, member, and organisation audit actor fix; Remote OAuth MCP-only `sessionOnly` lift on six approved endpoints; 25 Wave 3 MCP tools (Service Calendars, SLA Policies excluding delete, Teams, Labels/Organisations lookup, Consent Catalog `v8`); and migration `0267`.
- PR 4 `#1534` (`f2c810b0c`): grouped Settings/God Mode navigation, global Settings Search (`/` and `Cmd+K` across 52/52 pages plus `check-settings-index`), Account Notifications canonical cleanup, Team/Members/Invitations overhaul, and `L5` silent-empty checker.
- PR 6 `#1535` (`5fc2aaabb`): Inbox Read tab, mark-unread, Clear read, `SplitView` preview, Legal Hold searchable picker, Projects grid/table toggle, All Tasks with bounded realtime invalidation, zero-CLS Reports index, Overview KPI borders, and Portal `PageHeader` consistency.

- PR 7 `#1536` (`839efbb3d`): the Project Timeline redesign with workflow-state bars, milestone row, and URL `scale`; a bounded, reach-filtered Workspace Timeline API and lazy UI with cursor pagination, swim-lanes, milestones, and `feature.timeline` gating; this documentation sync; and the read-only data report at `apps/api/scripts/report-v2-1-data.ts`.

The data report lists import runs left `running` and work items whose start is after their due date; it never writes, and corrections go through the audited APIs. Any Production database write requires a separate dry-run report and Thomas's explicit approval.

## History (older notes; the current note above wins where they differ)

> **10 Dec 2026:** `#1425`, `#1426`, `#1427`, `#1428`, and `#1429` are merged to `main`; `#1428` (`sha256:4546d29ce44c343555fc767e6a0548833feec8f20688c34eb83001e49dc0515f`) is deployed and verified across Local SIT and UAT. On UAT, Thomas verified SMTP email, Entra SSO (new invites + existing-account security linking), signed off on all agent and portal screens, and verified zero-config OAuth MCP live across **ChatGPT**, **Perplexity**, and **Antigravity** (`9` workspaces, `72` projects, `2,717` tickets). `pnpm audit --prod` reports `0` known vulnerabilities; ready to tag **`v2.0.0-rc.1`** pre-release for the internal BIM production pre-release run (`#626` remains open for GA rehearsal gates). Current state is in [status](status.md), and the ordered backlog is in [roadmap](roadmap.md).

> **29 Nov 2026:** release `ace9d82dc` runs on SIT 1, SIT 2 and UAT: work-item reminders (#1311, closes #1294), portal sharing (#1312), organisation suspend and settings (#1313) and MCP OAuth core (#1314, off by default). #1315 (portal project tabs) and #1316 (`organisation:manage`) are in the merge queue; only #626 is open. Current state is in [status](status.md), the ordered backlog in [roadmap](roadmap.md).

> **26 Nov:** the hardening batch (#1244–#1262) is merged; local SIT, a fresh-install SIT 2 and UAT run the same signed release and pass the release suite; current state and open items are in [status](status.md).

> **29 Nov:** SIT 1, SIT 2 and UAT run `c3990d5e7` (#1295 to #1302: pre-beta audit fixes for access control, TOTP, mail flooding, idempotent replay, page list, invite refresh and the exact-key namespace allowlist). Full release suite passes on SIT 1; smoke passes 125/125 on SIT 2 and UAT. Work-item reminders (#1294) were the known beta gap then; #1311 closed it. Current state is in [status](status.md).

> **25 Nov:** local SIT and UAT run `62f067564` (train k #1239 plus #1240 and the #929 release suite #1241). Smoke passes 125/125 on both and `pnpm test:release` passes on SIT. Current state is in [status](status.md).

> **20 Nov (Thomas):** Claude coordinates again under [plan section 0](plan.md#0-plan-of-20-nov-thomas-approved-all-phases) and the AGENTS.md fleet rules (Sonnet-only Claude subagents; Codex Terra/Luna/Sol via Orca; up to six review rounds). No hourly report. #1195, #1196, #1197 and #1201 are merged; #1098 merged 12 Nov and #1089 closed 13 Nov. The 13 Nov worktree list below is history: 108 merged or closed-PR remote branches and 25 local ones were removed on 20 Nov. Older notes below may contradict this; this note wins.

> **16 Nov coordinator update:** Codex coordinates existing Orca Run `run_fcfd513c447f`; only Codex workers are dispatched. The verified catalog supports `gpt-6.1-terra` for routine work and `gpt-6-sol` with High reasoning for independent risky review. Claude, Gemini and Antigravity are unavailable and their historical sessions are not resumed. Existing hourly reporting remains enabled. Thomas approved the 11-line #910 viewer-header readiness fix and its next matrix run; that run passed 42 cells/102 scenarios, with final independent review, hosted CI and signed acceptance still pending. #1197 is ready for review at `e4d2a31a4` with fresh required CI running.

> **16 Nov continuation:** #1194 and #1196 are merged; canonical Local SIT now runs signed `08575e865` after verified backup/full isolated restore and passes 125/125 smoke plus both HTTPS readiness probes. Stage 3A is active: #1195 (#910) is an unmerged candidate; #1196 (#901) merged as `08575e865`, deployed and accepted on signed Local SIT with 42/42 role/width/theme cells; #901 is closed; #903 is being integrated. The latest evidence and open gates are in [status](status.md). Thomas requires the exact team name for #901, and scopes #899/#900 to persisted settings while exempting browser-only appearance. There are 63 open historical issues; Technexus remains deferred while Azure is unavailable. The prior Antigravity session is read-only historical context.

> **16 Nov update (Thomas):** Argon coordinates the Orca fleet under `AGENTS.md` using Codex `gpt-6.1-terra` and `gpt-6.1-sol --effort high` and Claude Sonnet/Opus for implementation, audits, and independent high-risk reviews, with standing approval to merge reviewed green PRs, close resolved/superseded PRs and issues, and remove clean merged worktrees. All Pre-UAT streams (`A`–`H`, `P-1`–`P-32`: Trains 1–9, `#1173`, `#1174`, Batch 1 `#1187`, Batch 2 `#1189`), Pre-UAT Decision A (`#1190`, `79f79762c`), After-UAT Batch 1 (`#1191`, `10bf9bfbfb0`), After-UAT Batch 2 (`#1192`, `721fa828b`), and Stage 2 Batch 3 (`#1193`, `10ff3b50e`, closing `#988`, `#916`, `#915`, `#675`) are merged to `main`, with Local SIT running the cosign-verified `#1193` image `ghcr.io/thomasheinthura/taskdesk@sha256:3a984ded174457bc531a3056acf449d2e6601d7e1dbd50ea2243511577355364` (`sha-10ff3b50e`; `/api/public/health/ready` `200` on both hosts, `0` leftover containers; multi-role `/browser` verification ran on `#1190` + `#1191`). Stage 1 (`L-01`) closed **23** verified historical issues plus **4** in Batch 3 (`66` open historical issues pre-Batch 4), and **Stage 2 Batch 4 (`fix/after-uat-stage-2-batch-4`)** lands `#680` (Request-type editor labelled Default project `Select`), `#681` (Staff submission detail `workItem: { key, title }` on reload), and `H-4` clean archive of historical `docs/report/*` → `docs/archive/reports/` (`64` open historical issues remaining across Stages 3A–4C once Batch 4 merges). Technexus UAT deploy awaits Azure resumption (~3 days from 15 Nov, Action C).


## Who works on version 2

From 12 Nov Thomas hands version 2 to **Claude as coordinator of the agent fleet in Orca**. Each work stream in the [plan](plan.md) is an Orca worker in an existing worktree; no new worktrees are created and a worktree is closed once its work is merged. Implementers run on Claude Sonnet, or Codex (Terra, Luna) and Gemini when their limits allow; every PR gets an independent high-tier review (Claude Opus or Codex Sol) by a model that did not write the code; no Fable subagents. Thomas gave standing approval on 12 Nov to merge reviewed, green PRs and to deploy to the UAT host. He gets a status report in chat every hour, starting "Hey Thomas", failures first. Only the coordinator edits status, roadmap, handover and the plan, and only the coordinator merges. Codex and Gemini workers are used only if Thomas asks.

## Goal

**Finish UAT by Monday 23 November 2026** under the [plan](plan.md). "Finished" (Thomas, 12 Nov) means: every planned fix and feature merged and reviewed, the latest signed image clean-installed on local SIT and the UAT host, and the agents' own review on that build showing no high or medium defect. Only then does Thomas review; do not ask him to review while fixes are in flight. Credentials never enter docs, logs or PRs.

## Decisions of 12 Nov (Thomas)

> The merge approvals and the environment wipe below were one-time and have ended.

Full list with effects in [plan](plan.md) section 2. In short:

- **Workspaces.** Only the super admin (instance admin) creates workspaces. Final.
- **Sign-in.** Agent app and customer portal are invitation-only, with God Mode on/off switches (default off). This reverses A-15 (open sign-up).
- **Invitations.** The inviter chooses the role.
- **Projects.** Projects and managed services are visible only to invited members, staff and customers alike; each customer person sees only their own projects. Workspace admin and manager see all projects and can add themselves.
- **Journeys.** Jira and Plane for projects, Jira Service Management for ticketing; the look stays Kaneo and must feel premium.
- **In UAT scope.** Password recovery by email through Amazon SES, enforced CSP, dependency fixes, A8-8 seed data.
- **G11.** Frozen: report-only, no work. #1091, #1106 and #1114 are parked.
- **Environments.** Wipe and clean-install both local SIT and the UAT host after a verified backup. The data there is not real.
- **Merges approved.** #1090, #1093, #1101, #1113, A8-3, #1086, in that order.
- **Portal wording.** "Requester" and "Raised by" for staff-raised cases.
- **Email setup.** God Mode gets an Amazon SES setup screen with a Test button.
- **Invitation links.** The inviter can copy an invitation link at any time while it is valid and send it by hand. This rewrites CP-23.
- **Teams.** A team that owns a project gives its members access to it; nobody can add themselves to a team.

Open questions and their defaults are in [plan](plan.md) section 10.

## Audit of 12 Nov

[Report](archive/reports/project-audit-2026-11-12.md). Main findings: fixes written but unmerged (19 open PRs); effort had drifted to release tooling and G11; no written finish line; most browser tests use a fake server; screens wait for the server before they move; no shared page frame. Security: with open sign-up, any account could create a workspace and reach every customer organisation. Until plan items B-1, B-2 and B-7 ship, every install sets `DISABLE_REGISTRATION`, `DISABLE_PASSWORD_REGISTRATION` and `DISABLE_WORKSPACE_CREATION` to `true`.

## Reference comparison of 12 Nov

[Report](archive/reports/reference-comparison-2026-11-12.md): TaskDesk against Plane, Kaneo, Jira, Jira Service Management, OpenProject and ticketing products on features, access, workflow and design. Outcome: keep the breadth, follow the shared pattern (private invite-only projects, customers see their own requests, reply and internal note separate), and do not build public projects, anonymous roles or Jira-style schemes. Items it added are in the [plan](plan.md) section 11.

## Checkout and worktrees

- **Cleanup done 14 Dec 2026:** Only the primary `main` checkout and the active Orca workspace remain (`git worktree list`). Removed the 4 merged Nov 27 `.claude/worktrees` (`~6.3 GB`), `260` abandoned `~/.codex/worktrees` entries, `~2.4 GB` of scratch artifacts in `~/.taskdesk` (while keeping all credentials, backups, and Plane exports), `/tmp` and `/var/folders` temp directories, `~/.cache/taskdesk-runtimes`, `~/.gemini/tmp/ticketing-v2`, and `1,012` stale `refs/remotes/pr/*`, `refs/agents/*`, `refs/codex/*`, `refs/review*`, and `refs/taskdesk/*` refs inside `.git`. The `13` unmerged Oct/Nov branches, `preserve/settings-history-2026-11-20` tag, and `8` stashes were archived offline under `archive/git-cleanup-2026-12-14` before removal. The 12 Nov worktree list below is historical.

- **Cleanup done 12 Nov (Thomas: "delete what is safe and completely finished").** 21 Orca worktrees were removed after a second check that each was clean and fully pushed; their merged local branches went with them. Disk use under the Orca workspaces fell from 47 GB to 30 GB. Two untracked report copies that were byte-identical to `main` were deleted.
- **Kept on purpose:**
  - 10 worktrees of open PRs (#1098, #1101, #1104, #1105, #1108, #1109, #1112, #1113, #1114, #1115).
  - 13 worktrees with uncommitted or unpushed work: `a8-3-settings-access` (3 unpushed commits, plan item A-5), `d15-signed-sit-browser` (2), `seed-bootstrap-integration` (3), `bootstrap-verified-totp-clean`, `bootstrap-verified-totp-final`, `candidate-copy-transform`, `g11-entry-closure-next`, `g11-terminology-churn`, `g11-toast-experiment`, `reports-permission-loading`, `s3-disposable-approvals-fixture`, `seed-private-identity-map`, `browser-audit-canary`. Look at each diff before deciding.
  - `.taskdesk-claude-v2` (holds a private `.env` and local deploy settings) and `release-1103-operator` (an open terminal).
- **Main checkout.** The coordinator's lane, on a branch cut from `main`. Thomas's original 8 Nov files and the old `privatebrowser-*.mjs` scripts were deleted on 12 Nov with his approval. It still carries three items of unknown origin that are never staged: a modified `tests/e2e/helpers/mfa-csrf-app-fixture.ts` and the untracked `scripts/sit/full-browser-audit.mjs` and `tests/api/mfa-csrf-disposable-safety.test.ts`.
- **Docker Desktop was not running on 12 Nov**, so local SIT was down. Browser checks, integration tests on this machine and the clean install need it started.
- **Rule from now:** no worktree without a PR or a push; remove worktrees with `orca worktree rm`, never by hand.

## State on 11 Nov (before the re-plan)

- **11 Nov A8-10:** #1111 merged as `fc8b5d657382be72146540c64974a9f64ed610e8`; release run 42967095869 passed build, scan, SBOM, sign and publish. Signed index `sha256:e29e9265845cd3e79e3b5b411dad8a680ac70399908f5d8f0b51979301469aeb` passed independent provenance and cosign checks. The sanitized 8 Nov reports and local tooling fixes are historical documentation evidence, not a completed live browser audit. No SIT or Technexus deployment followed this docs merge.
- **11 Nov release tooling:** Thomas approved and merged #1094 (docs) and #1107 (signed PR-candidate issuance workflow). Both release runs passed build, scan, SBOM and signing. The workflow has not been dispatched. Draft #1108's offline volume selector passed every required CI check on `aead2faa`; report-only G11 missed work-list LCP, assignment paint and 200-task board render. Stacked draft #1109 passed 16 offline tests and one local-Docker event-fence test; all 22 reported non-G11 hosted checks passed and report-only G11 failed. Its exact owned fixture container and host lock were removed. A trusted candidate copy/install/return adapter and branch-candidate browser acceptance are still absent; neither draft is merge-ready.
- **10 Nov release:** #1103 merged as `b44125e97500fdd87eb07832411a84b10f1e60f7`. Release run 42770335074 passed build, scan, SBOM, sign and publish; signed index `sha256:223bd9969611370939a0b8bf4b5fcbfd575a39390a40ff98cf76508e22e6e5bc` is now the canonical local SIT application image. #1092's signed SIT-target upgrade and rollback helper shipped on 9 Nov.
- **Local SIT:** the existing data remains in place; a quiesced backup and isolated restore were verified before the signed upgrades. The current image is healthy, both HTTPS origins passed certificate-verified readiness, and six-account smoke passed 65/65. D11 passed its signed-SIT phone browser matrix. D14 passed 52 bounded checks, but a populated two-project customer fixture is absent. D15's live-reach download code passed isolated filesystem/S3 tests and disposable browser checks; signed-SIT download and live S3 acceptance remain open. This is an upgrade, not the requested clean reinstall.
- **Technexus UAT:** the last recorded image is signed `1f9d94910`; its current live digest was not rechecked in this checkpoint. No UAT app/data reset or deploy has occurred in this work. A 10 Nov private preflight backup passed file checks and an isolated database restore with matching core counts. Take and verify a fresh quiesced backup immediately before replacement; the preflight copy is not the cutover snapshot.
- **Clean cutover blocker:** main completes first-user setup before verified TOTP, contrary to the retained bootstrap contract. Draft #1098 addresses this; independent Sol review, focused browser checks and all non-G11 CI checks passed, but it remains unmerged. Draft #1089 supplies the clean demo seed and also remains unmerged. The private identity mapping is still incomplete. Do not reset either environment until the needed fixes are merged with Thomas's approval and a signed release is available; the clean path does not use #1089's existing-data rewrite.
- **Drafts:** #1091 head `1054adfaa` passed its required checks; report-only G11 still missed work-list LCP at 2604.6 ms after retry against the 2500 ms budget. Assignment paint passed at 54.9 ms; a safe entry-bundle reduction has not yet been demonstrated. #1093's non-G11 checks pass, but real Reports-builder browser evidence remains open. A8-4 source corrections are under independent review. The full 154-row audit is open. The offline browser policy blocks every request; after three failing attestation review rounds, a storage-alias high and migration-image medium remain, so the browser canary is paused for Thomas's direction.
- **Portal decision pending:** staff-raised cases show an ambiguous "Created by" value under the retained requester contract. Thomas has been asked to choose the presentation correction. The mobile Projects scroll cue is also open.

## Historical context

- **5 Nov release:** `e08c7063ae9a384252066407193662bca8740c24` is accepted on local SIT and Technexus, with signed index `sha256:d34875df206d7c0b3acad20d8ee37911e740fc093df077aa120f4d776c931989`. Release run 41989194302 passed both jobs; source provenance and cosign signature were verified. Release-path fixes #1055 and #1057 shipped; #1056 is closed. This does not complete fresh-customer installation acceptance.
- **Local SIT:** 68/68 smoke checks passed across six roles and both HTTPS hosts; journal 217 and eight attachment hashes were verified. The quiesced backup contained 184 tables and 48,279 rows. A new QA workspace, project and lead/viewer accounts were created through product APIs; the original four credential entries were preserved and setup did not change existing workspace/project grants. A private operator hit a name-shadowing `TypeError` after the signed helper verified the new app, leaving the lock held. Independent read-only acceptance verified the same candidate, backup, HBA, configuration and counts before unlock; no second migration or restore ran. Superseded legacy local deployments remain stopped with their volumes preserved.
- **Technexus:** the quiesced backup contained 184 tables, 69,976 rows and four files. Initial post-deploy counts were identical. The new image is healthy; normal macOS TLS checks on both hosts passed before and after smoke. Signed-in smoke was 108/110, with two expected empty-workspace instance-admin misses and all 54 browser checks passing; the lock was released.
- **Queued fixes:** #1046–#1048, #1050–#1052 are merged and released. #1053 was split into #1063, #1064 and #1066 (merged); #1054 was replaced by #1065 (merged); #1049 is closed.
- **Storage:** filesystem is active. SeaweedFS is approved as a provider; the S3 configuration draft (#1064, #1066) is saved inactive and no bytes have been cut over.
- **Audit scope:** 30 Technexus owner desktop-dark rows were reviewed observationally and 24 screenshots independently inspected: 17 observations, four redirects, two design observations, one runtime observation and six fixture blocks. Focused security checks resolved the observed 403 as expected and isolated the Inbox result to a Chrome focus boundary; neither confirmed a medium bug. Open findings: agent not-found heading/recovery (#1059), keyboard-clear focus (#1060) and mobile Calendar toolbar overflow (#1061). The latter two predate #1046. The 154-row route inventory is statically reconciled, not fully browser-verified; calendar source checks do not complete it.
- **Dependencies:** the audit reports three advisories, comprising one low and three moderate instances, with no high or critical findings. Production low `deepmerge` remains recorded as accepted under #909 (no upstream fix; unreachable in runtime paths), and development tooling overrides (`F-8`, Decision 7: `glob`/`minimatch`) merged in #1166.
- UAT items U-1 to U-15 in the [roadmap](roadmap.md) are done and live:
  - Overview tab;
  - portal redesign: dashboard, cases, Projects and Project Details, Announcements;
  - staff-raised tickets with the Requester field;
  - signed portal file links, both ways;
  - Documents register and Pages;
  - reports that fit their frame;
  - the Kaneo pass;
  - the triage panel;
  - managed services;
  - God Mode sign-in methods;
  - speed fixes.
- **3 Nov re-audit.** A full browser re-audit across six lenses confirmed 64 findings; each was reproduced by an independent skeptic. All highs and mediums are fixed in #1033–#1043. The lows are listed below.
- **Speed.** Technexus board/list request: handler 35–45 ms with SLA at 15–19 ms (Server-Timing), down from 1.2–4.1 s (#1034).
- **Release workflow.** It broke upstream on 4 Nov: Trivy's install script changed. #1044 pins the Trivy install to the v0.73.0 tarball with a verified SHA-256, approved by Thomas. If Trivy needs a version bump later, update `TRIVY_VERSION` and `TRIVY_SHA256` together.

## Thomas's decisions since 31 Oct

All are recorded in [design-and-decisions](technical/design-and-decisions.md).
- **Portal ownership.** A customer organisation owns the portal. Status is per engagement. Staff-raised tickets appear in the portal.
- **Pages and Documents.** Pages are staff-only. Documents is the register of links. A Page link stays staff-only for UAT; a portal page view comes after UAT.
- **Portal files.** They use person-bound signed links, both ways. Submission downloads are person-bound too (#1033).
- **Requester field.** Callers with `work_item:update` can set it, only to a customer of the project's organisation. Every change is audited.
- **Workspace reach.** Leads, managers and custom roles get exactly the reach their role row grants (#1035, #1042).
- **Managed-service create.** It asks for a service calendar when none resolves (#1041).
- **Documents edits.** Documents entries have a PATCH edit route (#1029).

## Release and cutover chain (history, November 2026)

> **Not current permission.** The approvals below were for the November UAT reset and have ended. For any deployment or data reset, get Thomas's approval for that action and follow [AGENTS.md](../AGENTS.md) and [operations](technical/operations-and-distribution.md).

1. Merge to `main` → `release.yml` builds, Trivy-scans (HIGH/CRITICAL with a fix block publication), generates SBOMs, signs and publishes. Verify with `gh attestation verify oci://ghcr.io/thomasheinthura/taskdesk@<digest> --owner ThomasHeinThura --signer-workflow ThomasHeinThura/ticketing/.github/workflows/release.yml`.
2. **Local SIT upgrade:** use only `deploy/compose.testing.yml`. Set `SIT_COMPOSE_ENV` and `SIT_PRIVATE_DIR` to the private canonical configuration, with `SIT_IMAGE` pinned to the verified release digest and `TASKDESK_IMAGE_TAG` set to its signed release tag. `scripts/deploy.sh local` verifies both the release attestation and cosign signature, requires the initialized canonical database/cache and copied attachment volume, runs migrations, starts the application/proxy and probes readiness; it never imports data or seeds accounts. Run `node scripts/sit/release-smoke.mjs` afterwards. For a clean install, bootstrap and seed on fresh volumes after the separate auth fix is qualified. Preserve the old backup and volumes until acceptance.
3. **Technexus:** Thomas has authorized the clean SIT/UAT replacement after verified backups and confirmed there are no active testers. For the cutover, take a fresh quiesced database, file and private-config backup; verify hashes, counts and a full isolated restore. Record the running digest and its signed release tag. Preserve the host's modified SIT Compose overlay and compare its effective configuration before migration. Stage the verified files directly: `install.sh --env production` would run the production overlay and is not a staging step for this host. Use the signed release helper with `upgrade --target sit` and keep `rollback <digest> <signed-tag> --target sit` ready. Verify health, HTTPS, separate sessions, signed-in smoke and browser journeys on both hosts. Later merges and Technexus deploys need their own approval under AGENTS.md.
4. Any failure stops the cutover. Re-pin the previous verified digest through the matching target and preserve the new diagnostics. If schema incompatibility prevents image rollback, restore the verified backup under the recovery runbook.

## Open after UAT (ordered)

- **Re-audit lows.** Each fix PR (#1033–#1043) lists its remaining low findings under "How it was checked". Known ones:
  - Submission form-field uploads still use the generic signed PUT: bound to key and size, not to a person.
  - #1103 replaced newly issued S3 bucket download links with API-mediated live reach checks for both drivers. Previously issued bucket URLs retain their original five-minute expiry; signed-SIT download and live S3 acceptance remain open.
  - Between `md` and `lg`, the collapsed calendar search does not tell screen readers that a search is active; the current fix is under CI review.
- **Product follow-ups.**
  - Portal read-only Page view.
  - Upload files as Documents entries.
  - Email provider (none for UAT; testers use seeded passwords).
  - Technexus self-registration is open during UAT (A-15, accepted by Thomas).
- **7 Nov follow-ups.** The portal download `Range` length was corrected by #1103 and `#1059–#1061` are closed (`#1145`/`#1162`); Members `q` filter from person search and agent inbox duplicate request check remain in backlog.
- **Earlier backlog.** God Mode completeness (A-29–A-34), the rest of L-04, L-05, L-02, L-06, L-07 and L-11. The October drafts #918–#920 were closed on 6 Nov (branches kept).
- **Known flaky tests.**
  - Watch `project-managed-service-persisted` (URL timing) and the API reach-guard hook timeouts under heavy load; rerun before treating either as a regression.
  - Under load, a few web unit files (API-key dialog, role capabilities, command palette, quiet hours) time out and pass alone.
  - Seen once each on 7 Nov and passed on rerun: `src/lib/i18n/index.group.test.ts` ("does nothing special outside the work list") and the `service-calendar` keyboard e2e.

## Working notes

- **Orca child worktrees (Thomas, 9 Nov).** The current coordinator uses separate Orca child worktrees for disjoint PRs. Keep one owner per file, inspect dirty files before staging, and leave subagents' commits, pushes and merges to the coordinator. The 4 Nov no-worktree instruction is superseded for this work.
- **G8.** Regenerate baselines from the CI `playwright-visual` artifact, `<name>-actual.png` → `apps/web/e2e/visual.spec.ts-snapshots/<name>-linux.png`. Look at every image first. `check:visual-scope` allows only `toBeVisible` assertions with literal values.
- **Merge conflicts.** In `i18n/*.json`, merge three-way and keep both sides' keys. For `i18n/schema.json`, `pairs.json` and `openapi.json`, take main's copy and regenerate it (`pnpm i18n:schema`, `node scripts/ci/refresh-contrast-manifest.mjs --write` + biome format, `pnpm openapi:write`).
- **check:env.** It rejects test-only environment reads; write evidence screenshots with `test.info().outputPath`.
- **Workflow edits.** They need Thomas's approval (AGENTS.md).

## Never

- Touch the live native PostgreSQL `taskdesk_browser_journey_1022_test` on 62870.
- Weaken, skip or exempt a check, or change budgets, thresholds or calibration. G11 stays report-only.
- Write hosts, keys, credentials, cookies or database URLs into docs, logs or PRs.
- Remove a container except by exact id; never prune.
- Replace SIT/UAT data only with Thomas's approval for that specific reset, after a fresh verified backup and isolated restore. Preserve the old stack and its recovery copy; never use #1089's existing-data rewrite as an implicit part of this reset.
