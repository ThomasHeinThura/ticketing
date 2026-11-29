# Customer portal redesign: decision document

Date: 2026-11-29. Status: Decided 29 Nov 2026 (council: Sonnet proposals + judge, Sol high review, coordinator). Council verdict: graft. Base is the minimal proposal. The security proposal supplies the isolation rules and tests. The product proposal supplies the tab layout, the customer-status board and the shared conversation shell.

## 1. Intent and why

The owner says the portal is "so basic". The project page is one long scroll. Customers see only their own requests. They cannot see tickets the delivery team made. They cannot raise a ticket freely. They cannot see what the team is doing. He asks whether the request conversation should look like the agent ticket view.

Two of these complaints are structural, not cosmetic. Both are verified in code:

- Staff cannot make an item visible to customers. `work_item.customer_visibility` is `NOT NULL DEFAULT 'private'` (`apps/api/src/database/schema.ts:4726-4730`). A grep of `apps/api/src/work-item/*.ts` finds the field only in read paths (`response.ts:59`, `repository.ts:48,132,181`, `move-plan.ts:152,167`, `mention-access.ts:46,68`). Only intake acceptance writes it (`apps/api/src/intake/repository.ts:1347`).
- The portal case query cannot reach an item with no customer requester. The direct branch does `JOIN person rq ... rq.side = 'customer'` on `wi.requester_id` (`apps/api/src/intake/portal-cases.ts:397-400`). Reach is then requester, or `customer_visibility = 'organisation'`, or participant (`:416-420`).

So "customers can't see team tickets" is today's designed behaviour. Fixing it is a contract change (CP-16). AGENTS.md says to ask Thomas first.

## 2. Goals / non-goals / anti-goals

Goals
- Customers see work the team chose to share, in a customer-safe shape.
- A tabbed project workspace replaces the long scroll.
- Customers can open a ticket from a request type or freely.
- The two conversation pages look like the agent ticket view and share one shell.

Non-goals (this spec)
- Customer calendar, cycles, modules, item-level Gantt.
- Customer edit or drag on team work.
- Replies by non-requester colleagues (stays CP-16, see section 8).
- Notifications to participants or colleagues (NO-18 stays: requester only).
- Projects shared by several customer organisations (one organisation per project, as today).
- Any new permission predicate or new notification kind.

Anti-goals
- No agent component or agent fetcher on portal data. No link from the portal to agent URLs.
- No auto-publishing of team tickets.
- No change to the 200 KB gzip portal bundle budget.
- No staff row spread into a portal DTO.

## 3. Current state (cited)

- Customers read only two kinds of case: submissions (`portal-cases.ts:297-366`) and direct items with a customer requester (`:367-422`). Reach needs `customer_project_access` (`:407-411`).
- The project detail has no tabs. `PortalProjectDetails` renders KPIs, info, contacts, hours, outstanding cases, summary, milestones, prerequisites and documents in one scroll (`apps/web/src/components/portal/projects/portal-project-details.tsx:526-647`). The case table is outstanding-only.
- No portal route lists work items, columns or dates. The portal has no board, table or timeline.
- Free-form ticket is impossible. `POST /api/portal/submissions` takes a catalogue `key` (`apps/api/src/intake/schema.ts:98-104`). `createSubmission` 404s outside `portalCatalogue` (`intake/repository.ts:696+, 860+`).
- Milestones have no customer flag. All milestones go to the portal (`apps/api/src/project/portal-projects.ts:394-410`, `schema.ts:988-1013`).
- Permission predicates are a closed set of four (`packages/permissions/src/policy.ts:49-54`).
- The customer capability set has `work_item:read`, `comment:create`, `attachment:create`, `work_item:rank`, `work_item:escalate_priority`, `approval:decide`, `kb_article:read` (`packages/permissions/src/roles.ts:196-204`). Agent `/api/work-items*` routes are not callable from the portal host.
- The two conversation pages are separate hand-built files that have diverged: `components/portal/requests/portal-request-details.tsx` (500 lines) and `routes/portal/submissions/$ref.tsx` (1084 lines). Both use `portal-reply-form.tsx`. Neither imports agent components.
- Reply is requester-only. Colleagues are read-only (CP-16). Internal comments never leave (CP-3). Assignee is absent from every portal schema (CP-4).
- The portal bundle sits at 189.1 of 200 KB gzip (`docs/roadmap.md:78`).
- `scripts/ci/check-bundle-purity.mjs:42-52` blocks only `routes/agent/` and `components/god-mode/`. It does not stop `components/work-item/*` imports. A new guard is needed (section 6.9).
- The portal client route list must match the generated tree (`apps/api/src/portal-client-routes.ts:14-60`, `tests/api/two-entry-host.test.ts`).

