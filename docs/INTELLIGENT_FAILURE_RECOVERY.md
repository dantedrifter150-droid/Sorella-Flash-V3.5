# Step 40 — intelligent failure recovery

Sorella classifies worker-reported failures before deciding whether to put a job
back into the queue. Classification is deterministic and independent of the
worker runtime, so the in-memory and PostgreSQL control planes use the same policy.

## Failure categories

- **Permanent:** invalid or malformed requests, authorization failures,
  unsupported operations, and explicit policy/security violations. These fail
  immediately and do not consume more worker capacity.
- **Transient:** timeouts, network/connection failures, temporary dependency
  outages, and common throttling/gateway responses. These are retried only while
  the job has attempts remaining.
- **Unknown:** unrecognized errors retain bounded retries for compatibility.
  The attempt limit remains authoritative and prevents endless retry loops.

Lease expiration is treated separately as a worker/transport failure and retains
the existing bounded retry behavior. A stale worker cannot settle a recovered
lease because the lease token remains the settlement authority.

## Safety boundaries

This policy does not increase max attempts, bypass admission controls, retry
permanent failures, or claim exactly-once execution. Error text remains bounded
by the existing 2,000-character persistence limit. The classifier is a policy
hint; the control plane remains responsible for atomic state transitions.

## Verification

Run `npm run typecheck` and `npm test`. CI is the authoritative verification
for the repository's locked dependency and runtime environment.
