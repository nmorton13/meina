// OAuth for Meina's MCP server.
//
// @cloudflare/workers-oauth-provider wraps the Worker: it serves /token,
// /register and the /.well-known discovery documents, checks access tokens on
// /mcp, and passes everything else to Meina's normal handler. This file adds
// the consent page at /authorize (owner-only: Cloudflare Access plus Meina's
// own user lookup) and the /mcp handler.
//
// Each approved app becomes an agent credential of kind 'oauth' bound to one
// workspace. Revoking that credential (dashboard Agents drawer) cuts the app
// off at once: /mcp checks the credential on every request and a refresh is
// refused once it is revoked.
import OAuthProvider, { GrantType, OAuthError, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  asMcpAgentRequest,
  consentUser,
  createOAuthCredential,
  oauthCredentialState,
  ownedWorkspaces,
  recordOAuthGrant,
  revokeAgentCredential,
  suggestAgentLabel,
} from "./directory";
import { htmlEscape, htmlResponse, HttpError, requireSameOrigin } from "./http";
import { buildMeinaMcpServer, type AgentCall } from "./mcp";

/** What the OAuth library stores with each grant and hands back on /mcp. */
export interface MeinaOAuthProps {
  credentialId: string;
  workspaceId: string;
  label: string;
  clientName: string;
}

type AppFetch = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

/** Grant id from an access token issued by the provider ("userId:grantId:secret"). */
export function grantIdOf(request: Request): string | null {
  const token = (request.headers.get("authorization") ?? "").replace(/^bearer\s+/i, "");
  const parts = token.split(":");
  return parts.length === 3 && parts[1] ? parts[1] : null;
}

function invalidToken(): Response {
  return new Response(
    JSON.stringify({
      error: "invalid_token",
      error_description: "This app's access to Meina was revoked. Connect it again to continue.",
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "www-authenticate": 'Bearer error="invalid_token"',
      },
    },
  );
}

/** /mcp: reached only after the provider validated the access token. */
function mcpApiHandler(appFetch: AppFetch) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const props = (ctx as unknown as { props?: MeinaOAuthProps }).props;
      const grantId = grantIdOf(request);
      if (!props?.credentialId || !grantId) return invalidToken();
      const state = await oauthCredentialState(env, props.credentialId);
      if (
        !state ||
        state.status !== "active" ||
        state.kind !== "oauth" ||
        state.workspaceId !== props.workspaceId ||
        (state.oauthGrantId !== null && state.oauthGrantId !== grantId)
      ) {
        return invalidToken();
      }
      if (state.oauthGrantId === null) await recordOAuthGrant(env, props.credentialId, grantId);

      const base = `${String(env.APP_ORIGIN)}/v1/workspaces/${encodeURIComponent(props.workspaceId)}`;
      const call: AgentCall = async (method, path, options = {}) => {
        const url = new URL(base + path);
        for (const [key, value] of Object.entries(options.query ?? {})) {
          if (value !== undefined) url.searchParams.set(key, String(value));
        }
        const headers = new Headers({
          // The routes take their agent branch on a bearer header; the identity
          // itself comes from asMcpAgentRequest, never from this value.
          authorization: "Bearer mcp",
        });
        if (options.body !== undefined) headers.set("content-type", "application/json");
        if (method === "POST") {
          headers.set("idempotency-key", options.idempotencyKey ?? `mcp-${crypto.randomUUID()}`);
        }
        const internal = asMcpAgentRequest(
          new Request(url, {
            method,
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
          }),
          props.credentialId,
        );
        const response = await appFetch(internal, env, ctx);
        const body = await response.json().catch(() => null);
        return { status: response.status, body };
      };

      const handler = createMcpHandler(() => buildMeinaMcpServer(call, props.label));
      const response = await handler.fetch(request);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    },
  };
}

let provider: OAuthProvider<Env> | null = null;
let providerOrigin = "";