## 4. Approaches considered

A. Minimal. Tabs, a staff share flag, a read-only Work table, a General request type. No board or timeline.
- Pro: smallest, lowest bundle risk.
- Con: a table alone may not answer "board, table, timeline". Leaves the milestone exposure and the conversation divergence mostly untouched.

B. Security-first workspace. Whitelist DTOs, new capability, new type-listable flag, per-project work-view flag, board plus table plus timeline, shared conversation, follow notifications, child routes.
- Pro: strongest isolation analysis and the best test matrix.
- Con: three new permission or data concepts, an item Gantt in a bundle with 11 KB left, a new follow feature. Too much scope for the need.

C. Product workspace. Tabs, share flag with per-project default, customer-status board, `RequestConversation` shell, a new `work_item.shared` notification kind, milestone strip.
- Pro: best match to the owner's words.
- Con: a new notification kind (closed-set change), a per-project share-by-default setting that silently exposes work, an extra column of settings.

## 5. Decision and rationale

Take A as the spine, with these grafts.
- From B: the isolation rules and test matrix, the cross-organisation guard on the relaxed join, delivery-time re-checks, the import-guard CI check, and the milestone flag defaulting to true.
- From C: the customer-status board (read-only, no drag), the milestone timeline strip instead of a Gantt, and the shared `RequestConversation` shell.

Rejected on purpose: the new `work_item.shared` kind, share-by-default per project, the follow feature, a new capability, a type-listable flag, child routes, an item Gantt, and any reuse of agent components.

Why. The owner's real blockers are the missing write path and the missing views. Everything above needs only the existing predicates (`own_organisation`, `own_request`), the existing `customer_project_access` reach, and the existing customer status vocabulary. That keeps the change inside the portal contract except for one deliberate change: CP-16. Tabs ride on a URL search param, so the portal route registry and generated tree do not change.

## 6. Design

### 6.1 Data model

- No new column on `work_item`. Reuse `customer_visibility` (`private | organisation`). Default stays `private`. No backfill, so existing items stay hidden.
- One migration: `milestone.customer_visible boolean NOT NULL DEFAULT true`. The default keeps today's behaviour, so nothing changes on upgrade. Staff may hide a milestone afterwards.
- One partial index: `work_item (project_id, updated_at, id) WHERE customer_visibility = 'organisation' AND deleted_at IS NULL AND archived_at IS NULL`. Confirm with EXPLAIN on the SIT data set before merge.
- Persist the selected project on the submission. Add a nullable `submission.project_id` (FK to project) in the same migration set. Today a submission stores no project and reads derive reach from the linked item or the request-type default (`apps/api/src/intake/repository.ts:1769`, `schema.ts:5770`), so a General request would stay organisation-wide until accepted. The column is written at create, validated, and used by list, detail, files, notifications and triage. Existing rows stay null and keep today's reach.
- General request type is workspace-scoped, not global. Request types need a workspace and a workspace-bound work-item type, and their keys are globally unique (`schema.ts:5616`, `schema.ts:5655`). So create one `general` type per workspace that has a portal-enabled project, each with a distinct valid key derived from the workspace (for example `general-<workspace-slug>`), and a valid work-item type of that workspace. Published, `customer_visible`, not `auto_accept`, no default project, fields title, description, priority, attachments. Assign it to organisations that have the portal on in that workspace. Admins edit it, force it private, or unassign it per organisation in the existing request-type admin (`organisationRequestTypeTable`). The seed never overwrites an existing key, an unrelated type that happens to be called `general`, or any organisation setting. A key collision picks the next free key and records it.

