# Persistent worker control plane integration

Step 16 connects the durable PostgreSQL queue to a control-plane facade that replaces the in-memory scheduler for deployments that have a PostgreSQL pool.

## Use the persistent facade

```ts
import { PostgresWorkerControlPlane } from "./core/postgres-worker-control-plane.js";
import { databasePool } from "./database.js"; // Supply your own trusted PostgreSQL pool adapter.

const workers = new PostgresWorkerControlPlane(databasePool, {
  leaseDurationMs: 90_000,
  heartbeatTimeoutMs: 30_000,
  maxAttempts: 2
});

await workers.registerWorker({ workerId: "build-worker-01", maxConcurrentJobs: 2 });
const job = await workers.enqueue(validatedBuildPayload, "webforge-build-request-123");
const lease = await workers.claimNext("build-worker-01");
if (lease) {
  // Deliver the lease to an authenticated worker transport.
  // The worker runs the already-defined isolated build runner, then reports:
  // await workers.complete(workerId, lease.jobId, lease.leaseToken, result);
}
```

## Integrated operations

- Registration and draining/offline state persist in PostgreSQL.
- Enqueue uses the database idempotency constraint.
- Claiming checks worker heartbeat and concurrency while locking the worker row, then reserves a FIFO job using `FOR UPDATE SKIP LOCKED`.
- Heartbeats verify the exact active-job set and renew leases.
- Completion/failure validates the worker, job, lease token, and lease expiry inside a transaction.
- Failures are retried up to the configured attempt count.
- Expiry recovery marks stale workers offline, requeues retryable jobs, and fails exhausted jobs.
- Queue statistics and job/worker reads come from shared database state.

All API replicas must use the same private PostgreSQL database. The database transaction is the source of truth; no process-local job map is used by this facade.

## Lock ordering

Worker-related state transitions acquire worker rows before active job rows. Expiry recovery first identifies affected workers, locks worker rows in stable order, and then locks expired job rows. This consistent ordering reduces deadlock risk between heartbeat, claim, settlement, and recovery operations.

## Required before production

This step does not create a PostgreSQL database, network worker transport, authentication system, or Firecracker host. Supply a tested PostgreSQL pool adapter and apply the migration from Step 15. Keep DB credentials server-side; workers must authenticate through a control-plane API and must never receive database credentials or lease tokens belonging to other workers.

The existing in-memory `WorkerControlPlane` remains available for unit tests and local prototypes. Use `PostgresWorkerControlPlane` for multi-replica deployments after staging integration tests against the actual PostgreSQL version and driver.
