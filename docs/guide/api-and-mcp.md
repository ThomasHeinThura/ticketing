---
title: API and MCP
---

# API and MCP

TaskDesk has a REST API under `/api` on the agent host. Everything the web app does goes through it. The MCP server wraps the same API for AI assistants.

## API keys

Keys authenticate as a bearer token:

```sh
curl -H "Authorization: Bearer tdk_..." \
  "https://ticket.example.com/api/project?workspaceId=<workspace id>"
```

There are two kinds:

- Personal keys act as you. Create one in the agent app under Account, Developer. You must be signed in as staff in a browser session, because a key cannot create keys. A personal key is read-only unless you request write capabilities. It can never do more than you can do right now, even if your role shrinks later.
- Service keys belong to a workspace and carry an explicit capability list. They are managed through `/api/workspaces/{id}/api-keys`.

![Account Developer Settings — API Keys](<../assets/guide/mcp-account-api-keys.png>)

_Figure 1: Account → Developer Settings — (1) Create API Key button, (2) Developer Settings & Connected apps._

The full key is shown once, at creation. Both kinds accept an expiry, an IP allowlist and a per-minute rate limit. Revoking a key takes effect immediately and keeps its row for the audit log. Deleting a key opens a pending action that you approve in the browser. God Mode, API keys lists every key on the instance.

Deleting data with a key normally does not happen in one step. A delete request returns `202` with a pending action id, and the key's owner approves it in the web app. The exception is `remove_project_member`: revoking a direct project-roster grant is an immediate `200` roster update under PR-4, not a deletion pending action.

## Webhooks

Each delivery is signed with the webhook secret using HMAC-SHA256. Verify `X-TaskDesk-Signature-V2`, which signs `<X-TaskDesk-Timestamp>.<raw body>`, and reject deliveries whose timestamp is too old to stop replays. `X-TaskDesk-Signature` signs the body alone and is kept for existing consumers. During a secret rotation the `-Previous` headers carry the signature made with the old secret.

## OpenAPI document

The API describes itself at `GET /api/openapi` on the agent host. The endpoint needs no credentials and serves only the schema. The document also covers the SCIM endpoints at `/scim/v2`, which use their own bearer token.

The repository keeps a committed copy at `tests/api-contract/openapi.json`, and CI fails when the running API drifts from it. Regenerate it with `pnpm openapi:write` after an API change.

Some write routes need a browser session and a CSRF token, and a few need fresh step-up verification. Ordinary API keys cannot call them; the OpenAPI document marks the narrow Remote OAuth MCP exceptions.

## Approvals, users and pending actions

Two areas follow the same pattern as deletion. Approvals are requested with `POST /api/work-items/{key}/approvals` and decided by the named approver with `POST /api/approvals/{id}/decide`. An instance administrator can list accounts with `GET /api/instance/users`. Deactivation (`POST /api/instance/users/{id}/deactivate`) creates a pending action that the same administrator approves in the browser with a fresh verification.

## MCP server

