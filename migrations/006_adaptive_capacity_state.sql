CREATE TABLE IF NOT EXISTS sorella_adaptive_capacity_state (
  scope_id text PRIMARY KEY CHECK (scope_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'),
  state jsonb NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (jsonb_typeof(state) = 'object')
);

CREATE INDEX IF NOT EXISTS sorella_adaptive_capacity_state_updated_at_idx
  ON sorella_adaptive_capacity_state (updated_at);
