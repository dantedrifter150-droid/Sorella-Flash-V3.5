# Step 20 — PostgreSQL lease-recovery lock ordering

Step 20 aligns the standalone PostgreSQL queue store's lease-recovery transaction with the worker-first lock order used by claim, heartbeat, settlement, and the control-plane recovery path.

## Risk addressed

The standalone `PostgresWorkerQueueStore.recoverExpiredLeases()` previously locked expired job rows and then updated their worker rows. Other state transitions lock worker rows before job rows. Under concurrent recovery and settlement, those opposing lock orders could form a database deadlock.

## Hardening

- Read candidate worker IDs without taking job locks.
- Lock candidate worker rows in deterministic worker-ID order.
- Lock expired jobs only for those prelocked workers, in deterministic worker/job order, using `FOR UPDATE SKIP LOCKED`.
- Recheck lease expiry in the locked job query. A lease that expires after the candidate scan is safely left for the next recovery pass rather than being processed without its worker lock.
- Keep the state transition inside one transaction and preserve rollback/release behavior.

## Verification

The queue-store regression test asserts that the worker-row lock precedes the expired-job lock, the eligible job is requeued, and the transaction commits and releases its connection.

Run:

```sh
npm run typecheck
npm test
```

## Production boundary

The lock-order fix reduces a known deadlock risk; it does not replace testing against a live PostgreSQL instance under concurrent load. Run integration tests with the actual PostgreSQL version and pool adapter before production rollout.