### 6.2 Visibility rules (CP-16 change, needs owner approval)

A work item is customer-listed only if all hold:
1. Its project is in the caller's reach: same organisation, not deleted or archived, `customerPortalOnSql` true, and `customer_project_access` for this person (as `visibleProjects` does, `portal-projects.ts:247-261`).
2. The item is not deleted or archived.
3. The caller is requester or participant (unchanged), or `customer_visibility = 'organisation'`.
4. Requester guard on the relaxed join. Replace the inner `JOIN person rq` (`portal-cases.ts:397-400`) with a `LEFT JOIN` and require: `wi.requester_id IS NULL`, or the requester is a staff person, or the requester is a customer of the viewer's organisation. An item whose requester belongs to another organisation is excluded for everyone else. This is the cross-tenant guard.

Sub-tasks are not shared by inheritance. Staff share each item on purpose.

Unshare means removing organisation-only access. Requesters and participants keep the access CP-16 already gives them (`feature-contracts-p3.md:174`). Submission-backed cases have two checks, the submission and the item (`portal-cases.ts:353`). Unsharing the item removes it from the Work tab and from colleagues. The requester still sees it through the submission. A colleague who could only reach it through `customer_visibility = 'organisation'` loses it on the next request.

One customer organisation per project is kept (`schema.ts:525`). The requester guard in step 4 is defence in depth against bad data. It does not make multi-organisation projects supported.

Staff write path
- Add optional `customerVisibility` to work-item create and update inputs. Gate it behind the existing `work_item:update` capability on both create and update, not on update only. No new capability. Audit every change as a work-item field change.
- Reject `organisation` on a project where the customer portal flag is off. Reject it when the item came from a force-private request type.
- Agent UI: one Kaneo popover in the task-details properties ("Visible to customer organisation") plus a bulk action in list and table. It shows a short preview of what customers will see: title, status, priority, dates, description, public comments. Use existing library components only (AGENTS.md raw-element gate).

Customer-safe item fields: ref, title, customer status (`portal-status.ts` vocabulary: received, need_more_info, in_progress, resolved, declined, closed, withdrawn), priority, type name, start and due date, updated at, `createdBy`, `raisedBySupport`, sanitised description, customer-visible custom fields, public comments, requester-only attachments (CP-16). Never: assignee, internal comments, time, rates, SLA policy, status note, labels, internal state names, activity feed internals.

`createdBy` for an item with no customer requester reads "Support team" (the company name is not needed). Staff @mentions in descriptions render as "Support team", not names.

### 6.3 API and route policies

All routes are `portal: "customer"`, use only existing predicates, and fail with the constant 404 (CP-2).

- `GET /api/portal/projects/{key}/work?view=list|board&cursor&status&q`, predicate `own_organisation`, policy in `apps/api/src/project/portal-policy.ts`.
  - Reach comes from one shared SQL fragment. Extract it from the direct branch so the case list, the work list and `findReadableDirectCase` (`portal-cases.ts:919-935`) cannot disagree.
  - Fixed-field DTO. A schema test proves no assignee or internal field.
  - List: keyset cursor on `(updated_at, id)`, default 25, max 100. Board: customer-status columns, at most 25 cards per column, per-column counts and a per-column cursor.
  - Response header `Cache-Control: private, no-store`.
- Work cards keep the canonical reference and destination of the case. The direct branch excludes items already shown through the requester's submission (`portal-cases.ts:411`), and direct detail requires a direct source (`:925`). So each card carries `source` (`submission` or `direct`) and the existing ref for that source. A direct card opens `GET /api/portal/requests/{ref}` (`own_request`). A submission-backed card opens the submission page. The Work list deduplicates: one card per item, submission source wins for the requester. D6 holds: `/requests/{ref}`.
- `GET /api/portal/projects/{key}` gains the milestone filter (`customer_visible = true`). The derived `goLive` value uses the same filter, so a hidden milestone cannot leak through it.
- Free-form tickets reuse `POST /api/portal/submissions`. Add optional `projectKey` in the body for request types that have no default project. The server validates it against the caller's organisation, the type's workspace, `customer_project_access`, a live (not archived or deleted) project and the customer portal flag, and returns 404 on a miss. A reachable project in another workspace is rejected. The validated project is persisted on the submission (section 6.1). The client value is never trusted. If the type has a default project, `projectKey` is ignored.
- Staff share write: the existing agent work-item update route. No new agent route.
- Every new route is registered in the policy table and passes `check:route-policy`, `test:permissions` and the route-coverage tests. `PORTAL_PREDICATES` stays closed.

