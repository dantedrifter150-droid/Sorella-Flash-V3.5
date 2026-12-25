import { describe, expect, it, vi } from "vitest";
import { createPostgresWorkerAuthentication } from "./postgres-worker-authentication.js";
import type { SqlConnection, SqlPool } from "./postgres-worker-queue-store.js";

function makeConnection() {
  const query = vi.fn(async <Row = Record<string, unknown>>(
    _sql: string,
    _values?: readonly unknown[]
  ) => ({ rows: [{ revoked: false } as Row], rowCount: 0 }));
  const release = vi.fn();
  const connection: SqlConnection = { query, release };
  return { connection, query, release };
}

describe("PostgreSQL worker authentication composition", () => {
  it("wires every authentication revocation check through the shared PostgreSQL store", async () => {
    const { connection, query, release } = makeConnection();
    const pool: SqlPool = { connect: vi.fn(async () => connection) };
    const { authority, revocations } = createPostgresWorkerAuthentication(
      pool,
      "integration-test-secret-material-at-least-32-bytes"
    );
    const token = authority.issue("worker-postgres");
    const request = { headers: { authorization: `Bearer ${token}` } } as never;

    await expect(authority.authenticate(request)).resolves.toEqual({ workerId: "worker-postgres" });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toContain("sorella_revoked_worker_credentials");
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
