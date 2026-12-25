-- Sorella-Flash-V3.5 durable worker queue schema (PostgreSQL 14+).
-- Apply through your normal migration process; do not expose this database to workers directly.

CREATE TABLE IF NOT EXISTS sorella_workers (
  worker_id text PRIMARY KEY,
  max_concurrent_jobs integer NOT NULL CHECK (max_concurrent_jobs BETWEEN 1 AND 8),
  labels jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(labels) = 'array'),
  availability text NOT NULL CHECK (availability IN ('online', 'draining', 'offline')),
  active_jobs integer NOT NULL DEFAULT 0 CHECK (active_jobs >= 0),
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS sorella_build_jobs (
  job_id uuid PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  worker_id text REFERENCES sorella_workers(worker_id) ON DELETE SET NULL,
  lease_token uuid,
  lease_expires_at timestamptz,
  result jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (status = 'running' AND worker_id IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (status <> 'running' AND worker_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS sorella_jobs_queue_order
  ON sorella_build_jobs (created_at, job_id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS sorella_jobs_expired_leases
  ON sorella_build_jobs (lease_expires_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS sorella_jobs_worker_active
  ON sorella_build_jobs (worker_id) WHERE status = 'running';

-- Operational note: use a restricted application role. Workers must never receive DB credentials.
-- Keep this database private, encrypt backups, and define retention for completed/failed job payloads.
