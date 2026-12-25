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

## Boundaries

The breaker is worker-scoped, not project-scoped. It does not change job retry
limits, lease-token settlement, or worker availability. An open circuit only
blocks new claims; already leased jobs may settle normally.
