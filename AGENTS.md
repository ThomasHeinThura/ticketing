# Working on TaskDesk

This file is the only rulebook for every coding agent (Codex, Gemini, Claude). Read it, then [docs/handover.md](docs/handover.md) for the current state and [docs/roadmap.md](docs/roadmap.md) for the ordered backlog. Thomas's current instructions take precedence. `archive/` is read-only history, not policy.

## Working model (Thomas, 28 Oct 2026)

Phases ended after P6. All P0–P6 features are implemented, independently AI-reviewed and accepted by Thomas. From now on work is **one linear backlog** of fixes, bugs and features in [roadmap](docs/roadmap.md), done in order, one pull request per coherent change, each released on merge.

1. **Pick** the top unblocked backlog item. Read its requirement rows, the related contracts in `docs/technical/`, the open GitHub issue and the current code before changing anything.
2. **Audit first.** Confirm the problem in code and in the running app. Decide what is right and wrong yourself (see "Your authority"); record the reason in the PR.
3. **Build** a complete, visible, integrated slice: API + UI + persistence + permissions + i18n + tests. No half-wired UI, no mock data in the app.
4. **Test in the order below** (code → feature → design → browser). Fix and repeat until all pass.
5. **Open a PR** from a feature branch (`feat/…`, `fix/…`) with the template filled in, real check output and browser evidence. GitHub CI is a required gate again: all required checks must be green; never weaken, skip or exempt a gate.
6. **Review.** Follow the review route and round limits in "Fleet rules". High-risk changes (auth, permissions, tenant isolation, migrations, money/time data, security headers, import, deletion, MCP/API keys, performance budgets) need an independent high-tier review by a model that did not write the code, given a neutral packet (requirement, diff, test output, browser evidence).
7. **Merge only with Thomas's approval**, then the release workflow builds, scans, signs and publishes the image. Update [status](docs/status.md), the backlog row and the report, close the issue with evidence.

Never call an item done without tests, browser evidence and green CI. Blocked items are reported as blocked, never marked done.

## Your authority

The assigned worker fixes bugs, adjusts implementation, corrects stale docs and chooses designs on its own judgment, guided by the product rules below, the contracts in `docs/technical/` and recorded decisions in [design-and-decisions](docs/technical/design-and-decisions.md). When a recorded decision or contract looks wrong, explain why in the PR and fix the code if the contract allows it; if the fix needs the contract itself to change, ask.

**Ask Thomas first** (and wait) before:
- adding any dependency — except official `@tiptap/*` extensions for the Pages/markdown editor, which are pre-approved and must be logged in `THIRD-PARTY-NOTICES.md`;
- changing performance budgets, thresholds, calibration, the security model, permission semantics, tenant isolation, or a retained contract;
- merging to `main`, deploying to Technexus, or any production action;
- deleting or rewriting customer data, or anything irreversible.

## Models and roles (Thomas, 28 Oct; updated 25 Dec)

| Tier | Models | Use for |
| --- | --- | --- |
| Lead / High (Tier 3) | Antigravity Neon (`gemini-4-neon`; Devin `gemini-4-neon-high`), Claude Opus 5.6 (Devin `claude-opus-5-6-high`; Antigravity `claude-opus-5-5` fallback), Codex Sol (`gpt-6.2-sol`, `--effort high`; Devin `gpt-6-2-sol-high`) | Fleet coordination, planning, audits, architecture, risky changes, independent review |
| Middle (Tier 2) | Claude Sonnet 5.6 (Devin `claude-sonnet-5-6-medium` / `claude-sonnet-5-6-high`; Antigravity `claude-sonnet-5-5` fallback), Codex Terra (`gpt-6.1-terra`; Devin `gpt-6-1-terra-medium`) | Multi-file implementation, unclear bugs, tests, routine checks, low-risk reviews |
| Build (Tier 1) | Antigravity Helium (`gemini-helium`; Devin `gemini-helium-medium`), Luna (Codex `gpt-6-luna`; Devin `gpt-6-luna-medium`), DeepSeek V4.1 Flash (Devin `deepseek-v4-1-flash-1214-high`) | Single-slice implementation, tests, mechanical edits, doc sync, searches |

Every independent review must use a different model from both the implementer and the coordinator — never its own model.

A reviewer never reviews its own work. Subagents edit only explicitly disjoint paths, one owner per file ([agent-work](docs/agent-work.md)); they never commit, push, merge, deploy, add dependencies or delete data. A subagent's "passed" is evidence to inspect, not acceptance.

## Fleet rules (Thomas, 20 Nov 2026; updated 25 Dec 2026)

These override older fleet notes in docs and memory.

