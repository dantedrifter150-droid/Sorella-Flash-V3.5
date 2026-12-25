import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";
import { PostgresWorkerCredentialRevocationStore } from "./postgres-worker-credential-revocation-store.js";

class RevocationPool implements SqlPool {
  statements: Array<{ sql: string; values: readonly unknown[] }> = [];
  revoked = new Set<string>();
  released = 0;

  async connect(): Promise<SqlConnection> {
    return {
      query: async <Row>(sql: string, values: readonly unknown[] = []): Promise<SqlResult<Row>> => {
        this.statements.push({ sql, values });
        if (sql.includes("INSERT INTO sorella_revoked_worker_credentials")) {
          this.revoked.add(String(values[0]));
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("SELECT EXISTS")) {
          return { rows: [{ revoked: this.revoked.has(String(values[0])) } as Row], rowCount: 1 };
        }
        if (sql.includes("DELETE FROM sorella_revoked_worker_credentials")) {
          return { rows: [], rowCount: 3 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => { this.released += 1; }
    };
  }
}

describe("PostgresWorkerCredentialRevocationStore", () => {
  it("persists and checks a revoked credential using database expiry", async () => {
    const pool = new RevocationPool();
    const store = new PostgresWorkerCredentialRevocationStore(pool);
    const credentialId = randomUUID();
    await store.revoke(credentialId, Date.now() + 60_000);
    await expect(store.isRevoked(credentialId)).resolves.toBe(true);
    expect(pool.statements[0]?.sql).toContain("ON CONFLICT (credential_id) DO UPDATE");
    expect(pool.statements[1]?.sql).toContain("expires_at > clock_timestamp()");
    expect(pool.released).toBe(2);
  });

  it("rejects invalid credential IDs and non-future expiry", async () => {
    const pool = new RevocationPool();
    const store = new PostgresWorkerCredentialRevocationStore(pool);
    await expect(store.revoke("not-a-uuid", Date.now() + 60_000)).rejects.toThrow(/input is invalid/);
    await expect(store.revoke(randomUUID(), Date.now())).rejects.toThrow(/input is invalid/);
    await expect(store.isRevoked("not-a-uuid")).resolves.toBe(false);
    expect(pool.statements).toHaveLength(0);
  });

  it("cleans up expired revocation records", async () => {
    const pool = new RevocationPool();
    const store = new PostgresWorkerCredentialRevocationStore(pool);
    await expect(store.deleteExpired()).resolves.toBe(3);
    expect(pool.statements[0]?.sql).toContain("expires_at <= clock_timestamp()");
    expect(pool.released).toBe(1);
  });
});
