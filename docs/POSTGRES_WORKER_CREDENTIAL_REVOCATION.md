# Step 28 — durable PostgreSQL credential revocation

Step 28 supplies a production-oriented PostgreSQL adapter for the revocation callback introduced in Step 27.

## Storage

Migration `002_worker_credential_revocations.sql` creates `sorella_revoked_worker_credentials` with:

- Credential UUID (`jti`) as the primary key.
- Revocation expiry timestamp.
- Revocation creation timestamp.
- An expiry index for cleanup.

## Adapter

`PostgresWorkerCredentialRevocationStore` provides:

- `revoke(credentialId, expiresAtMs)` — stores a revocation until the credential can no longer be accepted; duplicate writes preserve the later expiry.
- `isRevoked(credentialId)` — checks revocation using PostgreSQL's clock.
- `deleteExpired()` — removes expired rows for scheduled cleanup.

All methods acquire and release their own connection. Invalid credential IDs are rejected or treated as non-matches before querying.

## Authentication wiring

```ts
const revocations = new PostgresWorkerCredentialRevocationStore(pool);
const authority = new WorkerCredentialAuthority(activeSecret, {
  keyId: "worker-key-current",
  previousKeys,
  isCredentialRevoked: (credentialId) => revocations.isRevoked(credentialId)
});
```

Call `revoke(jti, expMs)` only from a trusted administrative or provisioning path. The credential's `jti` and `exp` claims can be decoded by a trusted issuance/revocation service after verifying the token; never accept arbitrary IDs from unauthenticated callers.

## Operations

Apply migrations in order. Schedule `deleteExpired()` as a maintenance task. Keep this database private, use a least-privilege application role, and monitor revocation lookup latency because the worker authentication path intentionally fails closed when the store is unavailable.

## Verification

The adapter tests cover persistence, database-clock expiry predicates, invalid input, cleanup, and connection release. Run `npm run typecheck` and `npm test`. Validate migration behavior against a real PostgreSQL instance before production rollout.
