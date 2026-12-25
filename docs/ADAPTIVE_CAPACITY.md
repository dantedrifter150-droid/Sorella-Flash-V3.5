# Adaptive worker capacity planner

`evaluateAdaptiveCapacity` coordinates the predictive scale-up guardrails and
conservative scale-down guardrails into one advisory decision. Both policies
must agree on the current worker count and minimum capacity floor.

Scale-up has priority whenever its guarded recommendation is actionable.
Otherwise, scale-down can be recommended only when its independent fresh-sample,
sustained-low-load, idle-worker, cooldown, and capacity-floor checks pass.
The result includes both policy evaluations and a combined next state so the
caller can persist each policy's progression.

This module does not provision, drain, or terminate workers. Persist the returned
state durably and route approved recommendations through the existing worker
registration, lease, drain, and operator-control lifecycle. Apply the reported
worker count only after the underlying capacity operation succeeds.

## Durable decision state

Use `AdaptiveCapacityStateStore` to retain the two guardrail state machines
between evaluations. `InMemoryAdaptiveCapacityStateStore` is intended for
tests and local development. `JsonFileAdaptiveCapacityStateStore` provides
atomic per-scope file replacement for a single application process and stores
files with owner-only permissions.

Give each independent queue or region a stable, validated scope ID. Persist
the planner's returned `nextState` and increment the record revision only
after the caller has accepted the evaluation. The JSON adapter is not a
multi-instance coordination mechanism: production deployments with multiple
orchestrator instances should implement the interface using a transactional
database and revision compare-and-swap to prevent lost updates. Do not treat
a recommendation as a completed worker lifecycle operation.

## PostgreSQL multi-instance persistence

Apply migration `006_adaptive_capacity_state.sql` and use
`PostgresAdaptiveCapacityStateStore` with the shared SQL pool. The store uses
an atomic upsert guarded by the caller's expected revision. New scopes start
with expected revision `-1` and record revision `0`; every subsequent save
must advance exactly one revision. A stale writer receives a revision-conflict
error and must reload state and reevaluate rather than overwrite newer policy
progress.

This persists planner state safely across replicas. It does not automatically
schedule evaluations or provision/drain workers; those remain explicit
orchestrator responsibilities.

## Coordinator integration

Use `AdaptiveCapacityCoordinator` as the application boundary for a scaling
evaluation. Construct it with a state-store adapter and a stable scope ID, then
call `evaluateAndPersist(samples, config)` for each fresh queue snapshot batch.
It loads the latest state, runs the combined guardrails, and commits the next
revision. On a typed revision conflict it reloads and reevaluates, up to the
configured retry limit; infrastructure and validation failures are surfaced
without being mistaken for concurrency conflicts.

The returned object includes the advisory decision, committed revision,
evaluation timestamp, and retry count. The caller remains responsible for
supplying fresh samples, validating current worker inventory, applying
operator/automation approval policy, and executing worker lifecycle operations.
A persisted recommendation is not proof that capacity has changed.