### 6.4 Permissions summary

- Read of team work needs customer-portal flag, `customer_project_access`, own organisation, and the item shared (or requester or participant).
- Write on team work: none for customers. Their write surface is unchanged: submit, reply as requester, attach as requester, rank own backlog, escalate upward, approve.
- IdP data never grants reach (unchanged).
- Staff sharing needs the work-item edit capability, in the tenant, audited.

### 6.5 UI screens

Navigation shell stays Kaneo `Sidebar variant="inset"`. No sidebar change.

Project workspace `/projects/$projectKey`, Kaneo `Tabs`, tab in the URL (`?tab=`). Register the search param in `apps/web/src/lib/portal-route-search.ts` and `portal-route-builders.ts`. No new route, so `portal-client-routes.ts` and `routeTree.portal.gen.ts` stay as they are. Tabs with no content hide themselves.

1. Overview (default, short): KPI cards, "needs your attention" strip (pending approvals, requests awaiting your reply), next three milestones, up to five recently updated shared items, contacts. Summary becomes a collapsible block. Hours and subscription stay.
2. Requests: `portal-case-table` scoped to the project, all statuses, scope mine or all, "Outstanding" as a quick filter chip. This replaces the outstanding-only table.
3. Work: new. Segmented control List (default) and Board.
   - List: reuse `portal-case-table` rows fed by the work endpoint.
   - Board: Kaneo kanban column and card shells (`components/kanban-board/*`) fed by portal DTOs. Columns are the customer status vocabulary, not the project's workflow states. Read-only, no drag. Use only the prop-pure shells. If a shell pulls agent data or exceeds the lazy-chunk budget, stop and report to Thomas rather than fork.
   - Lazy chunk through `portal-lazy-content.tsx`, prefetch on hover.
4. Milestones: list with date and status, plus a CSS-only timeline strip. This is the customer "timeline". The 833-line `project-timeline.tsx` and `components/gantt/*` are not imported.
5. Documents: documents with `customer_visible = true`, as today. Pages stay staff-only (3 Nov decision). Prerequisites move here as a section.

New ticket: a split button on the dashboard and Requests tab. "From a request type" goes to the catalogue. "Something else" opens the catalogue form for `general`, with a project picker limited to the caller's reach (hidden with one project).

Conversation: one portal-only `RequestConversation` shell used by both `portal-request-details.tsx` and `submissions/$ref.tsx`.
- Layout mirrors the agent ticket view: header (title, ref, status, priority), main column (description, one chronological public thread, composer), right facts rail (status, priority, type, project, raised by, dates, SLA, files). On mobile the rail collapses under the thread.
- Composer shows only when `canReply` (requester-only). Submission actions (escalate, reopen, satisfaction, withdraw) stay in a portal actions bar.
- Share only presentational pieces that are already prop-pure (avatar, timestamp, markdown renderer) through `packages/ui` or a portal module. Do not import `work-item-activity.tsx`, `work-item-detail.tsx` or any agent fetcher.

Answer to the owner: yes, it will look like the agent ticket view. It is not the same code, because the agent code carries assignee and internal activity.

### 6.6 Notifications

No new kinds and no change to recipients. NO-18 holds: customers are notified about their own requests only (`feature-contracts-p4.md:1876`). Only the requester gets today's `work_item.commented` (public only) and `work_item.transitioned`. Participants and colleagues get nothing new. Notifying participants is a separate contract change that needs owner approval and is not part of this work. Shared team items with no customer requester make no notification.

Delivery-time rechecks live in the existing eligibility and reach code (`apps/api/src/notification/current-eligibility.ts:248`, `isCurrentCustomerOwnRequest`), which already drops an event when ownership or access is gone. `customer-event-audience.ts` only classifies event kinds and is not changed for this. Private-request delivery stays as today. The inbox shows only rows it can resolve through reach. A "share created" notification or digest is deferred.

