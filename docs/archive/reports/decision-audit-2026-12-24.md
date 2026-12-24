# Decision audit, 24 December 2026

Thomas asked for a check of his earlier decisions: which ones block improvement, contradict each other, or break a feature. Three audits ran independently: two by Codex `gpt-6.2-sol`, which split the 80 Markdown files between them, and one by Devin Opus 5.6, which judged the decisions as a whole. They read the documents and the code; they did not run the app.

Approved changes are recorded in [design and decisions](../../technical/design-and-decisions.md#decisions-2026-12-24). This page tracks every finding. **Confirmed** means the coordinator also opened the code. **Reported** means only the auditor did, so check it again before changing anything.

## Approved by Thomas

| Finding | Evidence | State |
| --- | --- | --- |
| Identity confirmation is off by default and its switch needs no proof | Confirmed | In its own pull request |
| Remote MCP can add or invite people with no human approval | Confirmed | In its own pull request |
| Service calendars depend on `feature.sla`, so managed services cannot be created while it is off | Confirmed | Fixed |
| Staff cannot reply publicly to a shared ticket that has no requester | Confirmed | Fixed |
| New milestones are visible to customers by default | Confirmed | Fixed |
| Turning imports off does not stop imports | Confirmed | Fixed |
| Install and deploy can skip the signature check | Confirmed | Fixed |
| No required check can see a slow inbox | Confirmed | Fixed |
| Documents disagree on review rounds and on who approves a merge | Confirmed | Fixed |

## Documents corrected

| Finding | Evidence |
| --- | --- |
| The feature list said a project can turn SLA on while the workspace has it off | Confirmed |
| `alignment.md` still allowed an initial priority without the priority permission, and named a workspace time zone that does not exist | Confirmed |
| The job list said every missed automation window is skipped; the latest one runs once | Confirmed |
| Older MCP text said clients cannot register themselves | Confirmed |
| G11 was waiting for runs on `main` that CI never starts | Confirmed |
| The pull request template excused unfinished work from independent review | Confirmed |
| An old handover section could be read as current permission to wipe UAT | Confirmed |
| An old portal section said customer invitations do not work yet | Confirmed |
| Restore guides left out the previous encryption key | Confirmed |
| The troubleshooting guide described the account limit wrongly | Confirmed |
| The operations contract promised a supported Helm release | Confirmed |
| Two recovery examples left out required arguments | Confirmed |
| The install guide suggested one variable is enough for an external database | Confirmed |

## Open, in the [roadmap](../../roadmap.md)

| Finding | Evidence |
| --- | --- |
| Imported relations skip the write check on the target item | Reported |
| A reopened ticket counts the time it was closed against its SLA | Reported |
| Held mail has no command to review and dismiss it | Reported |
| Health problems are logged but nobody is notified | Reported |
| An interrupted import can keep showing Running | Reported |
| New customers get the General request type only after a restart | Reported |
| Overdue prerequisites never send their event | Reported |
| Team leads cannot edit their team's shared views | Reported |
| A customer can be shown a link to a staff-only page | Reported |
| Bundle imports do not bring project members | Reported |
| The release screen sweep passes with serious accessibility findings | Reported |
| A cancelled check run can block a clean release | Reported |
| First setup does not ask for the time zone | Reported |
| Portal launch steps do not mention malware scanning or the penetration test | Reported |
| Two reserved feature switches are shown but do nothing | Reported |
| Archive permission alone cannot archive a project, and the description does not say so | Reported |
| No load test at the expected number of users (`#1526`) | Reported |

Five further security findings are open. This repository is public, so they are kept in Thomas's private audit notes until they are fixed.

## Checked and kept

Only instance administrators create workspaces. Sign-up is by invitation. Customers see only granted projects. Workspace roles are set per workspace, and higher roles keep their rights on every project. Deletions wait for approval and can be restored for 30 days. Imports send no notifications. Internal notes stay visually separate from customer replies. Project SLA needs the workspace switch. Kaneo stays the visual base.
