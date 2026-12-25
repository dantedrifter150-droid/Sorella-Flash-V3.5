import { describe, expect, it } from "vitest";
import { PostgresWorkerQueueStore, type SqlConnection, type SqlPool, type SqlResult } from "./postgres-worker-queue-store.js";

class FakeConnection implements SqlConnection {
  readonly statements: Array<{ sql: string; values: readonly unknown[] }> = [];
  released = false;
  constructor(private readonly respond: (sql: string, values: readonly unknown[]) => SqlResult<unknown>) {}
  async query<Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []): Promise<SqlResult<Row>> {
    this.statements.push({ sql, values });
    return this.respond(sql, values) as SqlResult<Row>;
  }
  release(): void { this.released = true; }
}
class FakePool implements SqlPool {
  last!: FakeConnection;
  constructor(private readonly respond: (sql: string, values: readonly unknown[]) => SqlResult<unknown>) {}
  async connect(): Promise<SqlConnection> { this.last = new FakeConnection(this.respond); return this.last; }
}
const empty = (): SqlResult<never> => ({ rows: [], rowCount: 0 });
const workerRow = {
  worker_id: "worker-1", max_concurrent_jobs: 2, labels: [], availability: "online",
  active_jobs: 0, last_heartbeat_ms: Date.now(), registered_ms: Date.now(), heartbeat_fresh: true
};
const jobRow = {
  job_id: "job-1", idempotency_key: "request-1",
  payload: { projectId: "project-1", revision: 3, files: [], limits: { timeoutMs: 60_000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 10_000 } },
  status: "running", attempts: 1, max_attempts: 2, created_at: new Date(), updated_at: new Date(),
  worker_id: "worker-1", lease_token: "lease-1", lease_expires_at: new Date(Date.now() + 90_000),
  result: null, error_message: null
};

