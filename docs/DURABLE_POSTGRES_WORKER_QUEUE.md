# Durable PostgreSQL worker queue

Step 15 adds a PostgreSQL-backed persistence adapter for the worker queue. Apply `migrations/001_worker_queue.sql` to a private PostgreSQL 14+ database, then provide a small adapter around your PostgreSQL pool implementing the exported `SqlPool` / `SqlConnection` interfaces.

## What is persisted

- Worker registration, availability, capacity, labels, and heartbeat timestamp.
- Build job payloads, idempotency keys, attempts, status, results, and bounded failure text.
- Active worker leases, random lease tokens, and expiry timestamps.

## Concurrency guarantees

Job claiming runs in a database transaction and locks the worker row before checking capacity. The selected queued job is reserved using `FOR UPDATE SKIP LOCKED`, then the job lease and worker active count are updated before commit. Multiple API replicas can claim different jobs without relying on a process-local mutex.

Heartbeat, completion/failure, and lease recovery also use transactions. Lease completion checks the worker ID, job ID, token, running state, and database-side expiry. Lease expiry recovery locks candidate jobs with `SKIP LOCKED`, so concurrent recovery processes do not process the same expired row.

## Wiring

```ts
import { PostgresWorkerQueueStore } from "sorella-flash-v3-5";
import { pool } from "./database.js"; // Your trusted PostgreSQL pool adapter.

const queue = new PostgresWorkerQueueStore(pool);
await queue.registerWorker({ workerId: "worker-01", maxConcurrentJobs: 2 });
const job = await queue.enqueue(validatedPayload, "request-unique-key", 2);
const lease = await queue.claimNext("worker-01", 90_000);
```

The adapter intentionally accepts an injected pool. This repository does not add a database driver, credentials, hosted database, or infrastructure. That keeps provider choice open and prevents accidental paid-resource creation.

## Production security requirements

- Keep the database private; do not give workers direct database credentials.
- Put the adapter behind an authenticated API/control-plane service. Derive worker identity from verified credentials, not request bodies.
- Validate and bound payloads before enqueueing. The adapter is a persistence layer, not a substitute for API validation or Firecracker isolation.
- Use TLS, least-privilege database roles, encrypted backups, monitoring, and retention/cleanup policies for completed jobs.
- Run lease recovery as a supervised scheduled worker. Alert on repeated expiries and quarantined runtimes.
- Test the exact PostgreSQL version and pool implementation in staging before production.

## Integration boundary

This is a durable storage adapter, not yet a drop-in replacement for the in-memory `WorkerControlPlane` facade. The next integration task is to make the scheduler depend on a shared persistence interface and route all state transitions through this adapter. No live database has been connected or tested in this repository step.
