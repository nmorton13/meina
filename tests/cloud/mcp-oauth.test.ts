import { env, exports } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { requestClaimVerification } from "../../src/cloud/directory";
import type { TransactionalEmail } from "../../src/cloud/email";
import worker from "../../src/cloud/index";

const ORIGIN = "https://meina.test";
const BOOTSTRAP_TOKEN = "test-bootstrap-token-for-tests-only";
const REDIRECT = "https://client.example/callback";

interface Workspace {
  workspace: { id: string };
  agentCredential: { id: string; token: string };
  claim: { token: string };
}

async function bootstrap(label: string): Promise<Workspace> {
  const response = await exports.default.fetch(`${ORIGIN}/v1/workspaces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "bootstrap-token": BOOTSTRAP_TOKEN,
      "idempotency-key": `bootstrap-${label}-${crypto.randomUUID()}`,
    },
    body: JSON.stringify({ displayName: label, pageTitle: `${label} log`, timeZone: "UTC", agentLabel: `${label} agent` }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Workspace;
}

/** Claims the workspace and returns the owner's meina_session cookie. */
async function ownerCookie(ws: Workspace): Promise<string> {
  let delivered: TransactionalEmail | undefined;
  await requestClaimVerification(env, ws.claim.token, `owner-${crypto.randomUUID()}@example.com`, ORIGIN, async (m) => {
    delivered = m;
  });
  const token = delivered!.text.match(/#token=([^\s]+)/)![1];
  const response = await exports.default.fetch(`${ORIGIN}/v1/claim-sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ verificationToken: token }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";", 1)[0]!;
}

