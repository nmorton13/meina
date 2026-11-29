// Cloudflare Access gate for owner (human) routes.
//
// When ACCESS_REQUIRED is "true", every human-authenticated request (the
// dashboard, its JSON calls, and the claim/login flows) must also carry a valid
// Cloudflare Access JWT for an allowed email. Access sends that JWT in the
// Cf-Access-Jwt-Assertion header on the paths it protects; on bypassed paths
// (such as /v1/workspaces/*, which agents and the dashboard share) the browser
// still sends Access's CF_Authorization cookie, so the cookie is accepted too.
//
// The Worker verifies the JWT itself (signature, issuer, audience, expiry,
// allowed email), so a request that reaches the Worker without passing through
// Access is still refused. Agent routes (bearer tokens), share links, setup
// links, the hosted skill, and /health never call this gate.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { HttpError, parseCookies } from "./http";

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksFor = "";

/** Team domain normalized to "https://<team>.cloudflareaccess.com" (no trailing slash). */
function teamDomain(env: Env): string {
  const domain = String(env.ACCESS_TEAM_DOMAIN ?? "").trim().replace(/\/+$/, "");
  return domain && !/^https?:\/\//.test(domain) ? `https://${domain}` : domain;
}

function allowedEmails(env: Env): string[] {
  return String(env.ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

export function accessRequired(env: Env): boolean {
  return String(env.ACCESS_REQUIRED ?? "").trim().toLowerCase() === "true";
}

export function accessConfigured(env: Env): boolean {
  return Boolean(teamDomain(env) && String(env.ACCESS_AUD ?? "").trim() && allowedEmails(env).length);
}

/** Returns the allowed Access email for this request, or null. */
export async function accessEmail(request: Request, env: Env): Promise<string | null> {
  if (!accessConfigured(env)) return null;
  const token =
    request.headers.get("cf-access-jwt-assertion") ?? parseCookies(request).get("CF_Authorization");
  if (!token) return null;
  const issuer = teamDomain(env);
  if (!jwks || jwksFor !== issuer) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    jwksFor = issuer;
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience: String(env.ACCESS_AUD).trim(),
      algorithms: ["RS256"],
    });
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
    return email && allowedEmails(env).includes(email) ? email : null;
  } catch (error) {
    console.warn("Access JWT rejected:", (error as Error).message);
    return null;
  }
}

/**
 * Throws unless the request is allowed through the Access gate. A no-op when
 * ACCESS_REQUIRED is not "true" (local dev, tests, other deployments). Fails
 * closed when Access is required but its secrets are missing.
 */
export async function requireOwnerAccess(env: Env, request: Request): Promise<void> {
  if (!accessRequired(env)) return;
  if (!accessConfigured(env)) {
    throw new HttpError(
      503,
      "Cloudflare Access is required but not configured: set ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_ALLOWED_EMAILS",
    );
  }
  if (!(await accessEmail(request, env))) {
    throw new HttpError(
      403,
      "Sign in through Cloudflare Access: reload this page to sign in again",
    );
  }
}
