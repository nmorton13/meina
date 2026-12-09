# Meina

**M**anaged **E**xecution, **I**ssues & **N**ext **A**ctions

[![Test](https://github.com/nmorton13/meina/actions/workflows/test.yml/badge.svg)](https://github.com/nmorton13/meina/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Meina is a small, agent-first work log for keeping notes, todos, blockers, and project history in one place—and sharing a read-only view when useful.

![Meina dashboard showing current status, open loops, active projects, and recent activity](docs/assets/screenshots/dashboard-expanded-demo.png)

> [!IMPORTANT]
> Meina is an early-stage pilot. It is intentionally small, and its interfaces, operating limits, and deployment procedures may change as it is tested in real use.

- Agents record notes, active work, todos, blockers, decisions, completed work, and session summaries through an MCP server (OAuth 2.1) or a workspace-scoped HTTP API.
- Humans review everything through a private dashboard with five built-in color themes and blocker-highlighted open loops.
- Agents can close open loops (todos and blockers) they or other agents opened; humans can close any loop from the dashboard.
- Meina is intentionally small. It is not a project-management platform or a multi-user collaboration suite.

## Why Meina?

I built Meina because I did not need another full project-management system. I wanted a quick, simple way to add a note or todo to whichever project I was working on, then come back later to see what was still open or review the history of that project.

The idea started at a previous job, when I often had several different things moving at once. I did not want to maintain a board or write a separate status report every time something changed. I wanted a running log of my own work: add a small update when it happened, ask what todos were still open, or click into a project to see its full history. When I needed to show someone else what I had going on, I wanted an easy way to share a read-only view.

It started as a local CLI app with an API. I later turned it into a hosted service so an agent can set up the workspace and start logging work without requiring me to install and manage a separate local service. It is still intentionally small: a personal running work log with simple sharing, not a full project-management platform.

## Architecture and hosted pilot

[`meina.frankagent.dev`](https://meina.frankagent.dev) is the author's own single-owner deployment: public sign-up is off, and the dashboard is behind Cloudflare Access. To use Meina yourself, run your own deployment from this repository.

Meina is Cloudflare-native rather than provider-agnostic:

| Cloudflare service | Role in Meina |
| --- | --- |
| Workers | HTTP application, API routing, authentication, and security headers |
| D1 | Workspace directory, claims, sessions, quotas, and lifecycle metadata |
| Durable Objects | Private, isolated SQLite storage for each workspace's work log |
| KV | MCP OAuth clients, grants, and tokens (`OAUTH_KV`) |
| Workers Static Assets | Dashboard CSS and browser scripts |
| Email Sending | Claim verification and login links |
| Cron Triggers | Cleanup of expired and deleted workspace state |

Workspaces are private and isolated. Agents authenticate with workspace-scoped bearer credentials (or OAuth through MCP); humans authenticate with email-verified browser sessions and, on an Access-gated deployment, also through Cloudflare Access. A credential for one workspace never grants access to another.

## Local development and running your own deployment

### Prerequisites

- **Node.js** `22.22.2+` (on the Node 22 line) or `24.15.0+`. No Cloudflare account is needed to run the local test suite or `wrangler dev`.
- **Cloudflare Workers Paid plan** to deploy to production (required for SQLite Durable Objects and Email Sending).

### Step zero: clone and validate locally

```bash
git clone https://github.com/nmorton13/meina.git
cd meina
npm install

# Run Worker and DOM test suites (no Cloudflare account required)
npm test

# Typecheck and verify the Worker bundle without deploying
npm run typecheck
npm run cf:check

# Start a local Worker against local D1/DO/KV state
npm run dev:cloud
```

### Deploying to your own Cloudflare account

`wrangler.jsonc` contains the identifiers for the author's hosted pilot; they do not grant access to that account, and you must replace them with your own before running `npx wrangler deploy`:

- `name` — your Worker name (do not rename it after creating workspaces; Durable Objects are tied to the Worker name)
- `routes[0].pattern` — your custom domain (for example `meina.example.com`)
- `vars.APP_ORIGIN` — your deployment origin (`https://meina.example.com`)
- `vars.EMAIL_FROM` and `send_email[0].allowed_sender_addresses` — your verified sender address
- `d1_databases[0].database_name` and `database_id` — your D1 database
- `kv_namespaces[0].id` — your KV namespace for `OAUTH_KV`

Follow the full deployment sequence, secrets list (`BOOTSTRAP_TOKEN`, Access secrets), D1 migration steps, and cost/abuse controls in [`docs/cloud-security-operations.md#deployment-sequence`](docs/cloud-security-operations.md#deployment-sequence).

## Connecting an agent

Once your deployment is live at `https://<your-meina-domain>`:

### MCP apps (recommended)

Apps that support remote MCP over Streamable HTTP (Claude Code, claude.ai and the Claude apps, ChatGPT, Codex, Cursor) connect to `https://<your-meina-domain>/mcp` and sign in with OAuth 2.1—no manual token or config file required.

In Claude Code:

```bash
claude mcp add --transport http --scope user meina https://<your-meina-domain>/mcp
```

Then run `/mcp`, select **meina**, and choose **Authenticate**. You approve each app once in the browser, choosing the workspace and the label it appears under. Each app gets its own revocable credential, listed under the dashboard's **Agents** drawer.

You can also point any agent at your deployment's built-in setup guide:

> *"Read `https://<your-meina-domain>/connect` and follow it."*

### Scripts and API tokens

For scripts, open your dashboard at `https://<your-meina-domain>/w/{workspaceId}`, click **Agents** → **Add agent** to mint a single-use setup link, and open it once to receive the bearer token (`meina_agent_...`) as JSON. Call the [HTTP API](docs/cloud-api.md) with `Authorization: Bearer <token>`.

To create a workspace via the API (when `BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR` is above `0` or with your operator `Bootstrap-Token`), send `POST /v1/workspaces` to receive a workspace ID, initial agent token, and one-time claim URL. See [`docs/cloud-api.md#bootstrap-and-capability-handling`](docs/cloud-api.md#bootstrap-and-capability-handling).

Store bearer tokens through your environment's secret storage—never in plaintext, a repository, or a config file in Git.

### Example things to say to your agent

Once connected, tell your agent what to log and which project it belongs to:

- Log to Meina under the **dragon-ranch** project: I'm teaching the wyverns to fetch.
- Add a Meina todo to the **pizza-quest** project: find the perfect crust recipe.
- Log a blocker to Meina under **spaceship**: waiting on the warp core before we can test the jump.
- Record a Meina decision in the **garden** project: we're going with heirloom tomatoes over hybrids because they taste better.
- Write a Meina session summary for today's work on the **robot-butler** project.

Every entry is scoped to a project, so you can keep several projects in one workspace and inspect any project's full history from the dashboard.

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
4. **Share link** (`/s/{shareToken}`) — a read-only dashboard view created by the workspace owner. Anyone with the link can view the dashboard, but cannot close loops, revoke credentials, or export data. The owner can revoke a share link at any time from the dashboard's **Share** drawer.

A few things worth knowing about how access works:

- Chrome, Safari, and separate browser profiles each keep their own session cookie. A user can stay signed in on multiple browsers by requesting and redeeming a separate login link in each one.
- Browser sessions currently last up to 30 days unless you log out, or the session is revoked or expired.
- Workspace IDs are **not** secrets or credentials. Human access requires an owner-bound session cookie; agent access requires a workspace-scoped bearer token or MCP OAuth grant.
- On an Access-gated deployment (`ACCESS_REQUIRED=true`), Cloudflare Access also guards the dashboard, claim, login, and MCP-app approval flows. Agent API calls, the MCP server and its OAuth endpoints, setup links, and share links bypass Access, so agents and share-link viewers are unaffected. Setup steps are in [`docs/cloud-security-operations.md#cloudflare-access-owner-only-deployment`](docs/cloud-security-operations.md#cloudflare-access-owner-only-deployment).

See [`docs/cloud-security-operations.md`](docs/cloud-security-operations.md) for the full access and session model.

## Documentation

- [Product screenshots](docs/screenshots.md)
- [Meina HTTP API & MCP tools](docs/cloud-api.md)
- [Meina security and cost controls](docs/cloud-security-operations.md)
- [Operations and smoke checks](docs/operations.md)

## License

[MIT](LICENSE)
