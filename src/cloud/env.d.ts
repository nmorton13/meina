// Runtime secret bindings that are NOT part of `wrangler types` output.
// `BOOTSTRAP_TOKEN` is provisioned as a Cloudflare secret via
// `wrangler secret put BOOTSTRAP_TOKEN` at deploy time and must never be
// committed to Git or referenced in wrangler.jsonc.
//
// The Cloudflare Access gate (src/cloud/access.ts) reads ACCESS_REQUIRED (a
// plain var in wrangler.jsonc) plus three secrets: ACCESS_TEAM_DOMAIN, ACCESS_AUD and
// ACCESS_ALLOWED_EMAILS. The secrets are optional here; with ACCESS_REQUIRED
// set to "true" and any of them missing, the gate fails closed (503).
//
// OAUTH_KV holds MCP OAuth clients, grants and tokens; OAUTH_PROVIDER is
// injected at request time by @cloudflare/workers-oauth-provider.
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

declare global {
  interface __BaseEnv_Env {
    OAUTH_KV: KVNamespace;
    OAUTH_PROVIDER: OAuthHelpers;
    BOOTSTRAP_TOKEN: string;
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    ACCESS_ALLOWED_EMAILS?: string;
    // Optional comma-separated old origins whose owner pages redirect to
    // APP_ORIGIN after a hostname change (src/cloud/index.ts). Unset = off.
    LEGACY_ORIGINS?: string;
  }
}

export {};
