---
title: TaskDesk documentation
nav_order: 1
---

<div class="hero">
  <h1>TaskDesk documentation</h1>
  <p class="lead">TaskDesk is a self-hosted service desk and work-management platform. Staff run projects and triage requests in the agent app. Customers submit and follow requests in a separate portal. One container image serves both.</p>
</div>

## Guides

<div class="cards">
  <a class="card" href="{{ '/guide/install-and-deploy.html' | relative_url }}"><strong>Install and deploy</strong><span>Docker Compose, HTTPS, signed images, upgrade, backup and restore.</span></a>
  <a class="card" href="{{ '/guide/administration.html' | relative_url }}"><strong>Administration</strong><span>First owner, roles, portal, SSO, SCIM, 2FA and email.</span></a>
  <a class="card" href="{{ '/guide/email-and-ses.html' | relative_url }}"><strong>Email and SES</strong><span>Send invitations, sign-in links and notifications through Amazon SES or SMTP.</span></a>
  <a class="card" href="{{ '/guide/entra-sso.html' | relative_url }}"><strong>Entra SSO</strong><span>Single sign-on with Microsoft Entra ID.</span></a>
  <a class="card" href="{{ '/guide/s3-storage.html' | relative_url }}"><strong>S3 storage</strong><span>Keep attachments and files in S3-compatible storage.</span></a>
  <a class="card" href="{{ '/guide/agent-guide.html' | relative_url }}"><strong>Agent guide</strong><span>Projects, work items, triage, time, approvals, reports, knowledge base.</span></a>
  <a class="card" href="{{ '/guide/portal-guide.html' | relative_url }}"><strong>Portal guide</strong><span>Catalogue, submitting and tracking requests, account.</span></a>
  <a class="card" href="{{ '/guide/api-and-mcp.html' | relative_url }}"><strong>API and MCP</strong><span>API keys, the OpenAPI document and the MCP server.</span></a>
  <a class="card" href="{{ '/guide/mcp-clients.html' | relative_url }}"><strong>MCP clients</strong><span>Connect Microsoft 365 Copilot, ChatGPT, Perplexity, Claude and Codex.</span></a>
  <a class="card" href="{{ '/guide/troubleshooting.html' | relative_url }}"><strong>Troubleshooting</strong><span>Start-up, sign-in and upgrade problems.</span></a>
</div>

## Start here

<div class="paths">
  <div class="path">
    <h3>I run the server</h3>
    <ol>
      <li><a href="{{ '/guide/install-and-deploy.html' | relative_url }}">Install and deploy</a></li>
      <li><a href="{{ '/guide/s3-storage.html' | relative_url }}">S3 storage</a></li>
      <li><a href="{{ '/guide/troubleshooting.html' | relative_url }}">Troubleshooting</a></li>
    </ol>
  </div>
  <div class="path">
    <h3>I administer a workspace</h3>
    <ol>
      <li><a href="{{ '/guide/administration.html' | relative_url }}">Administration</a></li>
      <li><a href="{{ '/guide/entra-sso.html' | relative_url }}">Entra SSO</a></li>
      <li><a href="{{ '/guide/email-and-ses.html' | relative_url }}">Email and SES</a></li>
    </ol>
  </div>
  <div class="path">
    <h3>I use TaskDesk</h3>
    <ol>
      <li><a href="{{ '/guide/agent-guide.html' | relative_url }}">Agent guide</a> for staff</li>
      <li><a href="{{ '/guide/portal-guide.html' | relative_url }}">Portal guide</a> for customers</li>
      <li><a href="{{ '/guide/mcp-clients.html' | relative_url }}">MCP clients</a> for assistants</li>
    </ol>
  </div>
</div>

## Two hosts

The agent app and the portal run on different hostnames with separate session cookies. The agent host serves staff screens, `/god-mode` for instance administration and the API under `/api`. The portal host serves customer pages at its root, such as `/requests` and `/catalogue`.

Most features start switched off. An instance administrator turns them on under God Mode, Features, and workspace or project settings can override them where the feature allows.

## Setup checklists

Each guide has a "Before you start" list, numbered steps, a "Check it works" section and a troubleshooting table.

1. [Email and SES](guide/email-and-ses.md): verify a sending identity, create credentials and send a test message.
2. [Entra SSO](guide/entra-sso.md): register the app in Entra and sign in with it.
3. [S3 storage](guide/s3-storage.md): create a bucket and credentials, then upload a test file.
4. [MCP clients](guide/mcp-clients.md): connect ChatGPT, Perplexity, Microsoft 365 Copilot, Claude or Antigravity remotely to `https://<agent-host>/api/mcp` with OAuth sign-in, or register a local stdio client with an API key.
