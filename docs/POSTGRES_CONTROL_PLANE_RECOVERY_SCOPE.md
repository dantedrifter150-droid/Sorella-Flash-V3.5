# Step 22 — lock-scoped PostgreSQL lease recovery

Step 22 applies the worker-first lock-order rule to the persistent control-plane facade as well as the standalone queue store.

## Risk addressed

The control-plane recovery transaction already discovered expired-job owners and locked those worker rows first. Its final expired-job query, however, could still select every expired job rather than only jobs owned by that prelocked worker set. A job that became eligible after the candidate scan could therefore be locked without first locking its worker row.

## Hardening

- The final `FOR UPDATE SKIP LOCKED` query is now constrained by `worker_id = ANY($1::text[])`.
- The parameter is exactly the set of worker IDs locked earlier in the same transaction.
- The locked query still rechecks the lease-expiry predicate.
- An empty candidate set passes an empty worker-ID array and cannot select jobs.
- The same worker-first, then job-row ordering is now enforced by both PostgreSQL recovery implementations.

## Regression coverage

Tests assert that the final job query is scoped to the prelocked worker IDs, that the worker lock precedes the job lock, and that an empty candidate set recovers no jobs.

## Verification boundary

Run `npm run typecheck` and `npm test`. These tests verify query construction and transaction behavior through the repository's SQL test doubles. A real PostgreSQL concurrency test remains necessary to validate deadlock behavior under concurrent claim, heartbeat, settlement, and recovery load.
