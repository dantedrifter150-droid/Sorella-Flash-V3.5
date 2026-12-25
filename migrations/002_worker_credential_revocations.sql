-- Durable revocation records for short-lived worker bearer credentials.
-- Keep this table in the same private PostgreSQL database as the worker queue.

CREATE TABLE IF NOT EXISTS sorella_revoked_worker_credentials (
  credential_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS sorella_revoked_worker_credentials_expiry
  ON sorella_revoked_worker_credentials (expires_at);
