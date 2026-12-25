# Step 26 — signed short-lived worker credentials

Step 26 adds a concrete HMAC-SHA256 bearer credential authority for the worker-only API.

## Credential properties

- Worker identity is signed into the token; request JSON cannot choose the identity.
- Tokens are audience-bound to \`sorella-worker\` and versioned.
- Default lifetime is five minutes; the default maximum is fifteen minutes.
- Signing secrets must contain at least 32 bytes.
- Signature verification uses constant-time comparison.
- Expired, malformed, tampered, wrong-audience, and invalid-lifetime credentials are rejected.
- The authority exposes \`authenticate(request)\`, which can be passed directly to the worker HTTP handler.

## Wiring

Create the authority in the trusted API process using a secret supplied by the deployment environment:

\`\`\`ts
import { WorkerCredentialAuthority } from "./worker-credentials.js";
import { createSorellaWorkerHttpHandler } from "./worker-http-handler.js";

const authority = new WorkerCredentialAuthority(
  process.env.SORELLA_WORKER_SIGNING_SECRET ?? ""
);

const handler = createSorellaWorkerHttpHandler(controlPlane, {
  authenticateWorker: (request) => authority.authenticate(request)
});

// Issue a short-lived credential through a trusted provisioning path.
// Never expose this call through an unauthenticated public route.
const workerToken = authority.issue("worker-01");
\`\`\`

Store the signing secret in a secret manager or protected environment variable. Do not commit it, log bearer tokens, or send the signing secret to worker machines. Workers receive only their short-lived bearer token. For planned rotation, use a new active key ID and retain the old key as a verification-only key during the overlap window:

```ts
const authority = new WorkerCredentialAuthority(newSecret, {
  keyId: "worker-key-2026-02",
  previousKeys: [{ keyId: "worker-key-2026-01", secret: oldSecret }]
});
```

New credentials are signed with the active key. Credentials signed by the previous key remain valid until they expire. After the maximum token lifetime plus clock-skew allowance, remove the old key from `previousKeys`. Key IDs are public identifiers; key material remains secret. Removing a key immediately invalidates every credential signed by it.

## Security boundary

This authority is a small HMAC credential primitive, not a full identity provider. It does not persist per-worker revocation state, support multiple concurrent signing keys, or provide a public token-issuance endpoint. Treat the bearer token as a secret until it expires, use TLS, and issue credentials only through a trusted provisioning process.

## Verification

Tests cover successful identity recovery, bearer-header parsing, expiry, tampering, malformed tokens, weak secrets, and lifetime bounds. Run \`npm run typecheck\` and \`npm test\`.
