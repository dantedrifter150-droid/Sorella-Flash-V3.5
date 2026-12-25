-- Step 42: distinguish automatic heartbeat timeouts from operator-disabled workers.
ALTER TABLE sorella_workers
  ADD COLUMN IF NOT EXISTS offline_reason text
    CHECK (offline_reason IN ('heartbeat-timeout', 'operator'));
