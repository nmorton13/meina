# Meina HTTP API

Meina (Managed Execution, Issues & Next Actions) is a hosted service on Cloudflare Workers. Responses containing private data use `Cache-Control: no-store` and all routes receive the configured security headers.

## Bootstrap and capability handling

`POST /v1/workspaces` is public when `BOOTSTRAP_TOKEN` is configured, `BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR` is above `0`, and no `Bootstrap-Token` header is supplied. The hosted `meina.frankagent.dev` deployment sets the public quota to `0`, so only operator bootstrap works there. It requires JSON plus a high-entropy `Idempotency-Key`. A valid `Bootstrap-Token` selects operator provisioning. The response contains a workspace ID, agent credential, and one-time claim capability. An optional `email` field emails the human a one-time claim/verification link (Workers Paid plan required) so they can claim the private dashboard without opening the claim URL; the `claim.url` is still returned as a fallback.

Claim and email magic-link URLs store their capability after `#token=`. URL fragments are not sent in HTTP request targets. The same-origin page script removes the fragment from browser history and exchanges it through JSON POST. Database row IDs are metadata only and cannot redeem a capability.

| Method | Route | Authentication / purpose |
| --- | --- | --- |
| `POST` | `/v1/workspaces` | Public/operator bootstrap; idempotency key required. |
| `GET` | `/claim#token=…` | Claim form; fragment processed in browser. |
| `POST` | `/v1/claims` | `{"claimToken":"…","email":"…"}`; sends verification email. |
| `GET` | `/verify#token=…` | Verification page; fragment processed in browser. |
| `POST` | `/v1/claim-sessions` | `{"verificationToken":"…"}`; sets an HTTP-only session cookie. |
| `POST` | `/v1/login-links` | `{"email":"…"}`; always returns a non-enumerating acceptance response. |
| `GET` | `/login#token=…` | Login page or magic-link exchange page. |
| `POST` | `/v1/login-sessions` | `{"loginToken":"…"}`; sets an HTTP-only session cookie. |
| `POST` | `/v1/logout` | Same-origin request; revokes current session and expires cookie. |

Claim, verification, and login capabilities are one-time and expire. Agent and session tokens are stored only as hashes.

## Agent API

Every route below requires `Authorization: Bearer <agent token>` and is bound to `{workspaceId}`. Mutations also require `Idempotency-Key`.

| Method | Route |
| --- | --- |
| `POST`, `GET` | `/v1/workspaces/{workspaceId}/entries` |
| `POST`, `GET` | `/v1/workspaces/{workspaceId}/projects` |
| `POST` | `/v1/workspaces/{workspaceId}/projects/rename` |
| `POST` | `/v1/workspaces/{workspaceId}/projects/merge` |
| `POST` | `/v1/workspaces/{workspaceId}/projects/archive` |
| `POST` | `/v1/workspaces/{workspaceId}/projects/inactive` |
| `PATCH` | `/v1/workspaces/{workspaceId}/entries/{entryId}/close` | Close an open todo/blocker. |
| `GET` | `/v1/workspaces/{workspaceId}/open` |
| `GET` | `/v1/workspaces/{workspaceId}/status` |
| `GET` | `/v1/workspaces/{workspaceId}/projects/{name}/entries` |
| `GET` | `/v1/workspaces/{workspaceId}/summary` |

Project listing accepts `limit=1..200`, `offset=0..10000`, and `all=true`. Entry listing accepts at most 100 rows and returns `{entries, truncated}`. Open-loop listing uses the same page shape. Project-history and status responses add truthful `truncated` metadata when their conservative row or whole-response byte budgets omit data. Summary responses preserve `date`, `body`, `mode`, and `entries`, and add `truncated.sourceEntries`, `truncated.responseEntries`, and `truncated.body` so callers can detect every configured truncation. Requests, writes, stored entries/projects/aliases/events, summary rows, and whole summary output are constrained by the variables listed in `cloud-security-operations.md`.

Summary generation uses a lean projection: `entries[].structuredJson` is `{}` in summary responses because the potentially large structured payload is intentionally not selected. Retrieve an individual entry page when structured data is needed.

## Human API

