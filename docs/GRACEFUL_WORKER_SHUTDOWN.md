# Step 21 — graceful worker shutdown and draining

Step 21 gives worker processes an authenticated lifecycle transition so planned shutdowns stop new work without abandoning an active build.

## Shutdown sequence

When the worker process receives an aborted run signal:

1. It immediately requests `draining` availability from the worker API.
2. The control plane stops assigning new jobs to that worker.
3. The current `runOnce()` operation is allowed to finish and settle its lease.
4. The agent requests `offline` only after the active operation has returned.
5. The run loop removes its abort listener and exits.

The agent never marks itself offline before its current job has had an opportunity to complete or fail. If a lifecycle request cannot reach the API, the agent emits an error event; lease expiry and control-plane recovery remain the fallback.

## API and security

- Added authenticated `POST /v1/worker/availability`.
- Worker identity is derived from the authenticated credential, never from request JSON.
- Workers may request only `draining` or `offline`; they cannot promote themselves to `online`.
- Both control-plane implementations reject an `offline` transition while active jobs remain. PostgreSQL enforces this in the update predicate, so the check is atomic with the state change.
- A worker can therefore remain `draining` while it settles its final active lease, then transition to `offline`.
- Existing heartbeat and lease ownership rules remain in force while a worker is draining.

## Regression coverage

- HTTP tests verify authenticated drain/offline transitions and reject self-promotion to online.
- Agent tests abort during an active build and assert the sequence: drain request, successful job settlement, offline request.

## Verification and operational notes

Run:

```sh
npm run typecheck
npm test
```

This implements graceful process-level shutdown. The host supervisor still needs to deliver SIGTERM/AbortSignal, enforce an external shutdown deadline, and restart or quarantine workers that fail to exit. A real PostgreSQL integration test and a multi-worker staging exercise remain required before production use.
