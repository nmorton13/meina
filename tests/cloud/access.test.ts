import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requestClaimVerification } from "../../src/cloud/directory";
import type { TransactionalEmail } from "../../src/cloud/email";
import worker from "../../src/cloud/index";

const TEAM = "https://frank-test.cloudflareaccess.com";
const AUD = "frank-test-aud";
const OWNER = "owner@example.com";
const BOOTSTRAP_TOKEN = "test-bootstrap-token-for-tests-only";

const gated = {
  ...env,
  ACCESS_REQUIRED: "true",
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  ACCESS_ALLOWED_EMAILS: ` ${OWNER.toUpperCase()} , second@example.com`,
} as unknown as Env;

let sign: (claims: Record<string, unknown>, options?: { aud?: string; iss?: string }) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${TEAM}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  });
  sign = (claims, options = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(options.iss ?? TEAM)
      .setAudience(options.aud ?? AUD)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function call(
  url: string,
  init: RequestInit = {},
  workerEnv: Env = gated,
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(url, init), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

interface Workspace {
  id: string;
  agentToken: string;
  cookie: string;
}

/** An operator-bootstrapped, claimed workspace with an agent token and a Frank session cookie. */
async function claimedWorkspace(label: string): Promise<Workspace> {
  const boot = await call("https://frank.test/v1/workspaces", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "bootstrap-token": BOOTSTRAP_TOKEN,
      "idempotency-key": `access-${label}-${crypto.randomUUID()}`,
    },
    body: JSON.stringify({ agentLabel: `${label} agent` }),
  });
  expect(boot.status).toBe(201);
  const body = (await boot.json()) as {
    workspace: { id: string };
    agentCredential: { token: string };
    claim: { token: string };
  };
  let delivered: TransactionalEmail | undefined;
  await requestClaimVerification(
    env,
    body.claim.token,
    `${label}-${crypto.randomUUID()}@example.com`,
    "https://frank.test",
    async (message) => {
      delivered = message;
    },
  );
  const token = delivered!.text.match(/verify#token=([^\s]+)/)![1]!;
  const session = await call("https://frank.test/v1/claim-sessions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-access-jwt-assertion": await sign({ email: OWNER }),
    },
    body: JSON.stringify({ verificationToken: decodeURIComponent(token) }),
  });
  expect(session.status).toBe(200);
  return {
    id: body.workspace.id,
    agentToken: body.agentCredential.token,
    cookie: session.headers.get("set-cookie")!.split(";", 1)[0]!,
  };
}

