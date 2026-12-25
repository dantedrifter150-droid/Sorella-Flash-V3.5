# Authenticated worker communication API

Step 17 adds a worker-only HTTP boundary around the persistent worker control plane. It is deliberately separate from the end-user build API so user sessions cannot be mistaken for worker credentials.

## Mount the handler

```ts
import { createServer } from "node:http";
import { createSorellaWorkerHttpHandler, PostgresWorkerControlPlane } from "./index.js";
import { databasePool, verifyWorkerCredential } from "./host-adapters.js";

const controlPlane = new PostgresWorkerControlPlane(databasePool);
const workerHandler = createSorellaWorkerHttpHandler(controlPlane, {
  async authenticateWorker(request) {
    // Verify a short-lived credential or trusted mTLS identity.
    // The verifier must resolve the worker ID from trusted credential claims.
    const verified = await verifyWorkerCredential(request);
    return verified ? { workerId: verified.workerId } : null;
  }
});

createServer((request, response) => { void workerHandler(request, response); }).listen(8081);
```

The credential verifier and listener/TLS configuration belong to the host application. Do not implement authentication by trusting a worker ID supplied in JSON or an unverified header.

## Routes

All routes require a verified worker identity:

| Method and path | Purpose |
| --- | --- |
| POST `/v1/worker/heartbeat` | Renew heartbeat and active leases; body contains `activeJobIds`. |
| POST `/v1/worker/claim` | Claim the next eligible job; body must be empty. |
| POST `/v1/worker/jobs/:jobId/complete` | Submit a bounded build result and lease token. |
| POST `/v1/worker/jobs/:jobId/fail` | Report a bounded failure reason and lease token. |

A successful claim returns the lease token only to the authenticated worker that claimed the job. The worker must keep that token secret and present it when completing or failing the job. The server derives the worker ID from the authentication callback for every operation.

## Security properties

- Separate worker authentication callback; no fallback to end-user identity.
- No worker ID accepted in request bodies.
- No unauthenticated health or discovery endpoint on the worker handler.
- JSON content-type enforcement, bounded request bodies, bounded result output, strict active-job list validation.
- Lease token is required for settlement and is never included in generic error responses.
- Responses disable caching and MIME sniffing; no permissive CORS is enabled.
- Internal database/control-plane errors are replaced with a generic conflict response.

## Production requirements and boundaries

The application must provide a real verifier backed by short-lived credentials or mTLS, TLS termination, network policy, credential rotation/revocation, rate limiting, audit logging, and monitoring. Prefer a private worker network. Never give workers database credentials. Do not log authorization headers, lease tokens, or full job payloads.

This handler does not provision workers, issue credentials, establish a network listener, run Firecracker, or create a PostgreSQL database. It only provides the authenticated HTTP protocol around the existing control-plane interface. The host must mount it and pass the persistent PostgreSQL-backed control plane. Stage against the actual database driver and worker deployment before production.
