---
title: Agent guide
---

# Agent guide

The agent app is where staff work. It lives on the agent host and opens at `/agent`. What you see depends on your role and on which features an administrator has switched on. If a screen or section is missing, ask an administrator whether the feature flag is on (see [Administration](administration.md)).

## Home, My work and inbox

- Home (`/agent`) is the landing page, and `/agent/dashboard` is a dashboard you can edit.
- My work (`/agent/my-work`) lists what is assigned to you, including approvals waiting for your decision. **Assigned to me** and **Watching** show only open work (`backlog`, `unstarted` and `started` state groups).
- Inbox (`/agent/inbox`) holds in-app notifications.
- Search (`/agent/search`) and the command palette search work items you can reach.
- Views (`/agent/views`) are saved queries. A private view is visible to you only. Sharing with a team or the workspace needs the matching capability.

## Projects

Projects are listed under `/agent/projects`. Each project has a short key, and its work items are numbered with it, such as `PROJ-12`. A project page has these tabs:

![Agent workspace and projects](<../assets/guide/agent-projects-workspace.png>)

_Figure 1: Agent Projects view — (2) Create Project, (3) global Search and command palette._

| Tab | Purpose |
| --- | --- |
| Overview | Project summary with clickable URLs, health, metrics, milestones, contract and service levels |
| Work | The main list, with list, board and table layouts over the same records |
| Backlog | Items not yet scheduled, ranked by drag and drop |
| Calendar, Timeline | Dated views of the same items |
| Cycles, Modules | Timeboxes and larger goals, when those features are on |
| Pages, Documents | Staff-only pages and linked documents |
| Team, Prerequisites | Project roster and what the project is waiting for |
| Settings | Members, states, labels, estimates, budget, features, automations and the danger zone |

Archiving a project does not delete it. The project leaves the default list, stays available in the **Archived** view as read-only, and can be unarchived. Staff who can edit project states can archive an unused workflow state for one project under **Settings → States** without affecting other projects.

In project work views such as Work, Backlog, Calendar and Timeline, filters, sorting and grouping are kept in the URL, so you can share a link to a filtered view.

The Projects list arrangement is personal in each workspace. The sidebar **Project list options** control and the Projects page controls offer search, kind filtering (`All kinds`, `Delivery projects`, `Managed services`), sorting (`Custom order`, `Name (A–Z)`, `Name (Z–A)`, `Recently updated`, `Newest first`), `Pinned only` and `Reset to default`. A project menu can `Pin to top`, `Unpin`, `Move up` and `Move down`; rows can also be dragged. Sort, the saved kind filter, pins and custom order are shared between the sidebar and Projects page. When a Projects page URL is opened or revisited with a valid `?kind=` query parameter, that parameter overrides the displayed kind filter on the page without changing the saved preference. Search and `Pinned only` are temporary.

![Project work board and list](<../assets/guide/agent-work-board.png>)

_Figure 2: Project Work view — (1) project header and breadcrumbs, (2) Create work item._

## Work items

Open an item at `/agent/work-items/<KEY>`, or in the side pane from the list. An item has a title, description, priority, assignee, dates, labels and custom fields. It also holds sub-tasks, relations such as blockers and dependencies, comments, attachments and activity.

Comments are public (the customer sees them) or internal. Edits use versions, so if someone else changed the item first you get a conflict notice instead of a silent overwrite. Moving an item between states follows the project workflow, which can require a note or an approval.

Deleting an item, comment, attachment or project opens a pending action. You approve it yourself under Account, Pending actions, and nothing is deleted until you do.

## Triage

Requests from the portal arrive at Triage (`/agent/triage`) when the intake feature is on. The queue shows reference, customer, organisation, request type, summary and age, plus suggested duplicates. You can:

- accept the request, which creates a work item. You choose the project and confirm the type, and both are pre-filled from the request type;
- decline it;
- merge it into an existing work item as a duplicate;
- ask the customer for clarification.

Form answers map onto work item fields according to the request type. Anything unmapped goes into the description under a heading. You only see and link to projects you can reach.

## Language

TaskDesk v2.0 certifies English (en-US) only, so Account, Preferences lists only English. Other translations stay in the app but are not offered. If your saved language is not English, it keeps working and shows as the current choice until you pick English. To offer another language once it is certified, add it to `CERTIFIED_LOCALES` in `i18n/resources.ts`.

## Time tracking

With time tracking on, each work item has a time section where you log minutes manually or start and stop a timer. The weekly timesheet is at `/agent/timesheet`. Administrators define time activities, and whether they are billable, under Settings, Workspace. Rates and project budgets appear when cost tracking is on.

## Approvals

With approvals on, a staff member with the request capability asks a named person to approve a work item from its approvals section. Customer approvals go to a contact and CAB approvals go to a change board member for change items. The approver decides from the work item or from My work. Rejecting needs a note. Nobody can approve their own request. A workflow transition marked as requiring approval stays blocked until a matching approval is granted, and each approval authorises one run of the transition. Requests expire after the default set in God Mode, General, which a request may shorten or extend up to 90 days. The requester can withdraw a pending request.

## Reports

With reports on, `/agent/reports` lists fixed reports on SLA, customers, delivery, people and leadership. Each states its scope and time window. Open a report for a table with drill-down and CSV export. `/agent/reports/new` builds a custom report, and exports appear under `/agent/reports/exports/<id>`. You only see data in your reach, and cost data needs its own capability.

## Knowledge base

With the knowledge base on, `/agent/kb` lists articles in the states draft, in review, published and archived. Each save creates a version you can restore. Published articles appear in the portal and can be suggested to customers while they write a request.

## Service management

`/agent/service-management` holds services, changes, releases and announcements when those features are on. Services record an owner, support level and dependencies. Changes carry risk, a window and a rollback plan. Releases group changes and can publish release notes to the portal.
