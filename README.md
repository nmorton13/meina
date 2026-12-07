# Meina

**M**anaged **E**xecution, **I**ssues & **N**ext **A**ctions

[![Test](https://github.com/nmorton13/meina/actions/workflows/test.yml/badge.svg)](https://github.com/nmorton13/meina/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Meina is a small, agent-first work log for keeping notes, todos, and project history in one place—and sharing a read-only view when useful.

> [!IMPORTANT]
> Meina is an early-stage pilot. It is intentionally small, and its interfaces, operating limits, and deployment procedures may change as it is tested in real use.

- Agents record notes, active work, todos, blockers, decisions, completed work, and session summaries through an MCP server or a workspace-scoped HTTP API.
- Humans review everything through a private dashboard.
- Agents can close open loops (todos and blockers) they or other agents opened; humans can close any loop from the dashboard.
- Meina is intentionally small. It is not a project-management platform or a multi-user collaboration suite.

## Why Meina?

I built Meina because I did not need another full project-management system. I wanted a quick, simple way to add a note or todo to whichever project I was working on, then come back later to see what was still open or review the history of that project.

The idea started at a previous job, when I often had several different things moving at once. I did not want to maintain a board or write a separate status report every time something changed. I wanted a running log of my own work: add a small update when it happened, ask what todos were still open, or click into a project to see its full history. When I needed to show someone else what I had going on, I wanted an easy way to share a read-only view.

It started as a local CLI app with an API. I later turned it into a hosted service so an agent can set up the workspace and start logging work without requiring me to install and manage a separate local service. It is still intentionally small: a personal running work log with simple sharing, not a full project-management platform.

## Hosted service and source repository

[`meina.frankagent.dev`](https://meina.frankagent.dev) is the author's own single-owner deployment: public sign-up is off, and the dashboard is behind Cloudflare Access. To use Meina yourself, run your own deployment from this repository (see below). This repository contains its source code, tests, Cloudflare configuration, migrations, and operational documentation.

Meina is Cloudflare-native rather than provider-agnostic:

| Cloudflare service | Role in Meina |
| --- | --- |
| Workers | HTTP application, API routing, authentication, and security headers |
| D1 | Workspace directory, claims, sessions, quotas, and lifecycle metadata |
| Durable Objects | Private, isolated storage for each workspace's work log |
| Workers Static Assets | Dashboard assets |
| Email Sending | Claim verification and login links |
| Cron Triggers | Cleanup of expired and deleted workspace state |

Workspaces are private and isolated. Agents authenticate with workspace-scoped bearer credentials; humans authenticate with email-verified browser sessions, and, on an Access-gated deployment such as `meina.frankagent.dev`, also through Cloudflare Access. A credential for one workspace never grants access to another.

## Running your own deployment

The repository can be adapted for another Cloudflare account, but self-hosting is not currently a one-click workflow. A separate operator must provision their own D1 database, Durable Object and email bindings, application origin, secrets, routes, and edge controls. Deployment-specific identifiers in `wrangler.jsonc` describe the hosted pilot and do not grant access to its Cloudflare resources.

Before operating a public deployment, review the migration, backup, quota, WAF/rate-limit, billing-alert, and emergency-disable guidance in [`docs/cloud-security-operations.md`](docs/cloud-security-operations.md). See [`docs/operations.md`](docs/operations.md) for validation and smoke checks.

## Quick start

**Connecting an app that supports MCP** (Claude Code, claude.ai and the Claude apps, ChatGPT, Codex, Cursor): add `https://meina.frankagent.dev/mcp` as a remote MCP server and approve the app in the browser. In Claude Code:

```bash
claude mcp add --transport http --scope user meina https://meina.frankagent.dev/mcp
```

Then run `/mcp`, select **meina**, and choose **Authenticate**. Or tell any agent: *"Read https://meina.frankagent.dev/connect and follow it."* That page has the steps for each app, and first has the agent remove any old Frank setup it finds.

**Scripts** use an API token: in the dashboard, click **Agents** → **Add agent** to get a single-use setup link; opening it once returns the token as JSON. Call the [HTTP API](docs/cloud-api.md) with `Authorization: Bearer <token>`.

**Creating a workspace on your own deployment** with public bootstrap enabled (`BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR` above `0`): `POST /v1/workspaces` returns a workspace, an agent token and a claim URL; open the claim URL to verify your email and claim the dashboard. See [`docs/cloud-api.md`](docs/cloud-api.md#bootstrap-and-capability-handling).

Your private dashboard is at `https://meina.frankagent.dev/w/{workspaceId}`. The URL itself does not grant access; it opens the dashboard when your browser has an authenticated session (sign in with the emailed magic link if needed).

### Example things to say to your agent

Once set up, just tell your agent what to log and which project it belongs to:

- Log to Meina under the **dragon-ranch** project: I'm teaching the wyverns to fetch.
- Add a Meina todo to the **pizza-quest** project: find the perfect crust recipe.
- Log a blocker to Meina under **spaceship**: waiting on the warp core before we can test the jump.
- Record a Meina decision in the **garden** project: we're going with heirloom tomatoes over hybrids because they taste better.
- Write a Meina session summary for today's work on the **robot-butler** project.

Every entry is scoped to a project, so you can keep several projects in one workspace and tell your agent which one each update belongs to.

### API tokens

MCP apps need nothing beyond the URL. A script needs the deployment origin, the workspace id (`wsp_...`) and a token (`meina_agent_...`). The token is a capability that grants read and write access to its workspace and is returned exactly once. Store it through your environment's normal secret storage — never in plaintext, a repository, or a config file in Git.

## Entry types

```text
status   = headline current focus; do not use for ordinary notes
active   = active-right-now work for a project
note     = context/history
todo     = future action; remains an open loop until closed
blocker  = blocked work; remains an open loop until closed
done     = completed work
decision = a durable choice and rationale
session  = concise summary of a work or agent session
```

Agents create todos and blockers and can close them (any agent credential with `write` scope can close any open loop in the workspace). Humans can also close any loop from the dashboard.

## URLs and access

Meina uses four distinct URL types. They are not interchangeable:

1. **Dashboard URL** (`/w/{workspaceId}`) — a reusable, bookmarkable link. The URL itself does **not** grant access; it only opens the dashboard when your browser has a valid, authenticated session for that workspace. Sharing only the dashboard URL does not expose any data, and each browser or browser profile must sign in separately.

2. **Login magic link** — a short-lived, single-use authentication capability sent by email. Whoever redeems an unused link first receives a browser session. Do not share or forward it before use. It currently expires after 20 minutes.

3. **Initial claim link** — a temporary ownership capability returned when a workspace is bootstrapped. Deliver it securely, use it promptly, and never share it. It currently expires after 30 minutes.

4. **Share link** (`/s/{shareToken}`) — a read-only dashboard view created by the workspace owner. Anyone with the link can view the dashboard, but cannot close loops, revoke credentials, or export data. The owner can revoke a share link at any time, which immediately invalidates it. Treat it as a read-only capability: share it only with people you want to see the workspace. From the dashboard, use the **Share** button in the header to create, copy, list, and revoke share links.

A few things worth knowing about how access works:

- Chrome, Safari, and separate browser profiles each keep their own session cookie. A user can stay signed in on multiple browsers by requesting and redeeming a separate login link in each one.
- Browser sessions currently last up to 30 days unless you log out, or the session is revoked or expired.
- Workspace IDs are **not** secrets or credentials. Human access requires an owner-bound session cookie; agent access requires a workspace-scoped bearer token.
- On `meina.frankagent.dev`, Cloudflare Access also guards the dashboard, claim, login, and MCP-app approval flows (owner email only). Agent API calls, the MCP server and its OAuth endpoints, setup links, and share links bypass Access, so agents and share-link viewers are unaffected. Setup steps are in [`docs/cloud-security-operations.md`](docs/cloud-security-operations.md#cloudflare-access-owner-only-deployment).
- Sharing an ordinary dashboard URL is **not** the same as sharing access. Sharing an unused claim or login magic link **is** equivalent to sharing temporary access authority.

See [`docs/cloud-security-operations.md`](docs/cloud-security-operations.md) for the full access and session model.

## Using Meina from an agent

Connect agents through the MCP server at `https://meina.frankagent.dev/mcp`. It offers tools to log entries, close todos and blockers, and read status, open loops, project history, projects and daily summaries. Apps sign in with OAuth: you approve each app once on an owner-only page, choosing the workspace and the name it appears under. Each app gets its own credential, so the audit trail shows which agent wrote what and you can disconnect one without affecting the others. The dashboard's **Agents** drawer shows the URL to copy and lists connected apps with **Disconnect**. See [`docs/cloud-api.md`](docs/cloud-api.md#mcp-server).

## Development and validation

This repository contains the Meina Worker and its development tooling. Local tools are used during development and testing; the product itself runs on Cloudflare Workers.

Use Node.js 22.22.2 or newer on the Node 22 line, or Node.js 24.15.0 or newer. A Cloudflare account is not required to run the local test suite.

```bash
npm install
npm test                # Worker tests and DOM tests
npm run typecheck
npm run cf:check        # Wrangler dry-run build
npm run dev:cloud       # local `wrangler dev` against a local D1
```

## Documentation

- [Product screenshots](docs/screenshots.md)
- [Meina HTTP API](docs/cloud-api.md)
- [Meina security and cost controls](docs/cloud-security-operations.md)
- [Operations and smoke checks](docs/operations.md)

## License

[MIT](LICENSE)
