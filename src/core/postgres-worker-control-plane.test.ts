import { describe, expect, it } from "vitest";
import { PostgresWorkerControlPlane } from "./postgres-worker-control-plane.js";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";

class FakeConnection implements SqlConnection {
  readonly statements: string[] = [];
  released = false;
  constructor(private readonly respond: (sql: string, values: readonly unknown[]) => SqlResult<unknown>) {}
  async query<Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []): Promise<SqlResult<Row>> {
    this.statements.push(sql);
    return this.respond(sql, values) as SqlResult<Row>;
  }
  release(): void { this.released = true; }
}
class FakePool implements SqlPool {
  readonly connections: FakeConnection[] = [];
  constructor(private readonly respond: (sql: string, values: readonly unknown[]) => SqlResult<unknown>) {}
  async connect(): Promise<SqlConnection> {
    const connection = new FakeConnection(this.respond);
    this.connections.push(connection);
    return connection;
  }
}
const empty = (): SqlResult<never> => ({ rows: [], rowCount: 0 });
const worker = {
  worker_id: "worker-1", max_concurrent_jobs: 2, labels: ["linux"], availability: "online",
  active_jobs: 0, last_heartbeat_ms: Date.now(), registered_ms: Date.now(), heartbeat_fresh: true
};
const payload = {
  projectId: "project-1", revision: 4, files: [{ path: "package.json", content: "{\"scripts\":{\"build\":\"tsc\"}}" }],
  limits: { timeoutMs: 60_000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 10_000 }
};
const job = {
  job_id: "job-1", idempotency_key: "request-1", payload, status: "running",
  attempts: 1, max_attempts: 2, created_at: new Date(), updated_at: new Date(),
  worker_id: "worker-1", lease_token: "lease-1", lease_expires_at: new Date(Date.now() + 90_000),
  result: null, error_message: null
};

