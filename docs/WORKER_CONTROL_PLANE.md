# Worker control plane

This module is the first scheduler/control-plane implementation for Sorella build workers. It provides a bounded in-memory queue, worker registration and health, job claiming, lease heartbeats, completion/failure reporting, retry limits, and expired-lease recovery.

## Lifecycle

1. The trusted API enqueues a validated project snapshot with an idempotency key.
2. A worker registers with a bounded concurrency limit and sends periodic heartbeats.
3. An online, fresh worker claims the oldest queued job while capacity remains.
4. The control plane issues a random lease token and expiry. Worker reports must match worker ID, job ID, and token.
5. The worker heartbeats with its exact active job IDs; leases are extended only when the reported set matches.
6. Completion stores a bounded runner result; failure retries within the configured attempt budget.
7. Expired leases are requeued or terminally failed. Workers missing heartbeats become offline and receive no new work.

## Security boundary

This class is an internal service, not an authenticated network endpoint. A production HTTP/RPC adapter must authenticate each worker using short-lived credentials or mTLS, derive worker identity from verified credentials (never request JSON), authorize job operations, rate-limit heartbeats and reports, and avoid exposing lease tokens to unrelated users. Worker IDs and lease tokens are not substitutes for transport authentication.

The scheduler validates payload paths, file sizes, workspace size, and resource limits. The Firecracker runtime remains responsible for actual microVM isolation. The worker must independently enforce its own runtime policy and must not trust arbitrary job commands.

## Current limitations

The initial state is in memory and protected by a process-local async mutex. It is suitable for deterministic tests and a single-process prototype only. It is not durable, not multi-instance safe, and does not yet launch or communicate with real workers. Before production, replace the state operations with transactional shared storage, implement a durable queue/outbox, add worker authentication and transport, add worker heartbeats as a background service, and connect the worker daemon to FirecrackerSandboxRuntime.

No external infrastructure, paid resources, or worker machines are provisioned by this step.