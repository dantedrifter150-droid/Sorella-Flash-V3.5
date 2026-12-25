import { PostgresWorkerCredentialRevocationStore } from "./postgres-worker-credential-revocation-store.js";
import type { SqlPool } from "./postgres-worker-queue-store.js";
import { WorkerCredentialAuthority, type WorkerCredentialOptions } from "./worker-credentials.js";

export type PostgresWorkerCredentialOptions = Omit<WorkerCredentialOptions, "isCredentialRevoked">;

/**
 * Creates the worker credential authority with shared PostgreSQL revocation checks.
 * Every API replica must use the same database so revocations take effect consistently.
 */
export function createPostgresWorkerAuthentication(
  pool: SqlPool,
  secret: string | Uint8Array,
  options: PostgresWorkerCredentialOptions = {}
): {
  authority: WorkerCredentialAuthority;
  revocations: PostgresWorkerCredentialRevocationStore;
} {
  const revocations = new PostgresWorkerCredentialRevocationStore(pool);
  const authority = new WorkerCredentialAuthority(secret, {
    ...options,
    isCredentialRevoked: (credentialId) => revocations.isRevoked(credentialId)
  });
  return { authority, revocations };
}
