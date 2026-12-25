-- Step 41: persistent worker-level circuit breaker state.
ALTER TABLE sorella_workers
  ADD COLUMN IF NOT EXISTS consecutive_failures integer NOT NULL DEFAULT 0
    CHECK (consecutive_failures >= 0),
  ADD COLUMN IF NOT EXISTS circuit_open_until timestamptz,
  ADD COLUMN IF NOT EXISTS circuit_probe_active boolean NOT NULL DEFAULT false;
