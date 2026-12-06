# Meina security and cost controls

Meina (Managed Execution, Issues & Next Actions) isolates each workspace with workspace-bound agent credentials and human ownership sessions. Agent, claim, verification, login, and browser-session credentials are stored as hashes. Claim and magic-link capabilities are placed in URL fragments, then exchanged through same-origin JSON POST requests; fragments are removed from browser history by the page scripts.

## The four URL types and session model

Meina uses four distinct URL types with very different properties:

| Type | Example | Expires | Reusable | Grants access? |
| --- | --- | ---: | ---: | --- |
| **Dashboard URL** | `/w/{workspaceId}` | never (bookmark) | yes | No — only opens the dashboard with a valid session |
| **Login magic link** | `/login#token=…` | 20 minutes | no (single-use) | Yes, a temporary browser session to whoever redeems it first |
| **Initial claim link** | `/claim#token=…` | 30 minutes | no (single-use) | Yes, temporary ownership of a new workspace |
| **Agent setup link** | `/a/{setupToken}` | 60 minutes | no (single-use) | Yes, a workspace-scoped write credential to whoever redeems it first |
| **Share link** | `/s/{shareToken}` | 30 days | yes (until revoked) | Yes, a read-only dashboard view |

Key properties of access control:

- A **dashboard URL does not grant access**. It requires a valid, authenticated browser session for that workspace (an owner-bound `meina_session` cookie). Sharing only the dashboard URL does not expose any workspace data.
- A **login magic link** is a short-lived, single-use authentication capability sent by email. Whoever redeems an unused link first receives a browser session. It must not be shared or forwarded before use, and it currently expires after 20 minutes.
- An **initial claim link** is a temporary ownership capability returned during workspace bootstrap. It must be delivered securely, used promptly, and never shared. It currently expires after 30 minutes.
- An **agent setup link** is a short-lived, single-use capability that grants whoever redeems it first a workspace-scoped write credential. It is minted by the owner from the **Agents** dashboard drawer and pasted into a new agent; it must be delivered securely and never shared. It currently expires after 60 minutes.
- A **share link** is a read-only dashboard view created by the workspace owner. It authorizes only the read-only shared view — it can never close loops, revoke credentials, or export data. The owner can revoke a share token at any time, which immediately invalidates the link. Treat it as a read-only capability.
- Chrome, Safari, and separate browser profiles each keep their own session cookie. A user can remain signed in on multiple browsers by requesting and redeeming a separate login link in each browser.
- Browser sessions currently last up to 30 days unless the user logs out or the session is revoked or expired.
- **Workspace IDs are not secrets or authentication credentials.** They are opaque identifiers, not capabilities. Human access requires an owner-bound session cookie; agent access requires a workspace-scoped bearer token.
- Sharing an ordinary dashboard URL is **not** equivalent to sharing access. Sharing an unused claim or login magic link **is** equivalent to sharing temporary access authority. Sharing a share link grants read-only access until it is revoked or expires.

## Cloudflare Access (owner-only deployment)

The hosted deployment at `meina.frankagent.dev` has a single owner. Cloudflare Access sits in front of everything a human uses, and agents keep using workspace-scoped bearer tokens with no Access involvement. Two controls work together:

1. **Edge:** two Access applications on the same hostname. Access picks the most specific matching path, so the bypass application wins for agent paths.
2. **Worker:** with `ACCESS_REQUIRED="true"` (set in `wrangler.jsonc`), `src/cloud/access.ts` verifies the Access JWT itself (signature, issuer, audience, expiry, allowed email) on every human-authenticated request: everything that calls `requireHuman`, plus `POST /v1/claims`, `/v1/claim-sessions`, `/v1/login-links`, and `/v1/login-sessions`, which are checked before rate limiting or email. It reads the `Cf-Access-Jwt-Assertion` header on protected paths and the `CF_Authorization` cookie on bypassed ones, so the dashboard's same-origin calls to `/v1/workspaces/*` are still tied to the Access identity. A Meina session cookie alone is not enough, and neither is an Access identity alone. If `ACCESS_REQUIRED` is `"true"` and a secret is missing, owner routes fail closed with `503`; agent routes keep working.

