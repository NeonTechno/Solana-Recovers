-- ReKey passkey credential and session storage.
--
-- Applied automatically by PostgresCredentialStore.ensureSchema() on first
-- use (idempotent CREATE TABLE IF NOT EXISTS), and committed here as the
-- documented migration so operators can apply it manually with:
--   psql "$DATABASE_URL" -f server/migrations/001_passkeys.sql
--
-- SECURITY: session tokens are persisted only as SHA-256 hashes; the raw
-- token never leaves the server response to the legitimate client.

CREATE TABLE IF NOT EXISTS passkey_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  device_type TEXT NOT NULL DEFAULT 'singleDevice',
  backed_up BOOLEAN NOT NULL DEFAULT FALSE,
  transports TEXT[],
  created_at BIGINT NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS passkey_credentials_user_idx ON passkey_credentials (user_id);

CREATE TABLE IF NOT EXISTS passkey_sessions (
  token_hash TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS passkey_sessions_credential_idx ON passkey_sessions (credential_id);

CREATE INDEX IF NOT EXISTS passkey_sessions_expiry_idx ON passkey_sessions (expires_at);
