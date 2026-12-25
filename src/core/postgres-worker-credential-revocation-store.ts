import type { SqlPool } from "./postgres-worker-queue-store.js";

/** Durable, shared PostgreSQL storage for revoked worker credential IDs. */
export class PostgresWorkerCredentialRevocationStore {
  constructor(private readonly pool: SqlPool) {}

  async revoke(credentialId: string, expiresAtMs: number): Promise<void> {
    if (!isCredentialId(credentialId) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new Error("Credential revocation input is invalid.");
    }
    const connection = await this.pool.connect();
    try {
      await connection.query(
        \`INSERT INTO sorella_revoked_worker_credentials (credential_id, expires_at)
         VALUES ($1, to_timestamp($2::double precision / 1000))
         ON CONFLICT (credential_id) DO UPDATE
           SET expires_at = GREATEST(sorella_revoked_worker_credentials.expires_at, EXCLUDED.expires_at)\`,
        [credentialId, expiresAtMs]
      );
    } finally {
      connection.release();
    }
  }

  async isRevoked(credentialId: string): Promise<boolean> {
    if (!isCredentialId(credentialId)) return false;
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<{ revoked: boolean }>(
        \`SELECT EXISTS (
           SELECT 1 FROM sorella_revoked_worker_credentials
           WHERE credential_id = $1 AND expires_at > clock_timestamp()
         ) AS revoked\`,
        [credentialId]
      );
      return result.rows[0]?.revoked === true;
    } finally {
      connection.release();
    }
  }

  async deleteExpired(): Promise<number> {
    const connection = await this.pool.connect();
    try {
      const result = await connection.query(
        \`DELETE FROM sorella_revoked_worker_credentials WHERE expires_at <= clock_timestamp()\`
      );
      return result.rowCount;
    } finally {
      connection.release();
    }
  }
}

function isCredentialId(value: string): boolean {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