### 6.7 Free-form ticket: abuse guards

- Never auto-accept. Every general request lands in `intake:triage`, where a human sets type, assignee and priority. Triage reads the persisted project from the submission.
- Customers cannot set requester, state, assignee, labels or non-customer-editable fields. Priority follows the upward-only rule.
- Existing limits apply to uploads (presign and bind flow, `portal-submission-upload-binding` tests). Title and description caps apply. Pasted HTML is stripped.
- Per-person submission rate cap: reuse the existing limiter if one covers submissions. If not, add a small per-person daily cap (suggested 20) as an instance setting, not a code constant.
- An audit row on create. An organisation can switch free-form off by unassigning the type.

### 6.8 Security and abuse cases

1. Cross-tenant: organisation A cannot list or open an item of organisation B on any path (list, detail, comments, files, CSV export, board, inbox, websocket).
2. Per-person access: no `customer_project_access` means a constant 404 even when a colleague has access and the item is shared.
3. Requester in another organisation: item hidden from everyone but its own organisation's members.
4. Revocation and unshare take effect on the next request. Unsharing removes organisation-only access: the item leaves the Work tab, search, CSV and inbox for colleagues. Requester and participant access stays (CP-16), and a submission-backed case stays readable through its submission.
5. Field leak: schema test on every new portal DTO (no assignee, internal comments, time, rates, SLA, status note, hostnames, staff emails).
6. Internal comments and staff-internal attachments never appear, including on shared items. File downloads stay person-bound (CP-19).
7. The main human risk: staff-written titles and descriptions may contain internal detail. Mitigation is the deliberate share action, the preview, sanitising and the audit row. It cannot be removed by code.
8. A portal-host call to the agent share route is refused.
9. Feature flag off (`feature.customer_portal`) returns 404 and hides the tab.
10. Free-form: `projectKey` outside reach or in another workspace is rejected, the project is persisted and enforced on list, detail, files, notifications and triage, no auto-accept, rate cap trips, requester cannot be set. Revoking `customer_project_access` after submit hides the pending request.
11. Archived or deleted items and projects never appear.
12. Work cards: a submission-backed item opens through its submission, a direct item through `/requests/{ref}`, and no item appears twice.

### 6.9 Audit and CI guards

- Audit rows: item share and unshare, milestone visibility change, free-form submission create.
- New CI check (a small addition to `scripts/ci/check-bundle-purity.mjs` or a sibling script): fail if anything under `routes/portal` or `components/portal` imports `components/work-item/*` or an agent fetcher. It runs next to the existing purity check. This is a gate addition, not a weakening.

### 6.10 Performance

- Server: partial index above, keyset pagination, per-column board limits, batched author and label lookups (no N+1).
- Web: Work tab and each view are separate lazy chunks. The main portal chunk must not grow. Measure after each PR against the G11/G13 200 KB budget. Do not change thresholds. If the board shells cannot fit, ship the list first and report the board as blocked.
- Visual regression baselines are regenerated only for the screens that change.

## 7. Rollout: ordered PR-sized slices

Each slice: tests, browser evidence on local SIT (desktop, tablet, mobile, light, dark, customer roles), and one release on merge.

1. PR 1, visibility foundation. Risk tier: HIGH (tenant isolation, permission semantics). One Sol high-effort review.
   - `customerVisibility` on staff create and update (`work_item:update` on both), audit, portal-flag and force-private checks, agent popover and bulk action, shared reach SQL, relaxed join with the cross-org guard, partial index. Update CP-16 in `feature-contracts-p3.md` and a decision row in `design-and-decisions.md`.
   - Tests: API matrix for sections 6.8 items 1-6, 8, 9 and 11 (item 4 covers unshare keeping requester and participant access and the submission-backed case; create without `work_item:update` is refused), with a fresh `_test` database. Extend the "assignee absent" test. `test:permissions`, `check:route-policy`, `test:contract`. E2E: staff shares, customer sees it as a direct row, staff unshares, it disappears.
