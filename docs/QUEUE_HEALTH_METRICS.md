# Step 25 — queue and worker health metrics

Step 25 expands the control plane's queue statistics into operational health signals in both in-memory and PostgreSQL implementations.

## Metrics exposed by `queueStats()`

- Job totals: queued, running, completed, and failed.
- Worker lifecycle totals: online, draining, offline, and stale-online workers.
- Expired running leases awaiting recovery.
- Oldest queued job creation timestamp.
- Oldest queued job age in milliseconds.

The PostgreSQL implementation calculates queue age using database time to avoid relying on API-host clock synchronization. Stale workers are counted separately from workers explicitly marked offline.

## Why it matters

These signals help an operator distinguish an empty queue from a stuck queue, detect workers that stopped heartbeating, see whether planned drains are in progress, and identify leases that need recovery. They also provide a foundation for future autoscaling and alert thresholds.

## Verification

The in-memory and PostgreSQL tests cover queue age, expired leases, and worker lifecycle counts. Run `npm run typecheck` and `npm test`.

The metrics are exposed through the control-plane method; this step does not create a public metrics endpoint or connect an external monitoring provider.
