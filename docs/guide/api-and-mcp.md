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

The full key is shown once, at creation. Both kinds accept an expiry, an IP allowlist and a per-minute rate limit. Revoking a key takes effect immediately and keeps its row for the audit log. Deleting a key opens a pending action that you approve in the browser. God Mode, API keys lists every key on the instance.

Deleting data with a key never happens in one step. A delete request returns `202` with a pending action id, and the key's owner approves it in the web app.

## Webhooks

Each delivery is signed with the webhook secret using HMAC-SHA256. Verify `X-TaskDesk-Signature-V2`, which signs `<X-TaskDesk-Timestamp>.<raw body>`, and reject deliveries whose timestamp is too old to stop replays. `X-TaskDesk-Signature` signs the body alone and is kept for existing consumers. During a secret rotation the `-Previous` headers carry the signature made with the old secret.

## OpenAPI document

The API describes itself at `GET /api/openapi` on the agent host. The endpoint needs no credentials and serves only the schema. The document also covers the SCIM endpoints at `/scim/v2`, which use their own bearer token.

The repository keeps a committed copy at `tests/api-contract/openapi.json`, and CI fails when the running API drifts from it. Regenerate it with `pnpm openapi:write` after an API change.

Some write routes need a browser session and a CSRF token, and a few need fresh step-up verification, so an API key cannot call them. The OpenAPI document marks the routes that accept keys.

## Approvals, users and pending actions

Two areas follow the same pattern as deletion. Approvals are requested with `POST /api/work-items/{key}/approvals` and decided by the named approver with `POST /api/approvals/{id}/decide`. An instance administrator can list accounts with `GET /api/instance/users`. Deactivation (`POST /api/instance/users/{id}/deactivate`) creates a pending action that the same administrator approves in the browser with a fresh verification.

## MCP server

`@taskdesk/mcp` is a stdio MCP server that you run on your own machine and sign in to with an API key. TaskDesk can also serve MCP remotely over HTTPS with OAuth sign-in, see [Remote MCP](#remote-mcp). Turn on `feature.mcp` in God Mode, Features first for either way, because it is off by default.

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

`taskdesk-mcp serve` runs the server directly when you want to test stdio. Tools cover projects, work items, states, comments, labels, relations, time logging, approvals, saved views and imports. Deleting tools only ask TaskDesk to open a pending deletion, and the key's owner approves it in the web app. See `packages/mcp/README.md` for the full package notes.

### Remote MCP

The agent host can serve MCP itself at `https://<agent-host>/api/mcp`, so a client needs only that URL and a browser sign-in. No package and no key to paste. This ships as one set of changes: the remote endpoint, the consent screen, Connected apps in Developer settings, revocation on security events, and a God Mode page for connectors with a kill switch. It is off by default. An instance administrator turns it on in God Mode, MCP, after `feature.mcp`. While it is off, every remote endpoint answers 404.

How it works:

- The client finds the authorization server from the metadata under `/.well-known/` and uses a client an administrator registered in advance. There is no dynamic client registration.
- You sign in on the usual agent sign-in page, with your password and second factor or with Entra. The consent screen at `/agent/oauth/consent` shows the client and offers only capabilities you already hold. It starts read-only. Write access is an opt-in that asks you to confirm your identity again.
- A grant behaves like a personal key that you never see. It never exceeds your own access, and tools you cannot use are hidden. Deletes and approval decisions still wait for you in Pending actions.
- Access tokens last 15 minutes. A refresh token expires after 7 days without use, and every grant ends after 30 days. An administrator can lower these caps but not raise them.
- You see and revoke your grants under Account, Developer, Connected apps. Administrators see all grants in God Mode, MCP, and can revoke them all.
- Closing the browser or signing out keeps your grants, so a closed tab does not break your client. Changing your password, resetting your second factor, signing out everywhere and deactivation revoke them.
- TaskDesk does not ask Entra whether a person still works there. Offboarding relies on SCIM deactivation, and the 30 day cap bounds anything missed.
- The import tools are not available remotely, because they read local files.

Client setup is in [Connect AI clients](mcp-clients.md#remote-setup). No client is listed as supported yet. Each one needs acceptance evidence on the test environment first.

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

4. Check it. Run `claude mcp list`, then `/mcp` inside Claude Code and call the `whoami` tool. A 403 usually means `feature.mcp` is off or the key lacks the capability.

The `@taskdesk/mcp` package is not published to the npm registry yet, so `npx` fails with a 404. Run it from a checkout instead. The runtime image does not include it.

```sh
pnpm install && pnpm --filter @taskdesk/mcp build
claude mcp add taskdesk --scope user \
  --env TASKDESK_API_URL=https://<agent-host> \
  --env TASKDESK_API_KEY=<tdk_key> \
  -- node <checkout>/packages/mcp/dist/index.js serve
```

Switch to the `npx` form once the package is published.
