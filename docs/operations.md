# Operations and smoke checks

For Meina deployment, abuse controls, billing alerts, WAF rules, and the emergency-disable checklist, also follow [`cloud-security-operations.md`](cloud-security-operations.md).

Run these checks after a Meina (Managed Execution, Issues & Next Actions) change and after restoring a database. For schema or storage changes, first follow the D1 backup procedure in [`cloud-security-operations.md`](cloud-security-operations.md).

## Repository checks

From the repository:

```bash
npm install
# Worker and DOM test suites
npm test
npm run typecheck
# Wrangler dry-run build
npm run cf:check
npm audit --omit=dev
```

`npm run cf:check` produces a dry-run build and confirms the Worker bundles without deploying.

## Local development Worker

For local iteration, run the Worker against a local D1 with `wrangler dev --local`:

```bash
npm run dev:cloud
```

The Worker test suite runs inside `workerd` with local D1, Durable Objects and KV, so `npm test` covers the Worker's routes, OAuth and MCP flows without `wrangler dev`.

## Running-service checks

Set the base URL for the Meina deployment being checked:

```bash
export MEINA_BASE="https://<your-meina-domain>"
```

Check the health endpoint, the OAuth discovery document, and that `/mcp` asks for a token:

```bash
curl -fsS "$MEINA_BASE/health"
curl -fsS "$MEINA_BASE/.well-known/oauth-authorization-server"
# Expect HTTP 401 when unauthenticated
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$MEINA_BASE/mcp"
```

Open the dashboard in a browser and verify a workspace can be claimed, that claim/login email verification works, and that a todo/blocker created by an agent can be closed from the dashboard. To check an MCP app end to end, call `get_status` from a connected app.

## Before publishing

In addition to `npm test`, audit tracked files and Git history for API tokens, agent credentials, private hostnames, email addresses, and real work-log data. Confirm `.env`, runtime state, `.wrangler`, generated agent runtime directories, and any D1 exports or backups are not tracked.