/** The OAuth provider wrapping the whole Worker; `appFetch` handles every non-OAuth route. */
export function meinaOAuthProvider(env: Env, appFetch: AppFetch): OAuthProvider<Env> {
  const origin = String(env.APP_ORIGIN).replace(/\/+$/, "");
  if (provider && providerOrigin === origin) return provider;
  provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler(appFetch) as never,
    defaultHandler: { fetch: appFetch } as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60, // 1 hour
    refreshTokenTTL: 60 * 60 * 24 * 90, // 90 days
    resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Meina work log" },
    tokenExchangeCallback: async ({ grantType, grantId, props, env: callbackEnv }) => {
      const p = props as MeinaOAuthProps | undefined;
      const state = p?.credentialId ? await oauthCredentialState(callbackEnv as Env, p.credentialId) : null;
      if (!state || state.status !== "active" || state.kind !== "oauth") {
        throw new OAuthError("invalid_grant", { description: "This app's access to Meina was revoked." });
      }
      if (grantType === GrantType.AUTHORIZATION_CODE && state.oauthGrantId === null) {
        await recordOAuthGrant(callbackEnv as Env, p!.credentialId, grantId);
      }
    },
  });
  providerOrigin = origin;
  return provider;
}

// --- Consent page (/authorize) ---

function consentHtml(body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Connect an app to Meina</title>
    <link rel="stylesheet" href="/assets/meina.css">
  </head>
  <body class="admin-page cloud-workspace claim-workspace">
    <main class="admin-shell">
      <header class="admin-header">
        <p class="eyebrow">Meina / connect an app</p>
      </header>
      <section class="admin-card">${body}</section>
    </main>
  </body>
</html>`;
}

/**
 * The consent page's response. It drops the usual `form-action 'self'`:
 * browsers apply form-action to the redirect after the form is submitted,
 * and approval redirects to the app's own callback URL.
 */
function consentResponse(body: string, status = 200, extraHeaders?: Headers): Response {
  const base = htmlResponse(consentHtml(body));
  const headers = new Headers(base.headers);
  headers.set(
    "content-security-policy",
    (headers.get("content-security-policy") ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part && !part.startsWith("form-action"))
      .join("; "),
  );
  for (const cookie of extraHeaders?.getSetCookie() ?? []) headers.append("set-cookie", cookie);
  return new Response(base.body, { status, headers });
}

function errorPage(message: string, status = 400): Response {
  return consentResponse(`<h1>Can't connect this app</h1><p>${htmlEscape(message)}</p>`, status);
}

