# Step 41 — worker circuit breakers

Sorella isolates a worker after repeated infrastructure/transient failures so
that more queued jobs are not assigned to a worker that is likely unhealthy.

## Policy

- Three consecutive counted failures open the worker circuit.
- The default cooldown is 30 seconds.
- During cooldown, the worker cannot claim new work.
- After cooldown, exactly one half-open probe may be leased. Concurrent claims
  are rejected while that probe is active.
- A successful probe closes the circuit and resets the failure count.
- A failed probe reopens the circuit for another full cooldown.
- Permanent request/configuration failures are ignored for worker-health
  accounting; a bad user request must not quarantine a healthy worker.
- A normal worker heartbeat does not close the circuit. Only a successful
  completed job proves the worker can execute work again.

The persistent PostgreSQL state is added by migration
`003_worker_circuit_breakers.sql`. Apply migrations before deploying code that
reads the new columns. Existing workers default to a closed circuit.

## Automatic worker recovery

A worker that was marked offline because its heartbeat became stale can return
to service by sending a valid heartbeat. Recovery is transactional and checks
that the reported active-job IDs exactly match its still-running leases. Every
such lease must remain unexpired; otherwise lease maintenance must recover the
job before the worker can return. Valid active leases are renewed as part of
the heartbeat, and the worker is restored to online without dropping its work.

A worker explicitly set to offline is not automatically re-enabled. The
persistent `offline_reason` field distinguishes operator-disabled workers from
heartbeat timeouts, even if a long time passes before the worker reconnects.
Recovery does not reset an open circuit breaker; the worker must still pass the
normal half-open probe before receiving new work. Apply migration
`004_worker_recovery_state.sql` before deploying this recovery behavior.

## Boundaries

The breaker is worker-scoped, not project-scoped. It does not change job retry
limits or lease-token settlement. An open circuit only blocks new claims;
already leased jobs may settle normally.


## Worker load protection

Workers may report host CPU and memory utilization (percentages from 0 to 100)
with each heartbeat. At the default 90% CPU or 90% memory threshold, the
control plane stops assigning that worker new jobs. Existing leases continue
normally and can be renewed and settled; load shedding is not job cancellation.

A subsequent healthy heartbeat immediately makes the worker eligible again,
subject to normal concurrency and circuit-breaker checks. If a heartbeat omits
load telemetry, the previous sample is cleared rather than treated as current.
The worker agent accepts an optional trusted `getLoad` callback; deployments
should source these values from their host/runtime telemetry, not from
untrusted project code.

PostgreSQL deployments must apply `migrations/005_worker_load_protection.sql`.
The in-memory and PostgreSQL control planes use the same default thresholds.
This is admission control based on reported host utilization, not a hard
resource sandbox; enforce CPU and memory limits in the isolated runtime too.