The private dashboard and human API require the `frank_session` cookie. Ownership is checked against the requested workspace on every request. When `ACCESS_REQUIRED` is `"true"`, they also require a valid Cloudflare Access identity for an allowed email (the `Cf-Access-Jwt-Assertion` header or the `CF_Authorization` cookie), and so do `POST /v1/claims`, `/v1/claim-sessions`, `/v1/login-links`, and `/v1/login-sessions`; without it they return `403`. Agent bearer routes, share links, and setup links never require Access. See [`cloud-security-operations.md`](cloud-security-operations.md#cloudflare-access-owner-only-deployment).

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/w/{workspaceId}` | Private dashboard. |
| `GET` | `/w/{workspaceId}/projects/{name}/entries` | Private project history. |
| `PATCH` | `/v1/workspaces/{workspaceId}/entries/{entryId}/close` | Same-origin open-loop completion. |
| `POST` | `/v1/workspaces/{workspaceId}/agent-credentials` | Same-origin mint a new agent credential; returns a single-use setup link. |
| `GET` | `/v1/workspaces/{workspaceId}/agent-credentials` | Same-origin list agent credentials (label, prefix, status — never the token). |
| `POST` | `/v1/workspaces/{workspaceId}/agent-credentials/{credentialId}/revoke` | Same-origin agent revocation. |
| `GET` | `/v1/workspaces/{workspaceId}/export` | Bounded export with per-collection `truncated` flags. |
| `GET` | `/v1/workspaces/{workspaceId}/export?full=1` | Full untruncated portable dump (agent bearer read scope, or owner human session). |

No workspace route accepts a token/session belonging only to another workspace owner. One verified user may own up to the configured workspace ceiling.

## Multi-agent provisioning

A claimed workspace can have many agents writing to it concurrently, each with its own credential and label. From the dashboard, click **Agents** to mint a new credential, list existing ones (label, prefix, status — never the token), and revoke any credential individually without affecting the others. Minting and listing require an owner session and a same-origin request; revocation uses the `POST …/agent-credentials/{id}/revoke` route above.

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/v1/workspaces/{workspaceId}/agent-credentials` | Owner mints a credential (label required). Returns `{provision:{credential:{id,label,prefix,scopes},setup:{id,token,prefix,expiresAt,url}}}` — the setup `url` is a **single-use** link shown once. |
| `GET` | `/v1/workspaces/{workspaceId}/agent-credentials` | Owner lists credentials `{credentials:[{id,label,prefix,scopes,status,lastUsedAt,createdAt}]}`. Never returns a token. |
| `GET` | `/a/{setupToken}` | **Public, agent-facing.** Redeem a setup link once → returns `{base,workspaceId,credentialId,token,prefix,label,scopes}`. The write token is never stored; it is derived at redeem. Second redeem (or expired/revoked) → 410. |

Setup links are short-lived (60 minutes) and single-use. The provisioned write credential is long-lived until revoked. Each agent should persist its own `FRANK_PROFILE` (see the skill) so its future helper calls load the right credential — never set it in a shared global shell file.

## MCP server

Apps that speak MCP connect to `https://meina.frankagent.dev/mcp` (streamable HTTP) and sign in with OAuth 2.1: no token, `frankrc` or helper script. The bearer-token API above stays for scripts and agents without MCP.

- **Discovery:** `/.well-known/oauth-authorization-server`, and `/.well-known/oauth-protected-resource` (also under `/mcp`). Clients register through `/register` (dynamic client registration) or a Client ID Metadata Document, and exchange codes and refresh tokens at `/token`. PKCE with `S256` is required.
- **Consent (`/authorize`):** owner-only. With Cloudflare Access required, the approver is the Meina user whose verified email is the Access email; in local dev (`ACCESS_REQUIRED="false"`) it is the user behind the `frank_session` cookie. The owner picks the workspace (one workspace per connection) and can edit the name the app gets in the Agents list (proposed from the client name: `claude-code`, then `claude-code-2`).
- **Each app is an agent credential** of kind `oauth`, with `read` and `write` scopes. It has no bearer token (bearer auth only accepts kind `token`); entries it writes are attributed to it, and its rate limits and quotas are the ordinary agent ones. `GET …/agent-credentials` returns `kind` and `clientName` for each credential.
- **Revoking** the credential from the Agents drawer stops the app at once: `/mcp` checks the credential on every request and refresh is refused. The OAuth grant is deleted too.
- **Tokens:** access tokens last 1 hour, refresh tokens 90 days.
- **Setup instructions for agents:** `GET /connect` returns markdown that tells an agent how to add the server in its app (Claude Code, claude.ai and the Claude apps, Codex, ChatGPT, Cursor) and what standing instructions to save. It holds no secrets; connecting still needs the owner's approval.
- **Dashboard:** the **Agents** drawer shows the MCP URL with a copy button, and lists MCP apps (marked *MCP app* with the client name) next to setup-link agents, each with its last-used time. **Disconnect** on an MCP app revokes it.

| Tool | Does |
| --- | --- |
| `get_guide` | The entry-type rules (status vs active vs note, when to close loops). |
| `log_entry` | `POST …/entries`. `type`, `text`, `project`, optional `title`, `tags`, `session_id`; `source` defaults to the app's label. An idempotency key is generated per call; pass `idempotency_key` to make a retry safe. |
| `close_loop` | `PATCH …/entries/{id}/close`. |
| `list_open_loops` | `GET …/open`, optionally `?project=`. |
| `get_status` | `GET …/status`. |
| `list_entries` | `GET …/entries` with `type`, `project`, `status`, `limit`. |
| `project_history` | `GET …/projects/{name}/entries`. |
| `list_projects` | `GET …/projects`, optionally all. |
| `daily_summary` | `GET …/summary?date=`. |

Project admin (rename, merge, archive), export and credential management are dashboard-only.

## Share API

A workspace owner can create a **read-only** dashboard share link. The share token is returned once in plaintext and stored only as a SHA-256 hash. It authorizes only the read-only shared dashboard view — it can never close loops, revoke credentials, or export data. The owner can revoke a share token at any time, which immediately invalidates the link.

The owner dashboard exposes this through a **Share** button in the header. It opens a drawer to create a link, copy the freshly-minted URL, list active tokens, and revoke them. The full share URL is a capability shown only once at creation; the list endpoint returns each token's `prefix` and `expiresAt` for display, not the full URL.

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/v1/workspaces/{workspaceId}/share` | Create a share token (owner-only, same-origin). Returns `{share:{id,prefix,expiresAt,url}}`. |
| `GET` | `/v1/workspaces/{workspaceId}/share` | List active share tokens (owner-only). Returns `{tokens:[{id,prefix,createdAt,expiresAt}]}` — prefix only, never the full URL. |
| `POST` | `/v1/workspaces/{workspaceId}/share/{shareTokenId}/revoke` | Revoke a share token (owner-only, same-origin). |
| `GET` | `/s/{shareToken}` | Read-only shared dashboard view (share-token authenticated). |

Share tokens expire after 30 days by default and are stored hashed. Revoking a token sets `revoked_at`, so the link returns 401 immediately.