describe("PostgresWorkerControlPlane", () => {
  it("routes worker registration, claiming, and completion through shared PostgreSQL state", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("INSERT INTO sorella_workers")) return { rows: [worker], rowCount: 1 };
      if (sql.includes("INSERT INTO sorella_build_jobs")) return { rows: [{ ...job, status: "queued", attempts: 0, worker_id: null, lease_token: null, lease_expires_at: null }], rowCount: 1 };
      if (sql.includes("FROM sorella_workers") && sql.includes("FOR UPDATE")) return { rows: [worker], rowCount: 1 };
      if (sql.includes("FROM sorella_build_jobs") && sql.includes("status = 'queued'")) return { rows: [{ ...job, status: "queued" }], rowCount: 1 };
      if (sql.includes("UPDATE sorella_build_jobs") && sql.includes("RETURNING")) {
        return { rows: [sql.includes("SET status = $2") ? { ...job, status: "completed", worker_id: null, lease_token: null, lease_expires_at: null } : job], rowCount: 1 };
      }
      if (sql.includes("WHERE job_id = $1 AND worker_id = $2")) return { rows: [job], rowCount: 1 };
      return empty();
    });
    const firstApi = new PostgresWorkerControlPlane(pool);
    const secondApi = new PostgresWorkerControlPlane(pool);
    await firstApi.registerWorker({ workerId: "worker-1", maxConcurrentJobs: 2, labels: ["linux"] });
    await firstApi.enqueue(payload, "request-1");
    const lease = await secondApi.claimNext("worker-1");
    expect(lease?.jobId).toBe("job-1");
    const completed = await secondApi.complete("worker-1", "job-1", "lease-1", {
      exitCode: 0, stdout: "ok", stderr: "", durationMs: 120
    });
    expect(completed.status).toBe("completed");
    expect(pool.connections.length).toBeGreaterThanOrEqual(4);
    expect(pool.connections.every((connection) => connection.released)).toBe(true);
    expect(pool.connections.some((connection) => connection.statements.includes("BEGIN"))).toBe(true);
  });

  it("recovers only jobs belonging to worker rows locked first", async () => {
    let expiredQuery = "";
    let expiredParameters: readonly unknown[] = [];
    const pool = new FakePool((sql, values) => {
      if (sql.includes("RETURNING worker_id") && sql.includes("availability = 'offline'")) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT DISTINCT worker_id")) return { rows: [{ worker_id: "worker-1" }], rowCount: 1 };
      if (sql.includes("FOR UPDATE SKIP LOCKED")) {
        expiredQuery = sql;
        expiredParameters = values;
        return { rows: [{ job_id: "job-1", worker_id: "worker-1", attempts: 1, max_attempts: 2 }], rowCount: 1 };
      }
      if (sql.includes("ANY($1::text[])")) return { rows: [{ worker_id: "worker-1" }], rowCount: 1 };
      return empty();
    });
    const queue = new PostgresWorkerControlPlane(pool);
    const result = await queue.expireLeases();
    expect(result.requeued).toBe(1);
    const statements = pool.connections[0]?.statements ?? [];
    const workerLock = statements.findIndex((sql) => sql.includes("ANY($1::text[])"));
    const jobLock = statements.findIndex((sql) => sql.includes("FOR UPDATE SKIP LOCKED"));
    expect(workerLock).toBeGreaterThan(-1);
    expect(jobLock).toBeGreaterThan(workerLock);
    expect(expiredQuery).toContain("AND worker_id = ANY($1::text[])");
    expect(expiredParameters[0]).toEqual(["worker-1"]);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("does not recover jobs when the candidate scan found no workers", async () => {
    let expiredParameters: readonly unknown[] = [];
    const pool = new FakePool((sql, values) => {
      if (sql.includes("SELECT DISTINCT worker_id")) return empty();
      if (sql.includes("FOR UPDATE SKIP LOCKED")) {
        expiredParameters = values;
        return empty();
      }
      return empty();
    });
    const queue = new PostgresWorkerControlPlane(pool);
    expect(await queue.expireLeases()).toMatchObject({ requeued: 0, failed: 0 });
    expect(expiredParameters[0]).toEqual([]);
  });

  it("returns queue age, expired lease, and worker lifecycle metrics from PostgreSQL", async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes("FROM sorella_build_jobs")) {
        return { rows: [{
          queued: 2, running: 3, completed: 5, failed: 1, expired_leases: 1,
          oldest_queued_at: new Date(1_000), oldest_queued_age_ms: "2500"
        }], rowCount: 1 };
      }
      if (sql.includes("FROM sorella_workers")) {
        return { rows: [{ online: 4, draining: 1, offline: 2, stale: 1 }], rowCount: 1 };
      }
      return empty();
    });
    const queue = new PostgresWorkerControlPlane(pool);
    const stats = await queue.queueStats();
    expect(stats).toMatchObject({
      queued: 2, running: 3, completed: 5, failed: 1, expiredLeases: 1,
      onlineWorkers: 4, drainingWorkers: 1, offlineWorkers: 2, staleWorkers: 1,
      oldestQueuedAt: 1_000, oldestQueuedAgeMs: 2_500
    });
    expect(pool.connections[0]?.released).toBe(true);
  });

  it("rejects unsafe worker capacity before touching the database", async () => {
    const pool = new FakePool(() => empty());
    const queue = new PostgresWorkerControlPlane(pool);
    await expect(queue.registerWorker({ workerId: "worker-1", maxConcurrentJobs: 100 })).rejects.toThrow();
    expect(pool.connections).toHaveLength(0);
  });

  it("restores a stale offline worker only after validating its active leases", async () => {
    const statements: string[] = [];
    const pool = new FakePool((sql) => {
      statements.push(sql);
      if (sql.includes("SELECT worker_id, availability") && sql.includes("FOR UPDATE")) {
        return { rows: [{ worker_id: "worker-1", availability: "offline", offline_reason: "heartbeat-timeout" }], rowCount: 1 };
      }
      if (sql.includes("SELECT job_id, (lease_expires_at")) {
        return { rows: [{ job_id: "job-1", lease_valid: true }], rowCount: 1 };
      }
      if (sql.includes("UPDATE sorella_workers SET last_heartbeat_at")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE sorella_build_jobs SET lease_expires_at")) return empty();
      if (sql.includes("FROM sorella_workers") && sql.includes("ORDER BY worker_id")) {
        return { rows: [{ ...worker, availability: "online", active_jobs: 1 }], rowCount: 1 };
      }
      return empty();
    });
    const controlPlane = new PostgresWorkerControlPlane(pool, { heartbeatTimeoutMs: 100 });
    const recovered = await controlPlane.heartbeat("worker-1", ["job-1"]);
    expect(recovered.availability).toBe("online");
    expect(statements.some((sql) => sql.includes("availability = CASE WHEN availability = 'offline' THEN 'online'"))).toBe(true);
    expect(statements).toContain("COMMIT");
  });

  it("blocks claims while a persistent worker circuit is cooling down", async () => {
    const openWorker = {
      ...worker, consecutive_failures: 3, circuit_open_until: new Date(Date.now() + 60_000),
      circuit_probe_active: false, heartbeat_fresh: true
    };
    const pool = new FakePool((sql) => {
      if (sql.includes("FROM sorella_workers") && sql.includes("FOR UPDATE")) {
        return { rows: [openWorker], rowCount: 1 };
      }
      return empty();
    });
    const controlPlane = new PostgresWorkerControlPlane(pool);
    expect(await controlPlane.claimNext("worker-1")).toBeNull();
    const statements = pool.connections[0]?.statements ?? [];
    expect(statements.some((sql) => sql.includes("status = 'queued'"))).toBe(false);
    expect(statements.at(-1)).toBe("COMMIT");
  });
});
