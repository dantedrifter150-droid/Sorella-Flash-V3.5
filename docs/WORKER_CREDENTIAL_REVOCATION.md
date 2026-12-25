# Step 27 — fail-closed worker credential revocation

Step 27 adds an asynchronous revocation check to the worker credential authentication path.

## Behavior

- Each signed credential already carries a unique `jti` identifier.
- `WorkerCredentialOptions.isCredentialRevoked` accepts an asynchronous lookup for that identifier.
- The HTTP authentication path checks the signature, audience, expiration, and claims before consulting revocation state.
- A revoked credential is rejected.
- If the revocation lookup throws or its backing store is unavailable, authentication fails closed and returns no worker identity.
- Synchronous `verify()` remains a cryptographic/claims-only check; request authentication uses `authenticate()` so revocation I/O cannot be accidentally skipped by the HTTP handler.

## Production integration contract

Provide `isCredentialRevoked` from a durable shared store (for example, a PostgreSQL table or a shared cache). Store the credential ID and its expiration, and expire revocation records only after the credential can no longer be accepted, including the configured clock-skew allowance.

Do not use a process-local Set as the production source of truth: it is lost on restart and is not shared across API replicas. Revocation writes should be authenticated, audited, and restricted to trusted provisioning/admin operations. Never expose a public endpoint that accepts arbitrary credential IDs for revocation.

Example:

```ts
const authority = new WorkerCredentialAuthority(activeSecret, {
  keyId: "worker-key-current",
  previousKeys,
  isCredentialRevoked: async (credentialId) => {
    const row = await credentialStore.findByCredentialId(credentialId);
    return row !== null;
  }
});
```

The storage adapter is intentionally injected rather than tied to a specific database. This keeps the credential primitive portable while requiring deployments to choose a durable shared revocation store.

## Regression coverage

Tests cover an accepted credential, subsequent revocation, and fail-closed behavior when the revocation lookup throws. The synchronous verifier remains independent from asynchronous storage.

## Verification

Run `npm run typecheck` and `npm test`. A production rollout should additionally test revocation propagation across multiple API replicas and measure the added authentication lookup latency.