`@taskdesk/mcp` is a stdio MCP server that you run on your own machine and sign in to with an API key. TaskDesk can also serve MCP remotely over HTTPS with OAuth sign-in, see [Remote MCP](#remote-mcp). Turn on `feature.mcp` in God Mode, Features first for either way, because it is off by default.

Remote OAuth MCP's `add_workspace_member` and `invite_workspace_member` tools only create pending actions. They do not add a member, create an invitation or send email until the requester approves in the browser. TaskDesk rechecks the grant, key scope and current workspace authority at approval; browser-session requests keep their immediate behavior. Retry a request with the same `idempotencyKey`.

Use `get_my_permissions` with `workspaceId` and, for project work, `projectId`. It returns the capability names your current staff role and MCP grant share for that target. A tool may be listed because you hold a permission elsewhere. Feature settings, record ownership, field restrictions and required confirmations can still prevent a particular operation.

For a project review, use `list_projects` to find a project ID. Pass only `projectId` to `get_project_overview`, `get_project_health`, `get_project_contract` or `list_milestones`. Each tool requires `project:read` and access to that project. A tool visible in one workspace may still be denied in another. These four tools read data only. Task completion alone does not establish delivery or contract status.

For a summary edit, read the current project first. Call `update_project_summary` with `projectId`, a unique `idempotencyKey`, and matching `changes` and `expected` objects. For example, use `{"changes":{"objective":"Document the handover"},"expected":{"objective":null}}` only if the current objective is empty. The tool requires `project:update`. It accepts objective, inScope, outOfScope, successCriteria, statusNote and status. Use null to clear a text field. After a timeout, retry the same request with the same key. On a conflict, read the project again and review the difference before submitting a new edit with a new key.

Use `update_project_health` with the existing value in `expected.health` and the replacement in `changes.health`. `create_milestone` needs `customerVisible`: send `false` to keep the milestone private, or `true` to show it to customers. To edit a milestone, use `list_milestones` and copy the current name, date, reachedAt and customerVisible into `expected`. Send only the desired edits in `changes`. For prerequisites, use `create_project_prerequisite` with a title and owner side; due date and blocking are optional. To edit one, use `list_project_prerequisites` and copy the current title, ownerSide, dueDate, isBlocking, completedAt and updatedAt into `expected`. For the Documents register, use `create_project_document_link` with the link URL and title; kind, description and customer visibility are optional. The URL is stored as written and never fetched, so it must already be correct. These project-write tools require `project:update` and an idempotency key. Use a new key for a different creation or revised edit.

Use `update_project_contract` to change selected contract fields with `project:manage_settings`. For `expected`, copy the current contract fields from `get_project_contract` and omit `updatedAt`. Use null when creating a contract. The update returns the saved terms and aggregate hour bank. Read the contract separately for individual time entries if your credential permits them.

Use `create_project` with `project:create`. A managed service needs a support level and an effective service calendar. Use `get_project_settings_inheritance` to inspect the project and workspace versions and `update_project_settings_inheritance` to change SLA or calendar inheritance with `project:manage_settings`.

Use `update_project` for a project name, description, icon or key. Use `update_project_settings` for engagement kind, support level, manager, dates, default assignee or default comment visibility. Read the project first. Send only the fields you intend to edit in `changes` and the corresponding current values in `expected`. These edits return the project ID and the field names that changed. Read the project again to see the saved values. Changing reach through project ownership uses its separate access controls.

Use `list_project_members` to read the direct and inherited roster. With `project:manage_members`, use `list_project_member_candidates` to find eligible staff. Pass the returned `nextCursor` until it is null.

The remaining project tools cover maintenance of the project itself. Every write below needs a unique idempotency key; repeating the same request as the same actor with the same key within the 24-hour retention window replays without re-running the write (bounded roster-write and `reorder_projects` receipts hydrate the current live state without reapplying the mutation, while legacy saved reorder receipts return stored rows filtered by current reach). Use a new key only for a different change.

For existing milestones, prerequisites and document links, use `delete_milestone`, `delete_project_prerequisite` and `delete_project_document_link` to request deletion. Each returns a pending action, which the key's owner approves in the web app. `update_project_document_link` edits a link's URL, title, kind, description or customer visibility. That route has no optimistic-concurrency precondition, so read the register again before editing it.

Use `add_project_stakeholder` to add a stakeholder and escalation step. `update_project_stakeholder` changes the stakeholder's role, escalation order or wait time, and `stand_down_project_stakeholder` removes them from current counts and pickers while keeping their history. These three tools require `project:update`.

Use `archive_project` and `unarchive_project` to hide a project from default lists or make it visible again. Use `restore_project` inside the recovery window for a soft-deleted project; restoring preserves the project's previous archive state. These lifecycle tools require `project:archive`, and their retained routes also enforce the legacy workspace `project:update` authority. For an API key or OAuth grant, the credential scope must contain literal `project:update`; canonical `project:archive` alone does not satisfy that requirement. `reorder_projects` sets the shared workspace order of reachable projects and requires `project:update`; it is not a personal sidebar arrangement. API and MCP keys can submit at most 50 projects and make at most 50 effective position changes in one call, so use the browser UI for a larger reorder.

For project states, `list_project_state_templates` shows the workspace templates a project can adopt. With `project:manage_settings`, use `create_project_state` to adopt a template, `update_project_state` to move a state or make it the default, and `archive_project_state` to archive one state for that project. The archive route refuses the default state, the last active state and states still used by work items.

Before changing a project's parent, call `preview_project_ownership` to see who gains, loses or changes access. Then use `update_project_ownership` to set or clear the parent or owning team. These tools require `project:manage_members` on the project and, when a new parent is involved, on that parent too.

With `project:manage_members`, use `add_project_member` to put an eligible staff person on the roster, `update_project_member` to change their project role, and `remove_project_member` to remove a direct roster row. Use `list_project_member_candidates` for a person ID and `list_project_members` for role keys and current membership. A role may not exceed the caller's rank. The member-removal route completes immediately and does not open a pending deletion; inherited rows must be removed at the named ancestor, and externally managed rows are refused.

1. In the agent app, open Account, Developer and create a key with the "Use with an AI agent" option. Grant only the capabilities the assistant needs. Ticket text comes from customers, so a key that can change work can be steered by a hostile ticket.
2. Register the server in your MCP client:

   ```sh
   npx @taskdesk/mcp
   ```

   In a terminal this runs an installer. It can write the entry for Cursor, Claude Desktop or a custom config file. Skip the prompts with `taskdesk-mcp install --target <id> --api-url <url> -y`, or run `taskdesk-mcp install --help` for the targets. The installer writes only the API URL, so add `TASKDESK_API_KEY` to the entry's environment yourself.

3. The client starts the server with these environment variables:

   | Variable | Meaning |
   | --- | --- |
   | `TASKDESK_API_KEY` | Required. The only supported authentication. |
   | `TASKDESK_API_URL` | Origin of your agent host. Defaults to `http://localhost:1337`, so set it for any real install. |
| `TASKDESK_IMPORT_DIR` | Optional. The folder the import bundle tools may read from. |

`taskdesk-mcp serve` runs the server directly when you want to test stdio. Tools cover projects, work items, states, comments, labels, relations, time logging, approvals, saved views and imports. Deleting tools only ask TaskDesk to open a pending deletion, and the key's owner approves it in the web app, except that `remove_project_member` immediately revokes a direct roster grant under PR-4. See `packages/mcp/README.md` for the full package notes.

### Remote MCP

The agent host can serve MCP itself at `https://<agent-host>/api/mcp`, so a client needs only that URL and a browser sign-in, with no local package or pasted key. It is off by default. An instance administrator turns it on under "Remote MCP connectors" in God Mode, MCP usage, after turning on `feature.mcp`. While either switch is off, every remote endpoint answers 404.

![God Mode MCP usage — Remote MCP connectors](<../assets/guide/mcp-god-mode-usage.png>)

_Figure 2: God Mode → MCP usage — (1) MCP usage header, (2) Remote MCP connectors toggle._

How it works:

- The client discovers OAuth metadata from `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource` (or `/api/mcp`) and registers itself as a public PKCE client via `POST /api/oauth/register` (RFC 7591 Dynamic Client Registration). Dynamic registration turns on automatically with **Allow remote MCP sign-in**, restricts redirect URIs to the trusted **Allowed client redirect domains** list in **God Mode → MCP usage** (clearing that list disables DCR while keeping existing clients working), and displays the **Connect AI clients** guide card in God Mode. Manual pre-registration (`POST /api/instance/mcp/oauth-clients`) remains available for custom confidential clients.
- You sign in on the usual agent sign-in page, with your password and second factor or with Entra. The consent screen at `/agent/oauth/consent` shows the client and offers only workspace capabilities you already hold. It starts read-only; write access is an opt-in that asks for fresh step-up verification.
- A grant behaves like a hidden personal key. It never exceeds your current access, and tools you lack permissions for are hidden. Deletes and approval decisions still wait for you in Pending actions.
- Access tokens last 15 minutes. A refresh token expires after 7 days without use, and every grant ends after 30 days. An administrator can lower these caps in God Mode, MCP usage, but cannot raise them.
- You can inspect and revoke your grants under Account, Developer, Connected apps. Administrators see active grants in God Mode, MCP usage, where they can also revoke all grants or switch off remote MCP.
- Closing the browser or ordinary sign-out keeps your grants, so a closed tab does not break your client. Changing your password, resetting your second factor, signing out everywhere and deactivation revoke them.
- TaskDesk does not ask Entra whether a person still works there. Offboarding relies on SCIM deactivation, and the 30 day cap bounds anything missed.
- Remotely, the 6 local import-bundle tools (which read local files) and the 3 `instance:admin` tools (`bulk_create_work_items`, `create_import_link`, `get_import_link`, because OAuth grants hold workspace capabilities only) are unavailable.

Client setup is in [Connect AI clients](mcp-clients.md#remote-setup). Remote OAuth sign-in is verified with ChatGPT, Perplexity, Antigravity, and Microsoft 365 Copilot.

### Connect Claude Code

This is the stdio setup. Claude Code starts the server as a local process and signs in with a key. For the remote URL, see [Remote MCP](#remote-mcp).

1. An instance administrator turns on `feature.mcp` in God Mode, Features.
2. Create a key under Account, Developer with "Use with an AI agent". Grant the narrowest capabilities that work. The key is read-only unless you add write capabilities, and it never exceeds your own access. Copy it once.
3. Register the server. `serve` matters: without it, the package starts the installer when run in a terminal.

   ```sh
   claude mcp add taskdesk --scope user \
     --env TASKDESK_API_URL=https://<agent-host> \
     --env TASKDESK_API_KEY=<tdk_key> \
     -- npx -y @taskdesk/mcp serve
   ```

   Use `--scope user` so the key stays out of a committed `.mcp.json`.

4. Check it. Run `claude mcp list`, then `/mcp` inside Claude Code and call the `whoami` tool. A 404 usually means `feature.mcp` is off; a 403 means the key or your role lacks the capability.

The `@taskdesk/mcp` package is not published to the npm registry yet, so `npx` fails with a 404. Run it from a checkout instead. The runtime image does not include it.

```sh
pnpm install && pnpm --filter @taskdesk/mcp build
claude mcp add taskdesk --scope user \
  --env TASKDESK_API_URL=https://<agent-host> \
  --env TASKDESK_API_KEY=<tdk_key> \
  -- node <checkout>/packages/mcp/dist/index.js serve
```

Switch to the `npx` form once the package is published.
