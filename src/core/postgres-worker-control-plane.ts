import type { BuildRunnerResult } from "./build-verification.js";
import type {
  BuildJobPayload, BuildJobRecord, WorkerAvailability, WorkerLease, WorkerRecord
} from "./worker-control-plane.js";
import { PostgresWorkerQueueStore, type SqlPool } from "./postgres-worker-queue-store.js";

/**
 * Persistent replacement for the in-memory WorkerControlPlane.
 * Construct one per API process, sharing the same PostgreSQL database across replicas.
 */
export class PostgresWorkerControlPlane {
  private readonly store: PostgresWorkerQueueStore;
  private readonly leaseDurationMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly pool: SqlPool, options: {
    leaseDurationMs?: number;
    heartbeatTimeoutMs?: number;
    maxAttempts?: number;
  } = {}) {
    this.leaseDurationMs = options.leaseDurationMs ?? 90_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 2;
    for (const value of [this.leaseDurationMs, this.heartbeatTimeoutMs, this.maxAttempts]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error("Persistent control-plane limits must be positive integers.");
    }
    if (this.leaseDurationMs > 900_000 || this.heartbeatTimeoutMs > 900_000 || this.maxAttempts > 10) {
      throw new Error("Persistent control-plane limits exceed the supported maximum.");
    }
    this.store = new PostgresWorkerQueueStore(pool);
  }

  registerWorker(input: { workerId: string; maxConcurrentJobs: number; labels?: string[] }): Promise<WorkerRecord> {
    return this.store.registerWorker(input);
  }

  setWorkerAvailability(workerId: string, availability: WorkerAvailability): Promise<WorkerRecord> {
    return this.store.setWorkerAvailability(workerId, availability);
  }

  enqueue(payload: BuildJobPayload, idempotencyKey: string): Promise<BuildJobRecord> {
    return this.store.enqueue(payload, idempotencyKey, this.maxAttempts);
  }

  claimNext(workerId: string): Promise<WorkerLease | null> {
    return this.store.claimNext(workerId, this.leaseDurationMs, this.heartbeatTimeoutMs);
  }

  async heartbeat(workerId: string, activeJobIds: string[] = []): Promise<void> {
    await this.store.heartbeat(workerId, activeJobIds, this.leaseDurationMs);
  }

  complete(workerId: string, jobId: string, leaseToken: string, result: BuildRunnerResult): Promise<BuildJobRecord> {
    return this.store.settle({ workerId, jobId, leaseToken, outcome: { status: "completed", result } });
  }

  fail(workerId: string, jobId: string, leaseToken: string, error: string): Promise<BuildJobRecord> {
    return this.store.settle({ workerId, jobId, leaseToken, outcome: { status: "failed", error } });
  }

  async expireLeases(): Promise<{ requeued: number; failed: number; offlineWorkers: number }> {
    const connection = await this.pool.connect();
    try {
      const stale = await connection.query<{ worker_id: string }>(
        `UPDATE sorella_workers SET availability = 'offline'
         WHERE availability <> 'offline'
           AND last_heartbeat_at <= clock_timestamp() - ($1::bigint * interval '1 millisecond')
         RETURNING worker_id`, [this.heartbeatTimeoutMs]
      );
      const recovered = await this.store.recoverExpiredLeases();
      return { ...recovered, offlineWorkers: stale.rowCount };
    } finally {
      connection.release();
    }
  }

  async getJob(jobId: string): Promise<BuildJobRecord | null> {
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<JobRow>("SELECT * FROM sorella_build_jobs WHERE job_id = $1", [jobId]);
      return result.rows[0] ? mapJob(result.rows[0]) : null;
    } finally { connection.release(); }
  }

  async listWorkers(): Promise<WorkerRecord[]> {
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<WorkerRow>(
        `SELECT worker_id, max_concurrent_jobs, labels, availability, active_jobs,
         extract(epoch from last_heartbeat_at) * 1000 AS last_heartbeat_ms,
         extract(epoch from registered_at) * 1000 AS registered_ms
         FROM sorella_workers ORDER BY worker_id`
      );
      return result.rows.map(mapWorker);
    } finally { connection.release(); }
  }

  async queueStats(): Promise<{ queued: number; running: number; completed: number; failed: number; onlineWorkers: number }> {
    const connection = await this.pool.connect();
    try {
      const jobs = await connection.query<{ status: string; count: number }>(
        "SELECT status, count(*)::int AS count FROM sorella_build_jobs GROUP BY status"
      );
      const workers = await connection.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM sorella_workers
         WHERE availability = 'online'
           AND last_heartbeat_at > clock_timestamp() - ($1::bigint * interval '1 millisecond')`,
        [this.heartbeatTimeoutMs]
      );
      const counts = new Map(jobs.rows.map((row) => [row.status, Number(row.count)]));
      return {
        queued: counts.get("queued") ?? 0,
        running: counts.get("running") ?? 0,
        completed: counts.get("completed") ?? 0,
        failed: counts.get("failed") ?? 0,
        onlineWorkers: Number(workers.rows[0]?.count ?? 0)
      };
    } finally { connection.release(); }
  }
}

interface WorkerRow {
  worker_id: string; max_concurrent_jobs: number; labels: string[] | string;
  availability: WorkerAvailability; active_jobs: number; last_heartbeat_ms: number; registered_ms: number;
}
interface JobRow {
  job_id: string; idempotency_key: string; payload: BuildJobPayload | string;
  status: BuildJobRecord["status"]; attempts: number; max_attempts: number;
  created_at: Date | string; updated_at: Date | string;
  worker_id: string | null; lease_token: string | null; lease_expires_at: Date | string | null;
  result: BuildRunnerResult | string | null; error_message: string | null;
}
function parseJson<T>(value: T | string): T {
  return typeof value === "string" ? JSON.parse(value) as T : value;
}
function timestamp(value: Date | string): number {
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(parsed)) throw new Error("Database returned an invalid timestamp.");
  return parsed;
}
function mapWorker(row: WorkerRow): WorkerRecord {
  return {
    workerId: row.worker_id, maxConcurrentJobs: Number(row.max_concurrent_jobs),
    labels: parseJson(row.labels), availability: row.availability, activeJobs: Number(row.active_jobs),
    lastHeartbeatAt: Number(row.last_heartbeat_ms), registeredAt: Number(row.registered_ms)
  };
}
function mapJob(row: JobRow): BuildJobRecord {
  return {
    id: row.job_id, idempotencyKey: row.idempotency_key, payload: parseJson(row.payload),
    status: row.status, attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
    createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
    ...(row.worker_id ? { workerId: row.worker_id } : {}),
    ...(row.lease_token ? { leaseToken: row.lease_token } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: timestamp(row.lease_expires_at) } : {}),
    ...(row.result ? { result: parseJson(row.result) } : {}),
    ...(row.error_message ? { error: row.error_message } : {})
  };
}
