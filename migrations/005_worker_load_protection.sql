-- Step 43: persist worker host telemetry used to shed load before accepting more jobs.
ALTER TABLE sorella_workers
  ADD COLUMN IF NOT EXISTS load_cpu_percent double precision
    CHECK (load_cpu_percent IS NULL OR (load_cpu_percent >= 0 AND load_cpu_percent <= 100)),
  ADD COLUMN IF NOT EXISTS load_memory_percent double precision
    CHECK (load_memory_percent IS NULL OR (load_memory_percent >= 0 AND load_memory_percent <= 100)),
  ADD COLUMN IF NOT EXISTS load_reported_at timestamptz;