- **Coordination.** One lead model (Neon, Opus or Sol) coordinates the fleet.
- **Models.** Do not use any SWE model (`swe-*`): Thomas stopped them on 24 Dec because they are too slow. Claude CLI is removed; run Claude Sonnet 5.6 (`claude-sonnet-5-6-medium` / `claude-sonnet-5-6-high`) and Claude Opus 5.6 (`claude-opus-5-6-high`) through Devin (with Antigravity `claude-sonnet-5-5` / `claude-opus-5-5` as fallback). Verify exact model IDs with `orca agent models` or `devin models list` before starting a worker, and confirm the worker is live before reporting it as running. Follow `~/.agents/skills/thomas-build/references/model-tiers.md`. At most three heavy workers at a time.
- **Escalation and retry.** Start at Tier 1 (Tier 2 for multi-file work; Tier 3 plans and reviews auth, permissions, money, customer data, and migrations). Tier 1 fails the same check twice → move to Tier 2. Tier 2 fails once → Tier 3 finds the cause and writes a clear fix, and **a different model** builds it. Never restart the same model on the same failed job.
- **Worker completion.** A failing test is the start, not a result. Keep building until it passes; stop only for a wrong fact in the task, missing access, or a decision belonging to Thomas.
- **Shared cause.** The same kind of problem twice means a shared rule or guard is missing. Stop patching one place at a time: list every caller, fix the shared cause once, and add a check that guards it.
- **Reviews.** High-risk and large changes get independent high-tier review from **both Codex Sol (`gpt-6.2-sol`, `--effort high`, with second-account failover via `orca account list --agent codex` / `orca account select --agent codex --account <id|system>`) and Claude Opus (`claude-opus-5-6-high` via Devin, or `claude-opus-5-5` via Antigravity)**, keeping cross-company coverage independent of both the author and the coordinator (never own-model-only review). At most two review rounds; from Round 3, the reviewer must stop the loop with **`STOP: decision needed`** (never "ready" while a High or Medium finding is open) and escalate to a council or Thomas. An open High never merges; an open Medium merges only when Thomas accepts it. Log Low findings.
- **PR batching.** Group closely related fixes and slices (such as multi-route hardening tracks like `#1469` or documentation updates) into one coherent PR instead of splitting into many small PRs that multiply 40+ CI jobs and release builds. Keep only genuinely unrelated or high-risk changes (e.g., DB migrations, auth/permission semantics, distinct features) in separate PRs.
- **Skills.** Every task uses the matching skill: `thomas-build` for code, `thomas-ui` for screens (keeping TaskDesk's approved [ui-ux-rules](docs/technical/ui-ux-rules.md) and Kaneo `42bb8011` values: Geist font, 55/160 ms press/release, 14 px dense tables, no vibration or decorative glass), `thomas-review` for independent checks, `thomas-docs` for prose people read, `ponytail` (smallest complete change), `humanizer` for prose, and `decision-intelligence` when routing or escalation is unclear.
- **Environments.** Local SIT is the coordinator's job: test builds of `main` there with no signed-image gate. Thomas tests signed images on UAT only, after all planned work is finished. UAT gets signed images only.
- **Housekeeping.** Remove worktrees and branches only when merged or their PR is closed; list and keep anything with unique work.
- **Autonomy.** Follow the coordinator's recommendation; use a council when unsure; continue until every planned task is implemented, reviewed, fully tested (code and browser, every screen and journey on local SIT) and deployed to UAT. The safety rules below still apply.

## Testing order — all must pass before a PR is ready

1. **Code tests:** `pnpm lint:ci`, `pnpm typecheck`, `pnpm test`, targeted integration tests on a fresh `_test` database, `pnpm test:permissions`, `pnpm check:route-policy`, `pnpm test:contract`, and every gate listed in [testing](docs/testing.md) that the change touches.
2. **Feature tests:** the behaviour works end to end against the real API and persistence (integration + e2e journeys), including denial, concurrency, reload, feature-flag-off and failure/retry paths.
3. **Design tests:** `pnpm check:ui:raw-elements`, `pnpm check:tokens` (contrast), visual regression (G8, regenerate baselines only for intended changes, in the pinned Playwright container), accessibility (G4), and comparison with original Kaneo `42bb8011`: same components, spacing, typography, motion.
4. **Browser tests:** open every affected screen in a real browser on local SIT with persisted data: desktop/tablet/mobile, light/dark, each role (owner/admin/lead/member/viewer/customer), keyboard and focus. Record URLs and screenshots in the PR.

Bundle budgets and the inbox speed test block a merge. G11 and G13 are report-only: diagnose misses in the app. Never change a threshold without Thomas.

## Product rules

- **Original Kaneo is the interface.** Keep its shell, sidebar, headers, settings, board, list, cards, task detail, typography and spacing. Extend and modify those surfaces; never build a parallel TaskDesk interface. Pinned baseline: upstream `42bb8011`.
- **Library UI only. No native interactive HTML.** Build every control, card, editor, table, dialog, sheet, menu, drag-and-drop and animation from Kaneo components and `packages/ui` (tokens for colour, spacing, type). Semantic HTML inside those components is fine; native `<button>/<input>/<select>/<textarea>`, hand-built screens, text-button workarounds and matching colours alone are not. Enforced by `pnpm check:ui:raw-elements` and `pnpm check:tokens`; a new gate failure is fixed, never exempted. Working screens use Kaneo popovers, not native dropdowns.
- **UI/UX is the top quality bar.** Version 1 failed on ugly UI. Before touching a screen, find the original Kaneo component and reuse it; compose new needs from Kaneo/`packages/ui`. If a Kaneo component cannot do it, stop and report. Ugliness or broken UX is a failed change.
- Preserve working interactions (drag/drop, inline edit, keyboard, focus, motion) while wiring real APIs. Never drop a feature for a cleaner screenshot.
- Every reachable feature uses real persisted APIs. No mock data in the app; demo data is a repeatable, realistic seed.
- Keep permission checks, tenant isolation, agent/portal separation, pending-action deletion, audit history and concurrency protection. Every API route declares a policy; URL state is registered in `apps/web/src/lib/routes.ts`. IdP data never grants instance admin or unrestricted reach. MCP uses existing capabilities only.
- Customer configuration lives in runtime administration; one shipping image, no customer-specific source edits.
- Preserve URL state and old links (redirect when moving a screen). Portal URLs are host-root on the portal host, never `/portal/*`.
- Keep Kaneo's MIT attribution and TaskDesk's AGPL licence; take application source only from Kaneo or TaskDesk v1; log third-party code in `THIRD-PARTY-NOTICES.md`. Do not restore removed integration routers.

## Environments and releases

- **Local SIT:** one Docker Compose deployment using only `deploy/compose.testing.yml`. Agent `https://ticketing.localhost`, portal `https://portal.localhost`, both on 443. Build with `VITE_API_URL=''`; never run two web builds at once. Keep superseded deployments stopped and their data preserved.
- **Release:** merging to `main` runs `release.yml`: multi-arch image, Trivy (blocks fixable HIGH/CRITICAL), SBOM, cosign signature, GHCR publish. Deploy only signed images by digest.
- **Technexus (SIT, and UAT from 6 Nov 2026)** — the agent and portal hosts — through the SSH proxy, only with Thomas's approval: back up database and files, record the running digest and counts, `scripts/deploy.sh upgrade` (verifies cosign), verify health/HTTPS/separate sessions/browser smoke on both hosts, keep `scripts/deploy.sh rollback <digest>` ready. Hosts, keys and credentials are never written to docs, logs or PRs.
- **Production:** the same signed image that passed UAT, and only after Thomas approves that deployment. First rehearse the upgrade on a restored copy, take a fresh backup, and confirm a copy exists off the server. Audits are read-only. Data repairs need their own approval. This repository is public: keep Production counts, incidents and weaknesses out of it.

## Git

Never push to `main`, never force-push, never `git add -A`: stage by path, confirm `.env`, `backups/`, `archive*`, `.qodo/`, `privatebrowser-*` stay out, run `gitleaks protect --staged`, obey commitlint (lowercase subject) and husky/biome pre-commit. Do not edit workflows or branch protection without Thomas.

## Safety

- `taskdesk_browser_journey_1022_test` (native PostgreSQL 62870) is the **live** database with Thomas's work despite its `_test` suffix. Never reset, seed or run fixtures against it. Integration resets use a fresh dedicated `_test` database (scratch PostgreSQL 62871 or Testcontainers), one owner at a time.
- Never rerun the SIT account seeder; never overwrite Thomas's records.
- Docker: remove only containers you started, by exact id. No prune, no wildcard removal.
- **Containers on purpose (Thomas, 29 Oct).** Start a container only when a check you are about to run needs it, reuse the running local SIT and test services instead of starting parallel copies, and stop and remove each container you started (by exact id) as soon as its check finishes. No idle or "just in case" containers; before handing back, list every container you started and confirm it is gone or say why it must stay.
- Never print credentials, cookies, database URLs or signed URLs.
- Run Trivy, Gitleaks and dependency audits; triage findings, never hide them. Do not disable tests.
- Diagnose a repeated failure across the whole path before another patch.
- Retained contracts and owner decisions define intended behaviour; code may contain defects. Do not invent identifier names. Bootstrap env names stay registered.
- Keep docs short and current: update the relevant row in status/roadmap/requirements; no new process documents.

Code: `apps/api`, `apps/web`, `packages/ui`, `packages/domain`, `packages/permissions`, `packages/mcp`, `tests`. Technical contracts: [docs/technical](docs/technical).