async function consentForm(
  env: Env,
  request: Request,
  authRequest: AuthRequest,
  handle: string,
  approver: string,
  workspaces: Array<{ id: string; title: string }>,
  label: string,
  selectedWorkspace: string,
  error?: string,
  headers?: Headers,
): Promise<Response> {
  const d = await env.OAUTH_PROVIDER.describeConsent(authRequest);
  const action = `/authorize${new URL(request.url).search}`;
  const workspaceField =
    workspaces.length === 1
      ? `<input type="hidden" name="workspace" value="${htmlEscape(workspaces[0]!.id)}">
        <p>Workspace: <strong>${htmlEscape(workspaces[0]!.title)}</strong></p>`
      : `<p><label>Workspace<br><select name="workspace">${workspaces
          .map(
            (w) =>
              `<option value="${htmlEscape(w.id)}"${w.id === selectedWorkspace ? " selected" : ""}>${htmlEscape(w.title)}</option>`,
          )
          .join("")}</select></label></p>`;
  return consentResponse(
    `<h1>Connect ${htmlEscape(d.clientName)} to Meina?</h1>
      <p>This app will be able to <strong>read and write your Meina work log</strong>: log entries, close todos and blockers, and read status, open loops and project history.</p>
      <p>${d.clientDomain ? `Verified domain: <strong>${htmlEscape(d.clientDomain)}</strong>` : "The app's name is self-declared (dynamic registration)."}<br>
      Tokens are sent to: <strong>${htmlEscape(d.redirectHost)}</strong></p>
      ${d.redirectIsLoopback ? "<p><strong>The redirect goes to an app on this computer. Approve only if you just started this connection.</strong></p>" : ""}
      ${error ? `<p role="alert"><strong>${htmlEscape(error)}</strong></p>` : ""}
      <form method="post" action="${htmlEscape(action)}">
        <input type="hidden" name="handle" value="${htmlEscape(handle)}">
        ${workspaceField}
        <p><label>Name in your Agents list (lowercase letters, digits, - or _)<br>
          <input name="label" value="${htmlEscape(label)}" maxlength="120" pattern="[a-z0-9_\\-]+" required></label></p>
        <p>Signed in as <strong>${htmlEscape(approver)}</strong>. You can disconnect the app any time from the Agents drawer on your dashboard.</p>
        <p><button name="decision" value="deny">Deny</button> <button name="decision" value="approve">Approve</button></p>
      </form>`,
    error ? 400 : 200,
    headers,
  );
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (error) {
    return errorPage((error as Error).message || "Invalid authorization request");
  }
  // OAuth 2.1 / MCP: PKCE with S256 is required.
  if (!authRequest.codeChallenge || authRequest.codeChallengeMethod !== "S256") {
    return errorPage("PKCE with code_challenge_method=S256 is required.");
  }
  const user = await consentUser(env, request);
  if (!user) {
    return errorPage("Sign in to Meina (through Cloudflare Access) with the workspace owner's email to connect apps.", 403);
  }
  const workspaces = await ownedWorkspaces(env, user.userId);
  if (workspaces.length === 0) return errorPage("This account has no active workspace.", 403);

  if (request.method === "GET") {
    const tx = await env.OAUTH_PROVIDER.beginConsent(authRequest);
    const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
    const label = await suggestAgentLabel(env, workspaces[0]!.id, client?.clientName || "mcp-app");
    return consentForm(env, request, authRequest, tx.handle, user.email, workspaces, label, workspaces[0]!.id, undefined, tx.headers);
  }
  if (request.method !== "POST") return errorPage("Method not allowed", 405);

  try {
    requireSameOrigin(request, String(env.APP_ORIGIN));
  } catch {
    return errorPage("Cross-site form post rejected.", 403);
  }
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  const decision = String(form.get("decision") ?? "");

  try {
    if (decision !== "approve") {
      const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle);
      const headers = new Headers(denied.headers);
      headers.set("location", denied.redirectTo);
      headers.set("cache-control", "no-store");
      return new Response(null, { status: 302, headers });
    }

    const workspaceId = String(form.get("workspace") ?? "");
    const label = String(form.get("label") ?? "").trim();
    if (!workspaces.some((w) => w.id === workspaceId)) return errorPage("Choose one of your workspaces.", 403);
    if (!/^[a-z0-9_-]{1,120}$/.test(label)) {
      return consentForm(env, request, authRequest, handle, user.email, workspaces, label, workspaceId,
        "The name must be lowercase letters, digits, - or _.");
    }

    // Who is being approved comes from the consent transaction (bound to this
    // browser), never from this POST's query string.
    const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
    const client = await env.OAUTH_PROVIDER.lookupClient(approved.request.clientId);
    const clientName = client?.clientName || approved.request.clientId;
    let credential: { id: string; label: string };
    try {
      credential = await createOAuthCredential(env, workspaceId, label, clientName);
    } catch (error) {
      if (error instanceof HttpError) return errorPage(`${error.message}. Start the connection again from the app.`, error.status);
      throw error;
    }
    try {
      const props: MeinaOAuthProps = { credentialId: credential.id, workspaceId, label: credential.label, clientName };
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: approved.request,
        userId: user.userId,
        scope: approved.request.scope,
        metadata: { label: credential.label, clientName, approvedAt: new Date().toISOString() },
        props,
      });
      const headers = new Headers(approved.headers);
      headers.set("location", redirectTo);
      headers.set("cache-control", "no-store");
      return new Response(null, { status: 302, headers });
    } catch (error) {
      await revokeAgentCredential(env, workspaceId, credential.id).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    return errorPage((error as Error).message || "Authorization failed");
  }
}
