# Step 30 — PostgreSQL worker authentication composition

Use `createPostgresWorkerAuthentication` to construct the credential authority and its durable revocation store as one security composition.

```ts
import { createPostgresWorkerAuthentication } from "./core/postgres-worker-authentication.js";
import { databasePool } from "./database.js";

const { authority, revocations } = createPostgresWorkerAuthentication(
  databasePool,
  process.env.SORELLA_WORKER_SIGNING_SECRET!,
  {
    keyId: "worker-key-current",
    previousKeys: []
  }
);

const workerHttpHandler = createSorellaWorkerHttpHandler(workers, {
  authenticateWorker: (request) => authority.authenticate(request)
});

// Trusted administrative path only:
// await revocations.revoke(credentialId, credentialExpiresAtMs);
```

The composition owns the revocation callback; callers cannot replace it with a permissive callback. Every API replica should use the same private PostgreSQL database and the same active/previous signing-key configuration. The authority fails closed if the database lookup fails.

This helper does not create a database, apply migrations, provision secrets, or expose a public revocation endpoint. Apply migrations in order and keep credential revocation behind a trusted administrative boundary. Validate against the actual PostgreSQL driver and deployment before production use.

## Verification

The composition tests confirm that authentication queries the shared revocation table, releases connections, fails closed when the pool is unavailable, and does not allow a caller-supplied callback to bypass the database check.
