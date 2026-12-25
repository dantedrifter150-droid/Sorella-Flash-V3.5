CREATE TABLE IF NOT EXISTS sorella_capacity_operations (
  scope_id text NOT NULL CHECK (scope_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$'),
  operation_id text NOT NULL CHECK (operation_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$'),
  phase text NOT NULL CHECK (phase IN (
    'planned', 'provisioning', 'draining', 'terminating',
    'applied', 'needs-reconciliation', 'failed'
  )),
  desired_workers integer NOT NULL CHECK (desired_workers >= 0),
  previous_workers integer NOT NULL CHECK (previous_workers >= 0),
  changed_worker_ids jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(changed_worker_ids) = 'array'),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  PRIMARY KEY (scope_id, operation_id)
);

CREATE INDEX IF NOT EXISTS sorella_capacity_operations_recovery_idx
  ON sorella_capacity_operations (scope_id, updated_at)
  WHERE phase IN ('planned', 'provisioning', 'draining', 'terminating', 'needs-reconciliation');
