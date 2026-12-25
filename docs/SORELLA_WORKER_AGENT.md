# Step 18 — Sorella Worker Agent

Step 18 adds the worker-side agent loop that consumes jobs from the authenticated worker API and delegates builds to an injected isolated runner.

## Responsibilities

- Polls the worker claim endpoint and handles an empty queue without invoking the runner.
- Uses a credential callback for each API request; credentials are never embedded in source or job payloads.
- Validates the claimed lease and build payload before execution.
- Constructs the fixed `npm run build` request with network access disabled and no secrets.
- Delegates execution only to the injected `IsolatedBuildRunner`; it never invokes a local shell or process.
- Renews the active lease with periodic heartbeats while a build is running.
- Reports success or failure with the lease token and claimed job ID.
- Runs continuously until its supplied `AbortSignal` is aborted.
- Uses HTTPS for remote API endpoints and permits HTTP only for localhost development.

## Example integration

```ts
import { SorellaWorkerAgent, SandboxBuildRunner } from "./index.js";
import { firecrackerRuntime } from "./worker-runtime-adapter.js";
import { getShortLivedWorkerCredential } from "./worker-credential-adapter.js";

const agent = new SorellaWorkerAgent({
  baseUrl: process.env.SORELLA_WORKER_API_URL!,
  workerId: process.env.SORELLA_WORKER_ID!,
  credential: getShortLivedWorkerCredential,
  fetch,
  runner: new SandboxBuildRunner(firecrackerRuntime),
  onEvent(event) {
    // Send sanitized operational metrics to your monitoring system.
    // Never log lease tokens, credentials, or full project contents.
    process.stdout.write(JSON.stringify(event) + "\n");
  }
});

const shutdown = new AbortController();
process.once("SIGTERM", () => shutdown.abort());
process.once("SIGINT", () => shutdown.abort());
await agent.run(shutdown.signal);
```

The example adapters, environment variables, process entrypoint, and runtime provisioning are host-application responsibilities; this repository does not claim they are already configured.

## Operational behavior

The current agent processes one job at a time per instance. Scale by running multiple registered worker instances, each with its own trusted identity and concurrency registration. The API/control plane remains responsible for queue capacity, lease ownership, retries, and expiry recovery.

If build execution or result reporting fails, the agent attempts to report failure. If it cannot reach the API, it leaves the lease to expire so the persistent control plane can recover/requeue the job. A stale worker must not retry settlement with an old lease token.

## Security boundaries

- The worker ID is configuration/identity metadata; server-side authentication must bind the presented short-lived credential or mTLS certificate to the registered worker ID.
- Use a private worker network, TLS, credential rotation/revocation, least-privilege host permissions, and a hardened runtime adapter.
- The injected runner must be a real disposable sandbox or microVM adapter. Do not inject a local process runner for untrusted project code.
- Keep credentials out of environment variables visible to build sandboxes; the runtime policy must continue to provide no secrets and no network.
- Add host-level resource monitoring, worker draining, and graceful deployment controls before production.

## Current limitations

This is the worker agent orchestration loop, not a deployed worker service. It does not register workers, issue credentials, provision Firecracker, connect a live database, install dependencies, or create a cloud fleet. The repository still needs a concrete trusted credential adapter, production fetch transport configuration, a real sandbox runtime/control plane, and deployment/monitoring. The worker API's heartbeat endpoint and control-plane lease renewal must be deployed together with this agent.