function base64Url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function registerClient(name = "Claude Code"): Promise<string> {
  const response = await exports.default.fetch(`${ORIGIN}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function cookiesFrom(response: Response): string[] {
  return response.headers.getSetCookie().map((c) => c.split(";", 1)[0]!);
}

/** Runs the browser half of OAuth and returns the consent page plus what the POST needs. */
async function openConsent(clientId: string, cookie: string) {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "st-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const url = `${ORIGIN}/authorize?${query}`;
  const page = await exports.default.fetch(url, { headers: { cookie } });
  const html = await page.text();
  return { page, html, url, verifier, cookies: [cookie, ...cookiesFrom(page)].join("; ") };
}

async function approve(
  consent: Awaited<ReturnType<typeof openConsent>>,
  fields: { workspace: string; label?: string; decision?: string },
  origin = ORIGIN,
): Promise<Response> {
  const handle = consent.html.match(/name="handle" value="([^"]+)"/)![1]!;
  const label = fields.label ?? consent.html.match(/name="label" value="([^"]+)"/)![1]!;
  const form = new URLSearchParams({ handle, workspace: fields.workspace, label, decision: fields.decision ?? "approve" });
  return exports.default.fetch(consent.url, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: consent.cookies, origin, "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
}

async function tokenRequest(fields: Record<string, string>): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

/** Full flow: register, approve, exchange the code. */
async function connect(ws: Workspace, cookie: string, clientName = "Claude Code") {
  const clientId = await registerClient(clientName);
  const consent = await openConsent(clientId, cookie);
  expect(consent.page.status).toBe(200);
  const approved = await approve(consent, { workspace: ws.workspace.id });
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(REDIRECT);
  const code = location.searchParams.get("code")!;
  const response = await tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: consent.verifier,
  });
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as { access_token: string; refresh_token: string };
  return { clientId, ...tokens };
}

let rpcId = 0;
async function mcp(accessToken: string, method: string, params: unknown = {}): Promise<{ status: number; body: any }> {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await response.text();
  if (!text) return { status: response.status, body: null };
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop()!
    : text;
  return { status: response.status, body: JSON.parse(data) };
}

async function tool(accessToken: string, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await mcp(accessToken, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  const text = body.result.content[0].text as string;
  const isError = Boolean(body.result.isError);
  return { isError, text, json: isError || name === "get_guide" ? null : JSON.parse(text) };
}

async function credentialRow(id: string) {
  return env.DIRECTORY.prepare("SELECT kind, label, status, oauth_grant_id AS grantId, oauth_client_name AS clientName FROM agent_credentials WHERE id = ?")
    .bind(id)
    .first<{ kind: string; label: string; status: string; grantId: string | null; clientName: string }>();
}

function credentialIdFromGrant(accessToken: string): Promise<{ id: string } | null> {
  const grantId = accessToken.split(":")[1]!;
  return env.DIRECTORY.prepare("SELECT id FROM agent_credentials WHERE oauth_grant_id = ?").bind(grantId).first<{ id: string }>();
}

describe("MCP over OAuth", () => {
  it("serves discovery metadata and refuses /mcp without a token", async () => {
    const meta = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as Record<string, unknown>;
    expect(body.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(body.token_endpoint).toBe(`${ORIGIN}/token`);

    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const resource = await exports.default.fetch(`${ORIGIN}${path}`);
      expect(resource.status).toBe(200);
      expect(((await resource.json()) as { resource: string }).resource).toBe(`${ORIGIN}/mcp`);
    }

    const anonymous = await exports.default.fetch(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(anonymous.status).toBe(401);
  });

  it("connects an app, logs and closes through tools, and records the app as the actor", async () => {
    const ws = await bootstrap("mcp-flow");
    const cookie = await ownerCookie(ws);
    const { access_token } = await connect(ws, cookie);

    const list = await mcp(access_token, "tools/list");
    const names = (list.body.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual([
      "close_loop", "daily_summary", "get_guide", "get_status", "list_entries",
      "list_open_loops", "list_projects", "log_entry", "project_history",
    ]);

    const guide = await tool(access_token, "get_guide");
    expect(guide.text).toContain("status: the headline current focus");

    const todo = await tool(access_token, "log_entry", { type: "todo", text: "write the MCP docs", project: "Meina" });
    expect(todo.isError).toBe(false);
    expect(todo.json.entry.source).toBe("claude-code");
    await tool(access_token, "log_entry", { type: "todo", text: "other project todo", project: "Elsewhere" });
    await tool(access_token, "log_entry", { type: "active", text: "working on Meina", project: "Meina" });

    const meinaLoops = await tool(access_token, "list_open_loops", { project: "Meina" });
    expect(meinaLoops.json.entries.map((e: { text: string }) => e.text)).toEqual(["write the MCP docs"]);
    const allLoops = await tool(access_token, "list_open_loops");
    expect(allLoops.json.entries).toHaveLength(2);

    const closed = await tool(access_token, "close_loop", { entry_id: todo.json.entry.id });
    expect(closed.json.entry.status).toBe("closed");

    const credential = await credentialIdFromGrant(access_token);
    expect(credential).not.toBeNull();
    const row = await credentialRow(credential!.id);
    expect(row).toMatchObject({ kind: "oauth", label: "claude-code", status: "active", clientName: "Claude Code" });

    for (const name of ["get_status", "list_entries", "list_projects", "daily_summary"]) {
      expect((await tool(access_token, name)).isError).toBe(false);
    }
    expect((await tool(access_token, "project_history", { project: "Meina" })).isError).toBe(false);
  });

  it("replays a log_entry retried with the same idempotency key", async () => {
    const ws = await bootstrap("mcp-idem");
    const { access_token } = await connect(ws, await ownerCookie(ws));
    const args = { type: "note", text: "once", project: "Meina", idempotency_key: "retry-key-0001" };
    const first = await tool(access_token, "log_entry", args);
    const second = await tool(access_token, "log_entry", args);
    expect(second.json.replayed).toBe(true);
    expect(second.json.entry.id).toBe(first.json.entry.id);
  });

  it("suffixes a taken label and rejects an invalid edited one", async () => {
    const ws = await bootstrap("mcp-labels");
    const cookie = await ownerCookie(ws);
    await connect(ws, cookie);
    const clientId = await registerClient("Claude Code");
    const consent = await openConsent(clientId, cookie);
    expect(consent.html).toContain('value="claude-code-2"');
    const bad = await approve(consent, { workspace: ws.workspace.id, label: "Not Valid" });
    expect(bad.status).toBe(400);
  });

  it("never lets an OAuth credential authenticate with a bearer token", async () => {
    const ws = await bootstrap("mcp-bearer");
    const { access_token } = await connect(ws, await ownerCookie(ws));
    for (const token of [access_token, "mcp", "oauth"]) {
      const response = await exports.default.fetch(`${ORIGIN}/v1/workspaces/${ws.workspace.id}/status`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(401);
    }
  });

  it("revoking the app in the dashboard stops /mcp at once and refuses refresh", async () => {
    const ws = await bootstrap("mcp-revoke");
    const cookie = await ownerCookie(ws);
    const { access_token, refresh_token, clientId } = await connect(ws, cookie);
    expect((await tool(access_token, "get_status")).isError).toBe(false);
    const credential = (await credentialIdFromGrant(access_token))!;

    const revoke = await exports.default.fetch(
      `${ORIGIN}/v1/workspaces/${ws.workspace.id}/agent-credentials/${credential.id}/revoke`,
      { method: "POST", headers: { cookie, origin: ORIGIN } },
    );
    expect(revoke.status).toBe(200);

    expect((await mcp(access_token, "tools/list")).status).toBe(401);
    const refresh = await tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: clientId });
    expect(refresh.status).toBe(400);
  });

  it("refuses refresh once the credential is revoked even if the grant was not deleted", async () => {
    const ws = await bootstrap("mcp-refresh");
    const { access_token, refresh_token, clientId } = await connect(ws, await ownerCookie(ws));
    const credential = (await credentialIdFromGrant(access_token))!;
    const ok = await tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: clientId });
    expect(ok.status).toBe(200);
    const next = (await ok.json()) as { access_token: string; refresh_token: string };
    expect((await tool(next.access_token, "get_status")).isError).toBe(false);

    await env.DIRECTORY.prepare("UPDATE agent_credentials SET status = 'revoked' WHERE id = ?").bind(credential.id).run();
    expect((await mcp(next.access_token, "tools/list")).status).toBe(401);
    const refused = await tokenRequest({ grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: clientId });
    expect(refused.status).toBe(400);
  });

  it("keeps a grant inside its workspace", async () => {
    const a = await bootstrap("mcp-iso-a");
    const b = await bootstrap("mcp-iso-b");
    const cookieA = await ownerCookie(a);
    await ownerCookie(b);

    // A's owner cannot bind an app to B.
    const consent = await openConsent(await registerClient("Sneaky"), cookieA);
    expect(consent.html).not.toContain(b.workspace.id);
    expect((await approve(consent, { workspace: b.workspace.id })).status).toBe(403);

    // A's app writes only to A.
    const { access_token } = await connect(a, cookieA);
    await tool(access_token, "log_entry", { type: "note", text: "only in A", project: "Iso" });
    const bEntries = await exports.default.fetch(`${ORIGIN}/v1/workspaces/${b.workspace.id}/entries`, {
      headers: { authorization: `Bearer ${b.agentCredential.token}` },
    });
    const body = (await bEntries.json()) as { entries: Array<{ text: string }> };
    expect(body.entries.some((e) => e.text === "only in A")).toBe(false);
  });

  it("requires a signed-in owner, PKCE S256 and a same-origin approval", async () => {
    const ws = await bootstrap("mcp-consent");
    const cookie = await ownerCookie(ws);
    const clientId = await registerClient();

    const anonymous = await openConsent(clientId, "");
    expect(anonymous.page.status).toBe(403);

    const noPkce = await exports.default.fetch(
      `${ORIGIN}/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s" })}`,
      { headers: { cookie } },
    );
    expect(noPkce.status).toBe(400);

    const consent = await openConsent(clientId, cookie);
    expect(consent.page.headers.get("cache-control")).toBe("no-store");
    expect(consent.page.headers.get("content-security-policy")).not.toContain("form-action");
    const crossSite = await approve(consent, { workspace: ws.workspace.id }, "https://evil.example");
    expect(crossSite.status).toBe(403);

    const denied = await approve(consent, { workspace: ws.workspace.id, decision: "deny" });
    expect(denied.status).toBe(302);
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });

  it("uses user ids without a colon (grant ids are read from userId:grantId:secret)", async () => {
    const ws = await bootstrap("mcp-userid");
    await ownerCookie(ws);
    const rows = await env.DIRECTORY.prepare("SELECT id FROM users").all<{ id: string }>();
    expect(rows.results.length).toBeGreaterThan(0);
    for (const row of rows.results) expect(row.id).not.toContain(":");
  });

  it("serves /connect as markdown naming this deployment's MCP URL", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/connect`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain(`claude mcp add --transport http --scope user meina ${ORIGIN}/mcp`);
    expect(text).toContain("get_guide");
    expect(text).toContain("## 1. Remove the old setup");
    expect(text).toContain("Do **not** touch **frank-memory**");
  });

  it("keeps the scheduled handler", async () => {
    expect(typeof worker.scheduled).toBe("function");
    await worker.scheduled(createScheduledController(), env);
  });
});