describe("Cloudflare Access gate (ACCESS_REQUIRED=true)", () => {
  it("refuses the dashboard with only a Frank session cookie", async () => {
    const ws = await claimedWorkspace("cookie-only");
    const page = await call(`https://frank.test/w/${ws.id}`, { headers: { cookie: ws.cookie } });
    expect(page.status).toBe(403);
    const json = await call(`https://frank.test/v1/workspaces/${ws.id}/share`, {
      headers: { cookie: ws.cookie },
    });
    expect(json.status).toBe(403);
  });

  it("serves the dashboard with a session cookie plus an allowed Access JWT (header or cookie)", async () => {
    const ws = await claimedWorkspace("allowed");
    const jwt = await sign({ email: OWNER });
    const page = await call(`https://frank.test/w/${ws.id}`, {
      headers: { cookie: ws.cookie, "cf-access-jwt-assertion": jwt },
    });
    expect(page.status).toBe(200);
    // Bypassed paths (/v1/workspaces/*) only see Access's CF_Authorization cookie.
    const share = await call(`https://frank.test/v1/workspaces/${ws.id}/share`, {
      headers: { cookie: `${ws.cookie}; CF_Authorization=${jwt}` },
    });
    expect(share.status).toBe(200);
  });

  it("still requires the Frank session: an Access JWT alone is not enough", async () => {
    const ws = await claimedWorkspace("jwt-only");
    const page = await call(`https://frank.test/w/${ws.id}`, {
      headers: { "cf-access-jwt-assertion": await sign({ email: OWNER }) },
    });
    // The dashboard page sends a browser without a Frank session to sign in.
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/login");
    // JSON routes still answer 401.
    const json = await call(`https://frank.test/w/${ws.id}/status`, {
      headers: { "cf-access-jwt-assertion": await sign({ email: OWNER }) },
    });
    expect(json.status).toBe(401);
  });

  it("rejects other emails, other applications, other teams, and service tokens", async () => {
    const ws = await claimedWorkspace("rejects");
    const bad = [
      await sign({ email: "someone@example.com" }),
      await sign({ email: OWNER }, { aud: "another-app" }),
      await sign({ email: OWNER }, { iss: "https://evil.cloudflareaccess.com" }),
      await sign({ common_name: "service-token.access" }),
      "not-a-jwt",
    ];
    for (const jwt of bad) {
      const page = await call(`https://frank.test/w/${ws.id}`, {
        headers: { cookie: ws.cookie, "cf-access-jwt-assertion": jwt },
      });
      expect(page.status).toBe(403);
    }
  });

  it("refuses login-link and claim requests without Access, before sending email", async () => {
    const before = await env.DIRECTORY.prepare(
      "SELECT COUNT(*) AS count FROM auth_tokens WHERE purpose = 'login'",
    ).first<{ count: number }>();
    for (const path of ["/v1/login-links", "/v1/login-sessions", "/v1/claims", "/v1/claim-sessions"]) {
      const response = await call(`https://frank.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: OWNER, loginToken: "x", claimToken: "x", verificationToken: "x" }),
      });
      expect(response.status, path).toBe(403);
    }
    const after = await env.DIRECTORY.prepare(
      "SELECT COUNT(*) AS count FROM auth_tokens WHERE purpose = 'login'",
    ).first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
  });

  it("leaves agent bearer routes, share links, the skill, and /health untouched", async () => {
    const ws = await claimedWorkspace("agents");
    const write = await call(`https://frank.test/v1/workspaces/${ws.id}/entries`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ws.agentToken}`,
        "idempotency-key": `access-agent-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ type: "todo", text: "written without Access", source: "test" }),
    });
    expect(write.status).toBe(201);
    const open = await call(`https://frank.test/v1/workspaces/${ws.id}/open`, {
      headers: { authorization: `Bearer ${ws.agentToken}` },
    });
    expect(open.status).toBe(200);

    const created = await call(`https://frank.test/v1/workspaces/${ws.id}/share`, {
      method: "POST",
      headers: {
        cookie: ws.cookie,
        origin: "https://frank.test",
        "cf-access-jwt-assertion": await sign({ email: OWNER }),
      },
    });
    expect(created.status).toBe(200);
    const { share } = (await created.json()) as { share: { url: string } };
    const viewer = await call(share.url);
    expect(viewer.status).toBe(200);

    expect((await call("https://frank.test/health")).status).toBe(200);
  });

  it("fails closed for owners, and only owners, when Access is required but not configured", async () => {
    const ws = await claimedWorkspace("unconfigured");
    const broken = { ...env, ACCESS_REQUIRED: "true" } as unknown as Env;
    const page = await call(
      `https://frank.test/w/${ws.id}`,
      { headers: { cookie: ws.cookie } },
      broken,
    );
    expect(page.status).toBe(503);
    const open = await call(
      `https://frank.test/v1/workspaces/${ws.id}/open`,
      { headers: { authorization: `Bearer ${ws.agentToken}` } },
      broken,
    );
    expect(open.status).toBe(200);
  });

  it("refuses public sign-up when the public quota is zero, but keeps operator bootstrap", async () => {
    const closed = { ...gated, BOOTSTRAP_PUBLIC_QUOTA_PER_HOUR: "0" } as unknown as Env;
    const request = (headers: Record<string, string>) =>
      call(
        "https://frank.test/v1/workspaces",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": `access-signup-${crypto.randomUUID()}`,
            ...headers,
          },
          body: JSON.stringify({ agentLabel: "stranger" }),
        },
        closed,
      );
    expect((await request({})).status).not.toBe(201);
    expect((await request({ "bootstrap-token": BOOTSTRAP_TOKEN })).status).toBe(201);
  });
});

