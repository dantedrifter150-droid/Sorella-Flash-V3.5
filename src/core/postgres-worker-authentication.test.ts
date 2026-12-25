import { describe, expect, it, vi } from "vitest";
import { createPostgresWorkerAuthentication } from "./postgres-worker-authentication.js";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";

function makeConnection() {
  const queryCalls: Array<{ sql: string; values?: readonly unknown[] }> = [];
  const query: SqlConnection["query"] = async <Row = Record<string, unknown>>(
    sql: string,
    values?: readonly unknown[]
  ): Promise<SqlResult<Row>> => {
    queryCalls.push({ sql, ...(values ? { values } : {}) });
    return { rows: [{ revoked: false } as Row], rowCount: 0 };
  };
  const release = vi.fn();
  const connection: SqlConnection = { query, release };
  return { connection, queryCalls, release };
}

describe("PostgreSQL worker authentication composition", () => {
  it("wires every authentication revocation check through the shared PostgreSQL store", async () => {
    const { connection, queryCalls, release } = makeConnection();
    const pool: SqlPool = { connect: vi.fn(async () => connection) };
    const { authority, revocations } = createPostgresWorkerAuthentication(
      pool,
      "integration-test-secret-material-at-least-32-bytes"
    );
    const token = authority.issue("worker-postgres");
    const request = { headers: { authorization: `Bearer ${token}` } } as never;

    await expect(authority.authenticate(request)).resolves.toEqual({ workerId: "worker-postgres" });
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]?.sql).toContain("sorella_revoked_worker_credentials");
    expect(release).toHaveBeenCalledOnce();
    expect(revocations).toBeDefined();
  });

  it("fails closed when the shared PostgreSQL pool cannot provide a connection", async () => {
    const pool: SqlPool = { connect: vi.fn(async () => { throw new Error("database unavailable"); }) };
    const { authority } = createPostgresWorkerAuthentication(
      pool,
      "integration-test-secret-material-at-least-32-bytes"
    );
    const token = authority.issue("worker-postgres");
    const request = { headers: { authorization: `Bearer ${token}` } } as never;

    await expect(authority.authenticate(request)).resolves.toBeNull();
  });

  it("does not permit callers to replace the fail-closed revocation lookup", async () => {
    const { connection } = makeConnection();
    const pool: SqlPool = { connect: vi.fn(async () => connection) };
    const override = vi.fn(async () => false);
    const { authority } = createPostgresWorkerAuthentication(
      pool,
      "integration-test-secret-material-at-least-32-bytes",
      { isCredentialRevoked: override } as never
    );
    const token = authority.issue("worker-postgres");
    const request = { headers: { authorization: `Bearer ${token}` } } as never;

    await authority.authenticate(request);
    expect(override).not.toHaveBeenCalled();
  });
});