| Access application | Destinations | Policy |
| --- | --- | --- |
| `meina` | `meina.frankagent.dev` (whole host) | **Allow** → Emails → the owner's email |
| `meina agents (bypass)` | `meina.frankagent.dev/v1/workspaces`, `/a`, `/s`, `/skills`, `/assets`, `/health`, and for the MCP server `/mcp`, `/token`, `/register`, `/.well-known`, `/connect` | **Bypass** → Everyone |

What each path is for:

- `/v1/workspaces/*`: the agent API (bearer token) and the dashboard's JSON calls (Meina session cookie plus the Access cookie, checked by the Worker). This prefix also matches `POST /v1/workspaces` (sign-up), which Access cannot separate by method, so public sign-up is turned off in the Worker with `BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR="0"`. Operator bootstrap with `Bootstrap-Token` still works.
- `/a/*`: single-use agent setup links redeemed by a new agent.
- `/s/*`: read-only share links, for viewers without an Access login. `/assets/*` serves the stylesheet those pages need.
- `/skills/*` and `/health`: the hosted skill and helper, and the uptime check.
- `/mcp`, `/token`, `/register`, `/.well-known/*`, `/connect`: the MCP server, its OAuth endpoints, and the markdown setup guide agents read. `/mcp` accepts only OAuth access tokens; registering a client grants nothing until the owner approves it on `/authorize`.

Everything else (`/`, `/agent-setup`, `/w/*`, `/claim`, `/verify`, `/login`, `/authorize` (MCP app consent), and the claim/login POSTs) is behind the `meina` application. `/authorize` must stay there: it is where the owner approves an app.

### Setup

