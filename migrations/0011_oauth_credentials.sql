-- MCP apps connected through OAuth are agent credentials of kind 'oauth'.
-- They never get a usable bearer token: token_hash holds a discarded random
-- value, and bearer authentication only accepts kind 'token'. The OAuth grant
-- id is recorded on the app's first /mcp call so dashboard revocation can also
-- delete the grant.
ALTER TABLE agent_credentials
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'token' CHECK (kind IN ('token', 'oauth'));
ALTER TABLE agent_credentials ADD COLUMN oauth_client_name TEXT;
ALTER TABLE agent_credentials ADD COLUMN oauth_grant_id TEXT;
