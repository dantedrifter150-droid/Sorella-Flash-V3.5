# Step 24 — bounded worker API retry backoff

Step 24 prevents a fleet of workers from repeatedly hammering the control plane when API requests fail.

## Behavior

- Successful claim/idle cycles continue using the configured normal polling interval.
- Consecutive worker-loop errors trigger exponential backoff.
- Backoff is bounded by `errorBackoffMaxMs` (30 seconds by default).
- A 50–100% jitter factor spreads retries across workers and reduces synchronized retry bursts.
- The failure counter resets after a successful `runOnce()`.
- Aborting the worker signal interrupts the wait immediately so graceful draining can begin.

## Configuration

`WorkerAgentOptions.errorBackoffMaxMs` accepts the same safe timing range as other worker timing options. Hosts may inject `random` for deterministic tests; production defaults to `Math.random()`.

The exported `calculateWorkerErrorBackoffMs` helper validates its inputs and is covered for exponential growth, jitter, maximum capping, and invalid configuration.

## Verification

Run `npm run typecheck` and `npm test`.

This is client-side retry protection, not a substitute for API-side rate limiting, circuit breakers, or service-level admission control.
