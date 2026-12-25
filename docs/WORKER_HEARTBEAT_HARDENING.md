# Step 19 — Worker heartbeat and settlement hardening

Step 19 closes a race between periodic worker heartbeats and job settlement.

## Problem addressed

The worker agent previously launched heartbeat requests on an interval without tracking an in-flight request. A build could finish while its last heartbeat was still pending, allowing the agent to report completion before it knew whether the control plane had renewed the lease. Overlapping heartbeat calls could also accumulate when the worker API was slow.

## Behavior

- At most one heartbeat request is in flight for a job.
- When build execution finishes, the agent stops scheduling heartbeats and waits for the current heartbeat request to settle.
- The agent reports completion only after the final heartbeat succeeds.
- If the final heartbeat fails, the agent does not report a successful build. It attempts the normal failure settlement path; if the API is unavailable, lease expiry and control-plane recovery remain the fallback.
- Heartbeat scheduling is stopped on both success and failure paths.

## Verification

The worker-agent test suite includes a controlled race test: the build finishes while a heartbeat is pending, the heartbeat then fails, and the test asserts that completion is never submitted and failure settlement is attempted.

Run the repository checks with:

```sh
npm run typecheck
npm test
```

GitHub Actions runs the same checks on pushes and pull requests to `main`.

## Remaining production boundary

This hardening improves the worker agent's lease discipline; it does not create or deploy a worker daemon, credential issuer, TLS listener, PostgreSQL instance, Firecracker/KVM host, or monitoring stack. Those remain host-infrastructure responsibilities and must be implemented and verified before untrusted builds are processed in production.