describe("PostgresWorkerQueueStore", () => {
  it("claims a job inside a transaction using database row locks and a lease", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("FROM sorella_workers WHERE worker_id")) return { rows: [workerRow], rowCount: 1 };
      if (sql.includes("FROM sorella_build_jobs") && sql.includes("status = 'queued'")) return { rows: [{ ...jobRow, status: "queued" }], rowCount: 1 };
      if (sql.includes("UPDATE sorella_build_jobs") && sql.includes("RETURNING")) return { rows: [jobRow], rowCount: 1 };
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    const lease = await store.claimNext("worker-1", 90_000);
    expect(lease?.jobId).toBe("job-1");
    expect(lease?.leaseToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(pool.last.statements[0]?.sql).toBe("BEGIN");
    expect(pool.last.statements.some((q) => q.sql.includes("LIMIT 1 FOR UPDATE SKIP LOCKED"))).toBe(true);
    expect(pool.last.statements.at(-1)?.sql).toBe("COMMIT");
    expect(pool.last.released).toBe(true);
  });

  it("rolls back a heartbeat that reports a different active lease set", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("FROM sorella_workers")) return { rows: [{ worker_id: "worker-1", availability: "online", stale: false }], rowCount: 1 };
      if (sql.includes("SELECT job_id, (lease_expires_at")) return { rows: [{ job_id: "job-1", lease_valid: true }], rowCount: 1 };
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    await expect(store.heartbeat("worker-1", [], 90_000)).rejects.toThrow("does not match active leases");
    expect(pool.last.statements.at(-1)?.sql).toBe("ROLLBACK");
    expect(pool.last.released).toBe(true);
  });

  it("blocks claims while reported CPU or memory is at the protection threshold", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("FROM sorella_workers WHERE worker_id")) {
        return { rows: [{ ...workerRow, load_cpu_percent: 96, load_memory_percent: 35 }], rowCount: 1 };
      }
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    expect(await store.claimNext("worker-1", 90_000)).toBeNull();
    expect(pool.last.statements.some((statement) => statement.sql.includes("status = 'queued'"))).toBe(false);
    expect(pool.last.statements.at(-1)?.sql).toBe("COMMIT");
  });

  it("uses bound parameters for idempotent enqueue instead of interpolating payload data", async () => {
    const pool = new FakePool((_sql) => ({ rows: [jobRow], rowCount: 1 }));
    const store = new PostgresWorkerQueueStore(pool);
    await store.enqueue(jobRow.payload, "request-1");
    const insert = pool.last.statements.find((q) => q.sql.includes("INSERT INTO sorella_build_jobs"));
    expect(insert?.sql).toContain("ON CONFLICT (idempotency_key)");
    expect(insert?.values[1]).toBe("request-1");
    expect(insert?.sql).not.toContain("request-1");
  });

  it("accepts an exact idempotent retry and returns the existing job", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("INSERT INTO sorella_build_jobs")) return { rows: [jobRow], rowCount: 1 };
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    const first = await store.enqueue(jobRow.payload, "request-1", 2);
    expect(first.id).toBe("job-1");
    const insert = pool.last.statements.find((statement) => statement.sql.includes("INSERT INTO sorella_build_jobs"));
    expect(insert?.sql).toContain("WHERE sorella_build_jobs.payload = EXCLUDED.payload");
    expect(insert?.sql).toContain("sorella_build_jobs.max_attempts = EXCLUDED.max_attempts");
  });

  it("rejects reuse of an idempotency key for a different payload", async () => {
    const pool = new FakePool(() => empty());
    const store = new PostgresWorkerQueueStore(pool);
    await expect(store.enqueue({ ...jobRow.payload, revision: 99 }, "request-1", 2))
      .rejects.toThrow("Idempotency key was already used for a different payload or retry policy");
    expect(pool.last.released).toBe(true);
  });

  it("rejects reuse of an idempotency key with a different retry policy", async () => {
    const pool = new FakePool(() => empty());
    const store = new PostgresWorkerQueueStore(pool);
    await expect(store.enqueue(jobRow.payload, "request-1", 5))
      .rejects.toThrow("Idempotency key was already used for a different payload or retry policy");
    expect(pool.last.released).toBe(true);
  });

  it("requires zero active jobs before marking a PostgreSQL worker offline", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("UPDATE sorella_workers SET availability")) return empty();
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    await expect(store.setWorkerAvailability("worker-1", "offline"))
      .rejects.toThrow("cannot go offline while active jobs remain");
    const update = pool.last.statements.find((statement) => statement.sql.includes("UPDATE sorella_workers SET availability"));
    expect(update?.sql).toContain("active_jobs = 0");
    expect(pool.last.released).toBe(true);
  });

  it("locks worker rows before expired job rows during lease recovery", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("SELECT DISTINCT worker_id")) return { rows: [{ worker_id: "worker-1" }], rowCount: 1 };
      if (sql.includes("FOR UPDATE SKIP LOCKED")) {
        return { rows: [{ job_id: "job-1", worker_id: "worker-1", attempts: 1, max_attempts: 2 }], rowCount: 1 };
      }
      if (sql.includes("SELECT worker_id FROM sorella_workers")) return { rows: [{ worker_id: "worker-1" }], rowCount: 1 };
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    const result = await store.recoverExpiredLeases();
    expect(result).toEqual({ requeued: 1, failed: 0 });
    const statements = pool.last.statements.map((statement) => statement.sql);
    const workerLock = statements.findIndex((sql) => sql.includes("ANY($1::text[])"));
    const jobLock = statements.findIndex((sql) => sql.includes("FOR UPDATE SKIP LOCKED"));
    expect(workerLock).toBeGreaterThan(-1);
    expect(jobLock).toBeGreaterThan(workerLock);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(pool.last.released).toBe(true);
  });

  it("fails permanent build errors immediately in the distributed queue", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("SELECT worker_id FROM sorella_workers")) return { rows: [{ worker_id: "worker-1" }], rowCount: 1 };
      if (sql.includes("SELECT * FROM sorella_build_jobs")) return { rows: [jobRow], rowCount: 1 };
      if (sql.includes("UPDATE sorella_build_jobs SET status")) {
        return { rows: [{ ...jobRow, status: "failed", worker_id: null, lease_token: null, lease_expires_at: null,
          error_message: "Invalid input: malformed project manifest" }], rowCount: 1 };
      }
      return empty();
    });
    const store = new PostgresWorkerQueueStore(pool);
    const settled = await store.settle({
      workerId: "worker-1", jobId: "job-1", leaseToken: "lease-1",
      outcome: { status: "failed", error: "Invalid input: malformed project manifest" }
    });
    expect(settled.status).toBe("failed");
    expect(pool.last.statements.at(-1)?.sql).toBe("COMMIT");
    expect(pool.last.released).toBe(true);
  });
});
