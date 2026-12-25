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

## Infrastructure execution boundary

`WorkerCapacityActuator` applies an approved adaptive-capacity result through a
provider-neutral `WorkerProvisioningProvider` contract. It verifies that fresh
provider inventory matches the evaluation before making changes, checks configured
minimum and maximum capacity, and verifies the resulting inventory after each
operation.

Scale-up requests carry a stable operation idempotency key and must return the
exact set of new worker IDs. Scale-down selects only idle online workers, requests
drain, re-reads inventory, and refuses termination unless every selected worker
is confirmed draining with zero active jobs. It then verifies that termination
actually reduced inventory to the target.

The provider implementation is responsible for durable idempotency across
process restarts, enforcing CPU/memory/disk/process limits at the host, securing
worker registration credentials, and implementing safe drain/termination. A
Firecracker deployment should implement this contract on dedicated Linux hosts
with KVM, jailer/seccomp, read-only root filesystems, ephemeral workspaces, and
network isolation. The repository contains the contract and actuator, not a
deployed cloud provider or a live Firecracker host controller. Do not enable
automatic capacity changes until a real provider adapter and its integration
tests are deployed.

### Cross-replica capacity serialization

Capacity mutations must be serialized per fleet scope. Supply
`PostgresWorkerCapacityLock` to `WorkerCapacityActuator` in multi-replica
deployments; it holds a PostgreSQL session advisory lock across inventory
validation, provisioning/draining, and final inventory verification. This
prevents two API replicas from applying overlapping stale capacity evaluations
to the same fleet. Use `InMemoryWorkerCapacityLock` only for tests or a
single-process local environment; it does not coordinate separate processes.

The lock connection must remain available for the duration of the provider
operation. Keep provider calls bounded by explicit network/request deadlines so
a stuck infrastructure API cannot hold the fleet lock indefinitely. Advisory
locks are released when the session ends, including connection loss. Provider
idempotency remains required because a process can lose its connection after
the infrastructure operation succeeds but before its result is observed.


## Durable capacity-operation journal (migration 007)

Apply `007_capacity_operations.sql` and use `PostgresCapacityOperationStore` to persist each approved capacity mutation independently of the advisory lock. The journal records the fleet scope, stable operation ID, desired and previous worker counts, phase, changed worker IDs, revision, timestamps, and a bounded error description. Phase transitions use revision compare-and-swap, so concurrent or stale writers cannot silently overwrite recovery state. Duplicate operation creation is rejected.

The phases distinguish planned, provisioning, draining, terminating, applied, failed, and needs-reconciliation operations. A process restart can query non-terminal records and reconcile them against provider inventory before retrying. The journal is a recovery primitive; it does not by itself make an infrastructure provider idempotent or safely replay an ambiguous external request. Keep provider-side idempotency keys, and never infer success from a journal phase without fresh inventory verification. The in-memory adapter is for tests only.

### Bounded recovery discovery

Both capacity-operation store adapters expose `listNonTerminal(scopeId, limit)`.
The query returns only non-terminal operations, oldest first, with a bounded
page size (1–500; default 100). A recovery worker should poll each fleet scope,
fetch fresh provider inventory, and reconcile each operation against observed
worker state before taking action. Treat `provisioning`, `draining`, and
`terminating` as potentially ambiguous external operations after a crash:
do not replay them solely because their journal phase is incomplete. Persist
the reconciliation decision with the operation's current revision, and use
provider idempotency keys for any operation that must be resumed. Terminal
records are excluded; operational history should be retained separately
according to the deployment's audit-retention policy.

### Conservative recovery assessment

`assessCapacityOperationRecovery(operation, freshInventory)` is a pure,
side-effect-free decision helper. It can identify a still-unstarted planned
operation, verify a provisioning or termination result against journaled
worker IDs and the observed target count, or confirm that selected workers are
drained and idle before termination continues. Ambiguous or inconsistent
states always return `manual-reconciliation`. The helper never calls the
provider, advances the journal, or authorizes blind retries; the caller must
persist any resulting phase change with compare-and-swap and use the provider's
stable idempotency keys for permitted lifecycle calls.


### Locked recovery coordinator

`CapacityOperationRecoveryService` ties bounded journal discovery to a fresh
provider inventory snapshot while holding the same per-scope
`WorkerCapacityLock` used by capacity mutations. It uses revision-checked
journal transitions to mark inventory-verified provisioning/termination as
applied, and to move inconsistent operations into `needs-reconciliation`.
Revision conflicts are reported per operation rather than overwriting newer
state.

The coordinator intentionally does not provision, drain, or terminate workers.
It reconciles only the oldest non-terminal operation per pass: later journal
entries may depend on earlier outcomes, so one inventory snapshot is never
applied to multiple operations as if they were independent. A still-planned
operation and a safely-drained operation are returned as `action-required`
for a separately approved executor to handle. This keeps crash recovery
observable and serialized without turning a restart into an implicit
authorization to mutate infrastructure. Use the same PostgreSQL advisory-lock
implementation for both the actuator and recovery service in multi-replica
deployments.


### Evidence-checked operator resolution

`CapacityOperationOperatorReconciliationService` is the explicit close-out path for a journal entry in `needs-reconciliation`. It runs under the same per-scope capacity lock, reloads the record, requires the operator's expected revision, and obtains a fresh provider inventory before changing the journal. The operator must provide a meaningful evidence note; the note is retained in the bounded journal error/evidence field.

An `applied` resolution is accepted only when every journaled worker ID and the desired fleet count are confirmed by inventory. A `failed` resolution is accepted only when the original worker count is restored and the journaled scale-up workers are absent or the selected scale-down workers are back online. Any mismatch leaves the record in `needs-reconciliation` for further investigation. The service never provisions, drains, or terminates workers. This is an evidence gate, not identity or role-based authorization: the application must expose it only through an authenticated, audited operator endpoint.
