---
title: Connect AI clients (MCP)
nav_order: 7
---

# Connect AI clients (MCP)

This guide shows how to connect Claude Code, Codex CLI, Claude Desktop or any other MCP client to TaskDesk. It builds on [API and MCP](api-and-mcp.md), which covers API keys and the MCP package in general. Read that page first if you have not created a key before.

Client steps for Claude Code and Codex come from the clients' own behaviour, not from the TaskDesk repository. They are marked "not verified in this repo" below. Run each once on your machine before you sign off.

## How the MCP server works

The TaskDesk MCP server is a small program that runs on your own computer. Your AI client starts it as a child process and talks to it over stdio (standard input and output). The program then calls the TaskDesk API on your agent host with your API key.

- This section describes the local stdio server. TaskDesk can also serve MCP over HTTPS with OAuth sign-in. See [Remote setup](#remote-setup). Everything else on this page applies to stdio.
- The server holds no data and no extra permissions. Whatever the API refuses, the server refuses.
- The stdio server signs in with an API key in the `TASKDESK_API_KEY` environment variable.
- The server is not part of the TaskDesk runtime image. You run it on the machine where the AI client runs.
- The assistant can only reach the workspaces and projects the key owner can reach.

### Run it from source

The package `@taskdesk/mcp` is not published to the npm registry yet, so `npx @taskdesk/mcp` fails with a 404. Build it from a checkout of the TaskDesk repository instead:

```sh
pnpm install
pnpm --filter @taskdesk/mcp build
```

Run both commands from the repository root. The build depends on the root install.

The built entry point is `packages/mcp/dist/index.js`. Every snippet below uses `node <checkout>/packages/mcp/dist/index.js serve`. Replace `<checkout>` with the absolute path of your checkout, for example `/home/you/taskdesk`.

Always keep the word `serve` as the last argument. Without it, the program starts an interactive installer when it runs in a terminal. A client starts it with a pipe, so it would still serve, but `serve` removes any doubt. `serve` also has the aliases `server`, `stdio` and `run`.

When the package is published, replace `node <checkout>/packages/mcp/dist/index.js serve` with `npx -y @taskdesk/mcp serve` in every snippet. Nothing else changes.

### Environment variables

| Variable | Needed | Meaning |
| --- | --- | --- |
| `TASKDESK_API_KEY` | Yes | The API key. Starts with `tdk_`. |
| `TASKDESK_API_URL` | Yes for any real install | Origin of the agent host, for example `https://agent.example.com`. A trailing `/` or `/api` is removed. The default is `http://localhost:1337`, which is almost never right. |
| `TASKDESK_IMPORT_DIR` | Only for the import tools | The folder the import bundle tools may read files from. Without it they refuse every path. |

The server starts even when `TASKDESK_API_KEY` is missing. The first tool call then fails with "TASKDESK_API_KEY is required".

The server writes its log lines to stderr, each starting with `[taskdesk-mcp]`. Your client decides where that shows up. In Claude Code, run `/mcp` and open the server entry. In Claude Desktop, open the MCP log files in its logs folder. For any client, you can also run the command in a terminal to see stderr directly (see "Check the build").

## Before you start

- You are an instance administrator, or you can ask one to do step 1.
- You can sign in to the agent app in a browser as staff.
- You have Node.js 24 or newer and pnpm 10.32.1 (the `packageManager` version in the repository's `package.json`) on the computer that runs the AI client, and a checkout of the TaskDesk repository. An older Node fails at install or build time.
- You know your agent host URL, written as `https://agent.example.com` in this guide.
- You can reach at least one workspace. The `list_workspaces` tool returns the workspace ids, and `list_projects` needs one. The API example in [API and MCP](api-and-mcp.md) uses the same id.
- You have decided which capabilities the assistant really needs. Start with none beyond read.

## Check the build

Before you wire up a client, test the program itself:

```sh
node <checkout>/packages/mcp/dist/index.js help
```

You should see the help text. If Node says it cannot find the file, the build did not run. Go back to "Run it from source".

## Step 1: Turn on the MCP feature

1. Sign in to the agent app as an instance administrator.
2. Open God Mode, then Features.
3. Find the flag named MCP (`feature.mcp`). Its description reads "API keys flagged for the MCP server. Off refuses them."
4. Switch it on.

![God Mode Features — MCP flag](<../assets/guide/mcp-god-mode-features.png>)

_Figure 1: God Mode → Features — (1) MCP (`feature.mcp`) flag._

The flag is off by default. It exists at instance level only. While it is off, TaskDesk answers every call from a key flagged for MCP with 404.

The person who switches the flag on may not be the person who owns the key. Only the key's owner can approve that key's pending actions (see "Safety model"), and an administrator cannot approve them for the owner.

## Step 2: Check the write limits (optional)

Open God Mode, then General. The card "MCP write rate limit" has two fields:

- "MCP write requests per minute". This is the write cap for every MCP key. The default is 30. You can set 1 to 100. It is shared across API replicas. A key's own limit can be lower, and the lower value wins.
- "MCP burst disable threshold (attempts/minute)". When a key makes more verified MCP write attempts than this in one fixed minute, TaskDesk disables the key automatically. Rate-limited attempts count too. The default is 300. You can set 1 to 100,000.

Bulk requests also obey a separate, stricter ceiling of 5 per minute. That ceiling is not an instance setting.

Every key also has its own per-minute limit on total requests, reads included (the default is 100). Heavy reading can hit that limit even when no write happens.

Leave the defaults for UAT unless a test needs a different value.

## Step 3: Create an MCP key

1. In the agent app, open Account, then Developer. The page is titled "Developer Settings".
2. Choose Create API Key.

![Account Developer Settings — API Keys and Connected apps](<../assets/guide/mcp-account-api-keys.png>)

_Figure 2: Account → Developer Settings — (1) Create API Key button, (2) Developer Settings & Connected apps._
3. Fill in the dialog:
   - Name. At least 3 characters, for example `claude-code-uat`.
   - Expiration. Choose 1 day, 7 days, 30 days, 90 days or Never. Pick the shortest that fits.
   - Allowed IP addresses. Optional. Separate addresses or ranges with commas. Leave it empty to allow any address.
   - Use with an AI agent. Switch this on. It marks the key for MCP clients and applies the stricter write limits from step 2.
   - Allow changes. Leave it off for a read-only key. Switch it on only when the assistant must change work, then tick exactly the capabilities it needs. A warning, "Write access carries a risk", explains why. The labels you need most are "Work item: create", "Work item: update", "Work item: assign", "Work item: transition", "Comment: create" and "Time entry: create".
4. Choose Create.
5. Copy the key now. The dialog says "Copy this key now. You won't be able to see it again."
6. Choose Done.

What limits a key:

- A key is read-only unless you tick write capabilities.
- A key can never do more than you can do right now. If your role shrinks, or you lose access to a project, the key shrinks with you.
- On every call, TaskDesk allows only what your own permissions, the key's capability list, your current reach and the route's rules all allow together.
- There are no MCP-only capabilities. The capability list is the same one used for roles.
- Workspace service keys cannot be MCP keys. An MCP key always belongs to a named person.

You can revoke a key in the same table. A revoked key stops working at once, and any approval it asked for is cancelled. The key stays listed so you can see when it was used. The AI agent badge in the table marks MCP keys. A revoked or auto-disabled key cannot be switched back on. Create a new key instead.

## Step 4: Add the server to your client

Use the same two values in every client: your agent host URL and the key you copied.

Do not paste the real key into a file that you commit. Prefer your client's user-level configuration, or an environment variable.

### Claude Code

Not verified in this repo: the flags and file format below come from Claude Code itself. The `claude mcp add` form also appears in [API and MCP](api-and-mcp.md).

Register the server once, for your user:

```sh
claude mcp add taskdesk --scope user \
  --env TASKDESK_API_URL=https://agent.example.com \
  --env TASKDESK_API_KEY=<your-tdk-key> \
  -- node <checkout>/packages/mcp/dist/index.js serve
```

`--scope user` keeps the key out of the repository. The `--` separates Claude Code's own flags from the server command.

To share the setup with a team instead, put a `.mcp.json` file in the project root. Reference the key from the environment so the file holds no secret:

```json
{
  "mcpServers": {
    "taskdesk": {
      "command": "node",
      "args": ["<checkout>/packages/mcp/dist/index.js", "serve"],
      "env": {
        "TASKDESK_API_URL": "https://agent.example.com",
        "TASKDESK_API_KEY": "${TASKDESK_API_KEY}"
      }
    }
  }
}
```

Each person then sets `TASKDESK_API_KEY` in their own shell before starting Claude Code.

Check it:

1. Run `claude mcp list`. The `taskdesk` entry should be listed.
2. Start Claude Code and run `/mcp`. The `taskdesk` server should show as connected.

### Codex CLI

Not verified in this repo: the file location and table names come from Codex itself. Check them against your installed version.

Codex reads MCP servers from `~/.codex/config.toml`. Add this block:

```toml
[mcp_servers.taskdesk]
command = "node"
args = ["<checkout>/packages/mcp/dist/index.js", "serve"]

[mcp_servers.taskdesk.env]
TASKDESK_API_URL = "https://agent.example.com"
TASKDESK_API_KEY = "<your-tdk-key>"
```

Keep `~/.codex/config.toml` private to your user (`chmod 600`). It now holds a key. Restart Codex after you save the file. Codex also has a `codex mcp` command for managing servers. Run `codex mcp --help` to see what your installed version offers. The config file above is the form this guide relies on.

### Claude Desktop

Claude Desktop reads `claude_desktop_config.json`. Its location depends on your system:

| System | Path |
| --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

Add the server under `mcpServers`. Keep any entries that are already there:

```json
{
  "mcpServers": {
    "taskdesk": {
      "command": "node",
      "args": ["<checkout>/packages/mcp/dist/index.js", "serve"],
      "env": {
        "TASKDESK_API_URL": "https://agent.example.com",
        "TASKDESK_API_KEY": "<your-tdk-key>"
      }
    }
  }
}
```

Quit and reopen Claude Desktop. Claude Desktop must find `node` on its path. If it does not, put the full path of `node` in `command`.

The package also has an installer that can write the Claude Desktop entry for you:

```sh
node <checkout>/packages/mcp/dist/index.js install --target claude-desktop --api-url https://agent.example.com -y
```

The installer knows four targets: `cursor-user`, `cursor-project`, `claude-desktop` and `custom`. It writes the API URL only. You still add `TASKDESK_API_KEY` to the entry yourself. The entry it writes holds the absolute path of `node` and the built `index.js` without `serve`. It therefore works only from a source build, and it will not work through `npx` until the package is published. Run `install --help` for the other options. There is no installer target for Claude Code or Codex, so use the snippets above for those.

### Any other MCP client

Any client that can start a local stdio MCP server works. Give it:

- Command: `node`
- Arguments: `<checkout>/packages/mcp/dist/index.js` and `serve`
- Environment: `TASKDESK_API_URL` and `TASKDESK_API_KEY`

Most clients use the `mcpServers` JSON shape shown for Claude Desktop. Cursor uses the same shape in `~/.cursor/mcp.json` or `.cursor/mcp.json` in a project. If your client wants a config file path, the installer's `custom` target writes the same entry into any absolute path that ends in `.json`.

## Remote setup

The agent host can serve MCP at `https://<agent-host>/api/mcp`. The client opens your browser, you sign in and approve, and no key is stored on your machine. Nothing needs to be built or installed.

Status: every client below is pending acceptance. A client is called supported only after we have run it against the test environment and recorded the evidence. Until then the steps are what the client's own documentation says, not something verified here. Do not roll one out to a team before it has its evidence line.

### Before you start

1. An instance administrator turns on `feature.mcp` in God Mode, Features, then turns on "Allow remote MCP sign-in" under "Remote MCP connectors" in God Mode, MCP usage. If either is off, the endpoints answer 404.
2. An instance administrator pre-registers each OAuth client with its exact redirect URIs (`https://` or loopback `http://`) via the session-authenticated admin API (`POST /api/instance/mcp/oauth-clients`, requiring a browser session because API keys cannot call `sessionOnly` admin routes). A God Mode UI form for registering clients is not built yet. Public clients (desktop apps or CLI tools) use PKCE and have no secret; confidential clients get a secret once in the creation response, so save it then.
3. You need a staff account. Customers cannot connect.

Sign-in, consent and limits are described in [API and MCP](api-and-mcp.md#remote-mcp). In short, consent starts read-only, write access needs fresh step-up verification, grants last at most 30 days, and deletes still wait for your approval in Pending actions.

### Claude Code

Status: pending acceptance.

```sh
claude mcp add --transport http taskdesk https://<agent-host>/api/mcp
```

Run `/mcp` in Claude Code, pick `taskdesk` and choose to authenticate. Your browser opens the TaskDesk consent screen. Approve, then call the `whoami` tool.

### Claude Desktop

Status: pending acceptance.

Open Settings, Connectors, add a custom connector and enter `https://<agent-host>/api/mcp`. Claude Desktop starts the browser sign-in. The local stdio entry shown above still works.

### claude.ai

Status: pending acceptance.

An owner of the claude.ai organization adds a custom connector with the URL `https://<agent-host>/api/mcp`. The agent host must be reachable from the internet, because claude.ai connects from its own servers. Each person then signs in with their own TaskDesk account.

### Codex

Status: pending acceptance.

```sh
codex mcp add taskdesk --url https://<agent-host>/api/mcp
codex mcp login taskdesk
```

Check `codex mcp --help` on your installed version. Flag names change between releases.

### Microsoft Copilot Studio

Status: ready for UAT acceptance (local OAuth + PKCE + MCP test suite verified).

![God Mode MCP usage — Remote MCP connectors](<../assets/guide/mcp-god-mode-usage.png>)

_Figure 3: God Mode → MCP usage — (1) MCP usage header, (2) Remote MCP connectors ("Allow remote MCP sign-in") and token lifetime settings._

1. **Enable Remote MCP in God Mode** (instance administrator):
   - Turn on **MCP** (`feature.mcp`) under **God Mode → Features**.
   - Under **God Mode → MCP usage**, turn on **Allow remote MCP sign-in**.
2. **Register Copilot Studio as an OAuth client** (using an instance administrator browser session; dynamic registration is not enabled):

   ```sh
   curl -X POST "https://<agent-host>/api/instance/mcp/oauth-clients" \
     -H "Content-Type: application/json" \
     -H "Origin: https://<agent-host>" \
     -b "<admin-session-cookie>" \
     -d '{
       "clientName": "Microsoft Copilot Studio",
       "redirectUris": ["<copilot-studio-redirect-uri>"],
       "isPublic": false
     }'
   ```

   Save the `client_id` and one-time `client_secret` from the `201` response (the secret is shown once).
3. **Configure Copilot Studio (Manual OAuth 2.0)**:

   | Copilot Studio field | Value |
   | --- | --- |
   | **Server URL** | `https://<agent-host>/api/mcp` |
   | **Authentication** | OAuth 2.0 → **Manual** |
   | **Client ID** | `<client_id>` from step 2 |
   | **Client secret** | `<client_secret>` from step 2 |
   | **Authorization URL** | `https://<agent-host>/api/oauth/authorize` |
   | **Token URL** | `https://<agent-host>/api/oauth/token` |
   | **Refresh URL** | `https://<agent-host>/api/oauth/token` |
   | **Scope** | `mcp` (or leave empty) |

   > [!IMPORTANT]
   > TaskDesk enforces PKCE (`code_challenge_method=S256` on `/api/oauth/authorize`, `code_verifier` and `redirect_uri` on `/api/oauth/token`) even for confidential clients, and requires `resource=https://<agent-host>/api/mcp` on the authorization request. Entra is only a sign-in option on the TaskDesk page; TaskDesk never accepts Entra tokens directly.

4. **Verify end to end**:
   - Connect the tool in Copilot Studio, sign in on the TaskDesk page (password or Entra), and approve the consent screen at `/agent/oauth/consent` (starts read-only).
   - Ask Copilot Studio to run `whoami` and `list_projects` to confirm tenant-scoped read access before enabling write capabilities or rolling out to internal users.

### Remote troubleshooting

| What you see | Cause | Fix |
| --- | --- | --- |
| 404 on `/api/mcp` or the metadata | Remote MCP or `feature.mcp` is off, or you used the portal host | Turn both on in God Mode and use the agent host |
| The browser says the client is unknown or the redirect is wrong | The client is not pre-registered, or its redirect address differs | Ask an administrator to register it via `POST /api/instance/mcp/oauth-clients` with the exact redirect address |
| The client asks you to sign in again | The grant ended: refresh unused for 7 days, 30 days passed, or a security event revoked it | Connect again. See Connected apps in Developer settings |
| Write tools are missing | You approved read only, or your role has no write access | Connect again and opt in to write, or check your role |
| The Origin is refused | A browser-based client runs from an address that is not allowed | An administrator adds its `https` origin (no path) to "Allowed browser origins" under "Remote MCP connectors" in God Mode, MCP usage |

## What the assistant can do

The server registers 41 tools. One of them, `list_work_item_activity`, is an older name kept for `get_work_item_activity`, so there are 40 different tools. Every tool is one documented API route, so each runs under that route's own permission check.

Every write tool needs an `idempotencyKey`. The assistant chooses it. If a call is retried with the same key, TaskDesk returns the first result instead of doing the change twice.

### Read tools (19)

These work with a read-only stdio key (`list_time_activities` needs `time_entry:create`, so it is treated as a write tool under remote OAuth consent; `get_import_link` needs `instance:admin` and is not offered remotely).

| Tool | Does |
| --- | --- |
| `whoami` | Shows who the key acts as and the credential type |
| `list_workspaces` | Lists the workspaces you can reach |
| `list_projects` | Lists the projects you can reach in a workspace |
| `get_project` | Shows one project |
| `search_work_items` | Searches work items |
| `get_work_item` | Shows one work item |
| `get_work_item_activity` | Shows a work item's activity and comments, newest first |
| `list_states` | Lists workflow states |
| `list_work_item_types` | Lists work item types |
| `list_work_item_transitions` | Lists the moves a work item can make |
| `list_request_types` | Lists request types |
| `list_people` | Lists people |
| `list_time_activities` | Lists time activities |
| `get_sla_status` | Shows the SLA status of a work item |
| `list_approvals` | Lists approvals |
| `list_saved_views` | Lists saved views |
| `list_work_item_relations` | Lists the links between work items |
| `get_import_link` | Shows an import link |
| `get_pending_action` | Shows the state of a pending action |

Most list tools return at most 50 results per page. The server tells the assistant how to ask for the next page.

### Write tools (11)

These need a key with write capabilities. Most run straight away. They are audited as agent actions and counted against the write cap.

| Tool | Does |
| --- | --- |
| `create_work_item` | Creates a work item |
| `bulk_create_work_items` | Creates several work items in one call, with a preview step first. It has its own, lower rate limit. More than 50 records waits for approval (see below) |
| `update_work_item` | Changes fields on a work item |
| `set_custom_field` | Sets a custom field |
| `add_label` | Adds a label |
| `transition_work_item` | Moves a work item to another state |
| `assign_work_item` | Assigns a work item |
| `add_comment` | Adds a comment |
| `log_time` | Logs time |
| `create_relation` | Links two work items |
| `create_import_link` | Creates links from a source to existing work items. More than 50 links waits for approval |

`bulk_create_work_items` and `create_import_link` need an instance administrator's key and the right to create work items in the project. When one call writes more than 50 records or links, the tool returns `pending_human_approval` with a `pendingActionId` instead of writing. A chunk holds at most 500. The key owner approves it in the web app, then the assistant polls `get_pending_action`. The tool has no confirm flag and cannot approve it.

### Tools that wait for your approval (4)

These never act on their own. Each one asks TaskDesk to open a pending action. Nothing happens until the key's owner approves it in the web app.

| Tool | Asks to |
| --- | --- |
| `delete_work_item` | Delete a work item |
| `delete_comment` | Delete a comment |
| `delete_relation` | Delete a link between work items |
| `decide_approval` | Approve or reject an approval request. A rejection needs a note |

Approving `decide_approval` is a single click. The deletion tools may ask for more: the deletion contract allows a typed name plus fresh verification (password or TOTP) for some targets. You may be asked for either. Expect that prompt and note what you see during UAT.

### Import bundle tools (6)

`validate_import_bundle`, `import_bundle_start`, `import_bundle_mapping`, `import_bundle_dry_run`, `import_bundle_apply` and `import_bundle_status`.

They load an import bundle file into TaskDesk. The file must be NDJSON with `bundleVersion` 1. The repository's Plane converter, `scripts/import/plane-to-bundle.mjs`, produces one.

- They need `TASKDESK_IMPORT_DIR`. The file must sit directly in that folder, not in a sub-folder. Links and files over 8 MB are refused.
- Writing needs a key that belongs to an instance administrator, and the right to create work items in the target project.
- Use them in this order: `validate_import_bundle`, `import_bundle_start`, `import_bundle_mapping`, `import_bundle_dry_run`, `import_bundle_apply`, `import_bundle_status`.
- Pass the dry run's digest, `mappingVersion` and `totalCount` back to `import_bundle_apply` exactly. Unmapped entries or a stale dry run are refused.
- A run that writes more than 50 records waits for the key owner to approve it in TaskDesk.
- `validate_import_bundle` only reads the file and makes no API call.

## Safety model

- Effective rights. TaskDesk allows a call only when your own current permissions, the key's capability list, your current reach and the route's rules all allow it.
- Read-only by default. A key without write capabilities cannot change anything.
- Untrusted text. Ticket text is written by customers. The server wraps every user-written field in an `untrusted_content` field with its source, and its tool descriptions tell the model not to treat it as instructions. A hostile ticket can still try to steer a model that holds a write key. That is why you grant write capabilities narrowly.
- Writes are limited, not approved one by one. The write tools run under the write cap and the burst threshold from step 2. A key that exceeds the burst threshold is disabled, and only its owner is notified.
- Deletes and approval decisions need a human. The tool returns a pending action with a `pendingActionId`. It does not delete. No argument, header or ticket text can approve it. The assistant cannot approve it either.
- Fifteen minutes. A pending action expires 15 minutes after it was created. It can be used once.
- Approve in the app. Only the key's owner, signed in to the web app, can approve. An administrator cannot approve for them. The owner opens Pending actions in the agent app, reviews the request and approves or cancels it. The owner also gets a notification. The assistant polls `get_pending_action` to learn the outcome.
- Some things are closed to every key. Routes that need a browser session, or fresh verification, answer `403 session_required` to a key. No MCP tool exists for them.
- Audit. Every MCP request is audited with the key's identity and marked as an agent action.
- Usage view. In God Mode, MCP usage lists recorded request attempts per MCP key, with a State column and an Auto-disabled column. The tool counts on that page are reported by clients and can be incomplete. They never control permissions.

## Check it works

Use a UAT workspace, not production data. Run these in order in your client.

1. Connection. In Claude Code run `/mcp` and see `taskdesk` connected. In the other clients, check that the TaskDesk tools are listed.
2. Identity. Ask the assistant to call `whoami`. It should return your own identity and the credential type for an API key.
3. Read. Ask it to call `list_workspaces`, then `list_projects` for one workspace id, then `search_work_items` in one project, then `get_work_item` for one result. Confirm the data matches what you see in the app. Ticket text comes back inside `untrusted_content`.
4. Refused call. With a read-only key, ask it to call `create_work_item`. It must be refused with a message that the key may be read-only. Nothing is created. This proves the default is safe.
5. Create. Make a second key with "Allow changes" on and "Work item: create" ticked, and use it in the client. Ask the assistant to create a work item titled `MCP test` in a test project. Open the project in the app and see the new item.
6. Retry. Ask the assistant to repeat the same create with the same `idempotencyKey`. Only one item should exist.
7. Delete lands as a pending action. Ask it to call `delete_work_item` for the `MCP test` item. The reply says the deletion is pending human approval and gives a `pendingActionId`. The item still exists in the app.
8. Approve. Sign in as the key's owner and open Pending actions in the agent app. Find the request. It shows the origin "MCP". Approve it. You may be asked to type a name or verify again. Write down what you were asked. Then ask the assistant to call `get_pending_action` with the id. The state should show it was carried out, and the item is gone.
9. Expiry. Repeat step 7 and leave the request alone for 15 minutes. `get_pending_action` should show it expired and the item should remain.
10. Revoke. In Account, Developer, revoke the key. The next tool call fails with a message that the key is invalid, expired or revoked.

If every step behaves as described, the MCP setup passes UAT.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `npx @taskdesk/mcp` fails with a 404 | The package is not published yet | Build from source and use `node <checkout>/packages/mcp/dist/index.js serve` |
| The client shows the server as failed or never starts | Wrong path to `index.js`, the package is not built, or `node` is not on the client's path | Run `pnpm install` and `pnpm --filter @taskdesk/mcp build`, run `node <checkout>/packages/mcp/dist/index.js help` in a terminal, use an absolute path, and use the full path of `node` if needed. Read the `[taskdesk-mcp]` lines in your client's MCP log |
| The command opens a menu asking where to install | `serve` is missing from the arguments | Add `serve` as the last argument |
| "TASKDESK_API_KEY is required" | No key in the server's environment | Add `TASKDESK_API_KEY` to the client's `env` block, or set the variable for `.mcp.json` |
| Calls fail to connect, or hit `localhost:1337` | `TASKDESK_API_URL` is missing or wrong | Set it to your agent host origin, for example `https://agent.example.com` |
| Every call, even `whoami`, says "That item was not found, or it is outside what this key can see" | The MCP feature is off, so the API answers 404 to MCP keys. The server turns every 404 into this text | Turn on MCP in God Mode, Features |
| "TaskDesk did not accept this API key" (401) | The key is wrong, expired or revoked | Create a new key in Account, Developer |
| "You are not allowed to do this" (403) on a write | The key is read-only, or you lack the permission yourself | Create a key with the needed capabilities, and check your own role in the project |
| 403 with a message about an address | The key has an IP allowlist and the request comes from another address | Edit the allowlist on a new key, or use an allowed address |
| "can only be done by a person in the TaskDesk web app" | The action needs a browser session or fresh verification | Do it in the web app. No key can do it |
| "rate limited" (429) | The write cap or the key's own limit is reached | Wait a minute. An administrator can raise "MCP write requests per minute" in God Mode, General |
| The key stopped working after many writes | It passed the burst threshold and was disabled automatically. It cannot be switched back on | Review the activity in God Mode, MCP usage (State and Auto-disabled columns), then create a new key. Only the owner is notified |
| A delete did nothing | It is a pending action | The key's owner approves it in Pending actions within 15 minutes, then check with `get_pending_action` |
| The pending action is gone | It expired, or the key was revoked or lost access | Ask the assistant to request the change again |
| An import tool says `TASKDESK_IMPORT_DIR` is not set | The variable is missing from the server's environment | Add it to the client's `env` block, and put the bundle file directly in that folder |
| The import apply is refused | The dry run is stale, entries are unmapped, or the digest, `mappingVersion` or `totalCount` do not match | Run `import_bundle_mapping` and `import_bundle_dry_run` again and pass the new values back exactly |
| A tool is missing from the list | The client cached the old list | Restart the client |

## Not built

- The npm package is not published, so there is no `npx` install yet.
- Remotely, the 6 local import-bundle tools (local file access) and the 3 `instance:admin` tools (`bulk_create_work_items`, `create_import_link`, `get_import_link`, since OAuth grants hold workspace capabilities only) are unavailable, and no client has passed acceptance yet.
- Dynamic client registration, a God Mode UI form for registering OAuth clients, and direct Entra token sign-in are not built. Administrators register clients with `POST /api/instance/mcp/oauth-clients` using a browser session.
- No MCP tool lists "my work" or creates submissions. Routes that would back them either do not exist or refuse API keys.
- Workspace service keys cannot be used for MCP.
- The installer has no Claude Code or Codex target.

For the key and webhook basics, see [API and MCP](api-and-mcp.md). For instance settings and God Mode, see [Administration](administration.md). For install problems on the server side, see [Troubleshooting](troubleshooting.md).