describe("MCP app consent with Access required", () => {
  async function consentPage(headers: Record<string, string>): Promise<Response> {
    const reg = await call("https://frank.test/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude Code", redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://client.example/cb",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
    return call(`https://frank.test/authorize?${query}`, { headers });
  }

  it("identifies the approver by the Access email, not a session cookie", async () => {
    // A workspace claimed by the owner's own email (as in production).
    const boot = await call("https://frank.test/v1/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json", "bootstrap-token": BOOTSTRAP_TOKEN, "idempotency-key": `mcp-${crypto.randomUUID()}` },
      body: JSON.stringify({ agentLabel: "mcp agent", pageTitle: "Owner log" }),
    });
    const { workspace, claim } = (await boot.json()) as { workspace: { id: string }; claim: { token: string } };
    let delivered: TransactionalEmail | undefined;
    await requestClaimVerification(env, claim.token, OWNER, "https://frank.test", async (m) => {
      delivered = m;
    });
    const token = delivered!.text.match(/verify#token=([^\s]+)/)![1]!;
    const session = await call("https://frank.test/v1/claim-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-access-jwt-assertion": await sign({ email: OWNER }) },
      body: JSON.stringify({ verificationToken: decodeURIComponent(token) }),
    });
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;

    const owner = await consentPage({ "cf-access-jwt-assertion": await sign({ email: OWNER }) });
    expect(owner.status).toBe(200);
    expect(await owner.text()).toContain(workspace.id);

    // Allowed by Access but no Meina user with that email.
    expect((await consentPage({ "cf-access-jwt-assertion": await sign({ email: "second@example.com" }) })).status).toBe(403);
    // A Meina session cookie alone does not count when Access is required.
    expect((await consentPage({ cookie })).status).toBe(403);
  });

  it("leaves the OAuth endpoints and /mcp outside the owner gate", async () => {
    const meta = await call("https://frank.test/.well-known/oauth-authorization-server");
    expect(meta.status).toBe(200);
    const mcp = await call("https://frank.test/mcp", { method: "POST", body: "{}" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toContain("Bearer");
  });
});

describe("hostname move (LEGACY_ORIGINS)", () => {
  const moved = { ...env, LEGACY_ORIGINS: "https://old.frank.test, https://older.frank.test/" } as unknown as Env;

  it("redirects owner pages on an old hostname to APP_ORIGIN, keeping path and query", async () => {
    for (const path of ["/", "/w/wsp_example", "/claim", "/verify", "/login?next=1", "/agent-setup"]) {
      const response = await call(`https://old.frank.test${path}`, {}, moved);
      expect(response.status, path).toBe(308);
      expect(response.headers.get("location")).toBe(`https://frank.test${path}`);
    }
    const second = await call("https://older.frank.test/login", {}, moved);
    expect(second.headers.get("location")).toBe("https://frank.test/login");
  });

  it("keeps agent, share, setup, skill and health routes answering on the old hostname", async () => {
    for (const path of [
      "/health",
      "/skills/frank-cloud/SKILL.md",
      "/v1/workspaces/wsp_example/open",
      "/s/frank_share_example",
      "/a/frank_setup_example",
      "/w/wsp_example/status",
    ]) {
      const response = await call(`https://old.frank.test${path}`, {}, moved);
      expect(response.status, path).not.toBe(308);
    }
  });

  it("does not redirect hosts that are not listed (local dev, other deployments)", async () => {
    const response = await call("http://localhost:8787/login", {}, moved);
    expect(response.status).toBe(200);
  });
});