1. Zero Trust → Access → Applications → **Add** → **Self-hosted**: name `meina agents (bypass)`, add the destinations above, policy **Bypass** → Everyone. Create this one first so agents never see an Access login.
2. Add a second self-hosted application named `meina` for `meina.frankagent.dev` with no path, policy **Allow** → Emails → the owner's email. Set the session duration to match how often you want to re-enter an Access code (for example 1 week). Copy its **Application Audience (AUD) tag**.
3. Check that agents still work (`meina.sh remote-check`, or an MCP app's `get_status`) and that opening the dashboard asks for Access.
4. Set the Worker secrets: `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD` (the `meina` app's AUD tag), and `ACCESS_ALLOWED_EMAILS` (the owner's email; comma-separated if more than one).
5. Deploy the Worker with `ACCESS_REQUIRED="true"` and `BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR="0"`.
6. Smoke-test: the dashboard loads after Access and Meina sign-in; an agent can write and read; a share link opens in a private window without Access; `curl` to `/v1/login-links` without Access returns `403`.

**Rollback:** set `ACCESS_REQUIRED` to `"false"` and redeploy. This turns off only the Worker check; the Access applications can stay. Deleting the `meina` application while `ACCESS_REQUIRED` is `"true"` locks the owner out (every owner request returns `403`) but does not affect agents.

If the owner sees *"Sign in through Cloudflare Access"* in the dashboard, the Access session has expired: reload the page to sign in again.

### Moving the app from `frankagent.dev` to `meina.frankagent.dev`

`APP_ORIGIN` is `https://meina.frankagent.dev`, and `LEGACY_ORIGINS` lists `https://frankagent.dev`. While both hostnames route to the Worker:

- On the old hostname, `GET` on `/`, `/w/{id}`, `/claim`, `/verify`, `/login`, and `/agent-setup` returns a `308` redirect to the same path on `meina.frankagent.dev`. Browsers keep the `#token=` fragment, so claim and login links still work.
- Agent API calls, setup links, share links, the skill, and `/health` keep answering on the old hostname, so agents whose base URL still says `https://frankagent.dev` keep working until their config is updated.
- The old hostname needs **no** Access applications. Every owner route there either redirects or, for the claim/login POSTs and dashboard JSON, is refused with `403` by the Worker's Access check, because no Access JWT reaches it.
- New setup, share, and claim links use `meina.frankagent.dev`. Share links issued before the move keep working while the old hostname routes to the Worker.

Order:

1. Both hostnames are listed as Custom Domains in `wrangler.jsonc` `routes`, so `wrangler deploy` attaches `meina.frankagent.dev` (DNS record and certificate included) and keeps `frankagent.dev`. Check the deploy output lists both. If the bare domain is attached as a zone route rather than a Custom Domain, change it in the dashboard first, or the deploy may fail on the existing DNS record.
2. Create the Access applications above on `meina.frankagent.dev`, then set the Access secrets.
3. Deploy. Sign in once at `https://meina.frankagent.dev/w/{workspaceId}` (browser sessions are per hostname) and update bookmarks.
4. In each script agent's `meinarc`, change `MEINA_BASE` to `https://meina.frankagent.dev`, then run `meina.sh skill-update` and `meina.sh remote-check`. MCP apps should be connected to `https://meina.frankagent.dev/mcp` directly.
5. When no agent uses the old hostname (the dashboard's **Agents** drawer shows last use), detach it from the Worker or point it at a landing page, and remove it from `LEGACY_ORIGINS`.

## Application limits

The defaults in `wrangler.jsonc` are conservative pilot limits and can be changed before deployment:

| Variable | Default | Scope |
| --- | ---: | --- |
| `BOOTSTRAP_QUOTA_PER_HOUR` | 10 | absolute all-mode creation circuit/hour |
| `BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR` | 0 | public creation/hour (0 = public sign-up off, as on the owner-only hosted deployment); keep below `BOOTSTRAP_QUOTA_PER_HOUR` to leave operator headroom |
| `BOOTSTRAP_CLIENT_CEILING` | 5 | public creation per client/hour |
| `BOOTSTRAP_PUBLIC_TOTAL_CEILING` | 80 | retained public workspaces |
| `BOOTSTRAP_TOTAL_CEILING` | 20 | all retained workspaces |
| `LOGIN_CLIENT_CEILING` / `LOGIN_GLOBAL_CEILING` | 20 / 200 | login requests/hour |
| `CLAIM_CLIENT_CEILING` / `CLAIM_GLOBAL_CEILING` | 20 / 200 | claim requests/hour |
| `EMAIL_RECIPIENT_CEILING` / `EMAIL_GLOBAL_CEILING` | 3 / 50 | claim plus login emails/hour |
| `AGENT_CREDENTIAL_MINUTE_CEILING` | 120 | requests per agent credential/minute |
| `HUMAN_SESSION_MINUTE_CEILING` | 120 | requests per browser session/minute |
| `WORKSPACE_MINUTE_CEILING` | 240 | aggregate agent + human requests per workspace/minute |
| `WORKSPACE_WRITE_HOUR_CEILING` | 1000 | agent writes per workspace/hour |
| `USER_WORKSPACE_CEILING` | 5 | workspaces per verified human |
| `WORKSPACE_ENTRY_CEILING` | 10000 | retained entries per workspace |
| `WORKSPACE_PROJECT_CEILING` | 1000 | retained projects per workspace |
| `WORKSPACE_ALIAS_CEILING` | 20000 | retained project aliases per workspace |
| `WORKSPACE_PROJECT_EVENT_CEILING` | 10000 | retained lifecycle audit events per workspace |
| `SUMMARY_ENTRY_CEILING` | 200 | target-date rows considered per summary; heavy structured JSON is not selected |
| `COLLECTION_RESPONSE_BYTE_CEILING` | 524288 | entry/open/status/history response budget |
| `SUMMARY_OUTPUT_BYTE_CEILING` | 262144 | summary body bytes |
| `SUMMARY_RESPONSE_BYTE_CEILING` | 524288 | whole summary response budget |
| `EXPORT_ENTRY_CEILING` / `EXPORT_RESPONSE_BYTE_CEILING` | 100 / 1048576 | bounded export rows/response |
| `CLEANUP_BATCH_SIZE` | 20 | abandoned workspaces processed per cron |
| `DELETED_WORKSPACE_RETENTION_DAYS` | 30 | incident-review tombstone retention |

Application limits still execute Worker code and some D1 operations. They are not a substitute for Cloudflare edge controls.

## Manual Cloudflare dashboard checklist

These are account/dashboard actions and are deliberately **not configured by this repository**:

- [ ] Create edge rate-limiting/WAF rules for `POST /v1/workspaces`, `/v1/claims`, `/v1/login-links`, `/v1/claim-sessions`, and `/v1/login-sessions` before requests reach the Worker. On an owner-only deployment, Cloudflare Access already blocks all of these except `POST /v1/workspaces`, which the Worker refuses while public sign-up is off.
- [ ] Add a broader request-rate rule for `/v1/workspaces/*`, with stricter treatment for mutation methods.
- [ ] Challenge suspicious public signup/authentication traffic with Turnstile or a managed challenge if public onboarding is enabled.
- [ ] Restrict or disable the `workers.dev` route when the custom domain is authoritative.
- [ ] Configure billing alerts and usage notifications for Workers, D1, Durable Objects, Email Routing/Sending, and outbound bandwidth.
- [ ] Set lower warning thresholds than the maximum acceptable monthly spend.
- [ ] Document an emergency control: disable public bootstrap (`BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR=0`; set `BOOTSTRAP_QUOTA_PER_HOUR=0` to disable all creation), disable email (`EMAIL_ENABLED=false`), and, if necessary, route/block traffic at the edge.
- [ ] Preserve an operator-only way to update variables/secrets during an incident.
- [ ] Review sampled logs without recording authorization headers, cookies, email bodies, or URL fragments.
- [ ] Test restoration and D1 backup procedures before schema migrations.

## Deployment identifiers

Two Cloudflare resource names in the hosted pilot predate the name Meina and
stay as they are: the Worker is `frank-cloud`, and the D1 database is
`frank-cloud-directory`. Do not rename the Worker: its Durable Objects (every
workspace's work log) are tied to the Worker name, and a renamed Worker starts
with empty storage. The KV namespace for MCP OAuth is `meina-oauth`.

This document is generic; commands that touch Cloudflare state use the D1
database **binding name** in place of an account-specific value. In the hosted
pilot, the binding is `frank-cloud-directory` (matched in `wrangler.jsonc` by
`binding: "DIRECTORY"`). Substitute your own D1 binding name when operating
another deployment. Wherever a code block below shows a command with a literal
database name, replace it with your binding. For convenience, set it once and
reuse in a shell:

```bash
export MEINA_D1="frank-cloud-directory"   # your D1 binding name
```

All other options, `vars`, quota ceilings, secret names (`BOOTSTRAP_TOKEN`,
`EMAIL_*`), and the edge/billing procedures below are deployment-agnostic.

## D1 backup and recovery

Before a remote migration, create an operator-local SQL export and record the current Time Travel bookmark:

```bash
mkdir -p .tmp/backups
npx wrangler d1 export "$MEINA_D1" --remote --output ".tmp/backups/${MEINA_D1}-before-$MEINA_MIGRATION.sql"
npx wrangler d1 time-travel info "$MEINA_D1"
```

Keep the export private and capture the full `time-travel info` output in the incident/deployment record. To restore by bookmark:

```bash
npx wrangler d1 time-travel restore "$MEINA_D1" --bookmark=<bookmark>
```

A restore is destructive, overwrites database state, and cancels in-flight queries and transactions. Time Travel retention depends on the Cloudflare plan, so confirm the available bookmark before migration. See Cloudflare's official [D1 import/export documentation](https://developers.cloudflare.com/d1/best-practices/import-export-data/) and [Time Travel documentation](https://developers.cloudflare.com/d1/reference/time-travel/).

## Live quota diagnostics and repair

Live quota reconciliation is upward-only so cleanup cannot erase a bootstrap reservation that has incremented a counter but has not yet written its durable pending row. An abrupt Worker stop in that small window can therefore conservatively consume capacity until an operator repairs it; this fails closed instead of allowing the workspace ceiling to be exceeded. Normal workspace deletion and expired durable reservations decrement the fixed counters automatically.

Inspect counters and their authoritative lower bounds with remote D1 queries:

```bash
npx wrangler d1 execute "$MEINA_D1" --remote --command \
  "SELECT bucket, count FROM bootstrap_quota WHERE bucket IN ('live','live:public') ORDER BY bucket"
npx wrangler d1 execute "$MEINA_D1" --remote --command \
  "SELECT state, bootstrap_mode, COUNT(*) AS count FROM workspaces GROUP BY state, bootstrap_mode ORDER BY state, bootstrap_mode"
npx wrangler d1 execute "$MEINA_D1" --remote --command \
  "SELECT bootstrap_mode, COUNT(*) AS count FROM bootstrap_idempotency WHERE status='pending' AND quota_reserved=1 AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=bootstrap_idempotency.workspace_id) GROUP BY bootstrap_mode"
```

Only repair downward during an incident window: first set both bootstrap hourly ceilings to `0` (or block `POST /v1/workspaces` at the edge), wait for in-flight requests to finish, take the D1 export/bookmark above, then recompute the fixed rows:

```bash
npx wrangler d1 execute "$MEINA_D1" --remote --command \
  "UPDATE bootstrap_quota SET count=(SELECT COUNT(*) FROM workspaces WHERE state IN ('unclaimed','active'))+(SELECT COUNT(*) FROM bootstrap_idempotency bi WHERE bi.status='pending' AND bi.quota_reserved=1 AND bi.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=bi.workspace_id)) WHERE bucket='live'; UPDATE bootstrap_quota SET count=(SELECT COUNT(*) FROM workspaces WHERE state IN ('unclaimed','active') AND bootstrap_mode='public')+(SELECT COUNT(*) FROM bootstrap_idempotency bi WHERE bi.status='pending' AND bi.quota_reserved=1 AND bi.bootstrap_mode='public' AND bi.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=bi.workspace_id)) WHERE bucket='live:public'"
```

Re-enable bootstrap only after re-running the diagnostic queries. Never force counters downward while creation traffic is allowed.

## Bootstrap token (`BOOTSTRAP_TOKEN`)

`BOOTSTRAP_TOKEN` is the operator secret that authorizes the `Bootstrap-Token` header for creating workspaces. Provision it as a Cloudflare secret (never a plaintext `vars` entry), and use at least 128 bits of entropy (for example `openssl rand -hex 32`, which is 256 bits). A weak token (e.g. 32 bits) is unnecessary exposure: a distributed client could brute-force operator-mode creation, though the global 10/hour and live-100 circuits still bound the outcome.

It is **not** part of authentication for workspaces that already exist. Agent credentials, claim/verification/login tokens, and browser sessions are random values stored as plain SHA-256 hashes and verified against that literal value; they do not depend on `BOOTSTRAP_TOKEN`. Rotating it therefore does **not** revoke or lose access to any issued credential, session, or workspace.

Rotation side effects (all benign):

- Pending bootstrap idempotency replays are invalidated: a client retrying the same `Idempotency-Key` within the 30-minute claim window gets a new key and a fresh cryptographic login. Re-issue by having the agent bootstrap with a new key.
- Client-IP and email rate-limit hash buckets re-key, so their counters reset (harmless; the global circuits are unaffected).

Rotate any time with `npx wrangler secret put BOOTSTRAP_TOKEN`; secrets take effect immediately and need no redeploy.

## Deployment sequence

1. Export remote D1 and record a Time Travel bookmark using the procedure above.
2. Apply migrations through `0011_oauth_credentials.sql` in numeric order.
   For the MCP server, also create a KV namespace for `OAUTH_KV` (`cf kv namespaces create --title meina-oauth`), put its id in `wrangler.jsonc`, and add `/mcp`, `/token`, `/register` and `/.well-known` to the bypass application before deploying.
3. Verify `BOOTSTRAP_TOKEN` remains a Cloudflare secret, not a Wrangler plaintext variable, and is at least 128 bits.
   On an Access-gated deployment, also verify `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and `ACCESS_ALLOWED_EMAILS` are set as secrets before deploying with `ACCESS_REQUIRED="true"` (see *Cloudflare Access* above).
4. Run `npm run typecheck`, `npm test`, `npm audit --omit=dev`, and `npm run cf:check`.
5. Configure the manual edge and billing controls above.
6. Deploy only after reviewing the configured limits for expected pilot traffic.
7. Smoke-test claim, verification, login, logout, agent read/write, cross-workspace denial, and cleanup.

This release changes claim/login capabilities from query-string IDs to fragment tokens. Links issued by the previous deployment are intentionally incompatible; either allow their 20-minute login and 30-minute claim/verification TTLs to expire before rollout, or notify pilot users that outstanding links must be requested again. Authentication and workspace JavaScript is served with mandatory revalidation to prevent stale clients during this transition.

## Residual risks

At the entry ceiling, closing an existing todo/blocker remains available, but Meina omits the additional convenience `done` audit row rather than exceeding the cap. Summary and export responses include `truncated` metadata whenever configured bounds omit data.

Abandoned workspaces transition to `deleting` before capabilities are revoked and Durable Object data is erased. Failed deletions remain retryable; deleted directory tombstones are cascade-deleted after the configured incident-review retention.

A stolen agent token can act within its workspace until revoked, subject to rate and storage limits. A stolen browser session remains useful until logout, revocation, or its 30-day expiry. Distributed abuse can evade per-client limits, which is why edge WAF/rate limiting and account spend alerts remain required.