2. PR 2, project workspace tabs. Risk tier: low-medium. Self-review plus one Terra review.
   - Tab shell by search param, Overview trim, Requests tab with all statuses, Documents and Prerequisites tab. No new API.
   - Tests: tab routing and URL state, hidden tabs, update `portal-projects.test.tsx` and `portal-projects-journey`. `two-entry-host.test.ts` stays green by design.
3. PR 3, Work tab and milestone flag. Risk tier: HIGH (migration, new customer read route). One Sol review.
   - Work endpoint and DTO, list and board, canonical `source` and ref per card with deduplication, milestone `customer_visible` migration and staff toggle, derived `goLive` filter, milestone strip, the import-guard CI check, bundle measurement.
   - Tests: DTO schema test, opening a submission-backed card and a direct card (6.8 item 12), `goLive` hides hidden milestones, pagination, per-column limits, route policy, migration up and no-op on existing data, bundle budget gate, a11y (G4), visual baselines.
4. PR 4, free-form ticket. Risk tier: HIGH (customer configuration, submissions). One Sol review.
   - `submission.project_id` migration, per-workspace `general` type seed (distinct keys, no overwrite, ignores an unrelated `general`), `projectKey` validation (organisation, workspace, live project, portal flag, access), persisted project used by list, detail, files, notifications and triage, New ticket split button, rate cap.
   - Tests: section 6.8 item 10, migration up with old rows unchanged, seed idempotency and key collision, cross-workspace project rejected, revocation after submit, requester-only notification recipients (NO-18) and private-request delivery unchanged, catalogue honours unassignment, triage receives the project, upload binding.
5. PR 5, conversation shell. Risk tier: medium. Self-review plus one Terra review.
   - `RequestConversation` shared by both pages, extract only prop-pure pieces. No notification or recipient change.
   - Tests: existing `portal-request-details.test.tsx` and `portal-request-conversation-journey.spec.ts` updated, no assignee or internal comment, composer only for requester, visual baselines.

PR 4 and PR 3 may swap if the owner wants tickets first. Free-form is smaller and more visible.

## 8. Decisions taken

The owner delegated these decisions to the council on 29 Nov 2026. The coordinator took them after the Sol review.

1. Sharing is an explicit per-item flag, default private. There is no per-project share-by-default setting.
2. Sharing is gated by the existing `work_item:update`, checked on create and on update. No new capability.
3. One customer organisation per project, as today. Multi-organisation projects are not supported. The requester guard stays as defence in depth.
4. The Work tab is a list, a customer-status board and a milestone strip. An item Gantt is deferred by scope. Its bundle cost is unmeasured, so no claim is made that it cannot fit.
5. Free-form requests use a General request through triage. Configuration is per workspace, and the selected project is validated and persisted on the submission.
6. Colleagues who are not the requester stay read-only. They see shared items and cannot reply.
7. Existing milestones stay visible by default. Staff may hide one. The derived `goLive` value follows the same filter.
8. No share notifications and no digest now. Notification recipients do not change (requester only, NO-18).
9. The shared portal conversation shell is the last PR (PR 5).
10. CP-16 is changed as described in section 6.2, including the unshare rule. This is recorded in `feature-contracts-p3.md` and `design-and-decisions.md` in PR 1.

Sol review changes applied (all verified against the code):
- Selected project persisted on the submission (6.1, 6.3, PR 4).
- General type scoped per workspace with distinct keys and workspace validation (6.1, 6.3, PR 4).
- Work cards keep the canonical submission or direct reference and are deduplicated (6.3, 6.8 item 12, PR 3).
- Unshare removes organisation-only access and keeps requester and participant access (6.2, 6.8 item 4, PR 1).
- Notification recipients stay requester-only, with rechecks in the existing eligibility code (6.6, PR 4).

Not checked by the council: `docs/technical/permissions.md`, `workspace-boundaries.md`, `safety-and-runtime.md` and `feature-contracts-p4.md` beyond the recon grep. The agent activity components were not read, so the "do not import them" rule rests on the recon and on the fact that the portal host refuses agent routes. The EXPLAIN check for the partial index and the per-organisation rate limiter reuse are not yet confirmed.
