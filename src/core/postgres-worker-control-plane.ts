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

  async registerWorker(input: { workerId: string; maxConcurrentJobs: number; labels?: string[] }): Promise<WorkerRecord> {
    if (!input.workerId.trim() || !Number.isSafeInteger(input.maxConcurrentJobs) ||
        input.maxConcurrentJobs < 1 || input.maxConcurrentJobs > 8 ||
        (input.labels ?? []).some((label) => typeof label !== "string" || !label.trim() || label.length > 100)) {
      throw new Error("Worker registration is invalid.");
    }
    return this.store.registerWorker(input);
  }

  setWorkerAvailability(workerId: string, availability: WorkerAvailability): Promise<WorkerRecord> {
    return this.store.setWorkerAvailability(workerId, availability);
  }

  enqueue(payload: BuildJobPayload, idempotencyKey: string): Promise<BuildJobRecord> {
    validatePayload(payload);
    if (!idempotencyKey.trim() || idempotencyKey.length > 200) throw new Error("Idempotency key is invalid.");
    return this.store.enqueue(payload, idempotencyKey, this.maxAttempts);
  }

  claimNext(workerId: string): Promise<WorkerLease | null> {
    return this.store.claimNext(workerId, this.leaseDurationMs, this.heartbeatTimeoutMs);
  }

  async heartbeat(workerId: string, activeJobIds: string[] = [], load?: import("./worker-load-protection.js").WorkerLoadSnapshot): Promise<WorkerRecord> {
    await this.store.heartbeat(workerId, activeJobIds, this.leaseDurationMs, load);
    const worker = (await this.listWorkers()).find((record) => record.workerId === workerId);
    if (!worker) throw new Error("Worker is not registered.");
    return worker;
  }

  complete(workerId: string, jobId: string, leaseToken: string, result: BuildRunnerResult): Promise<BuildJobRecord> {
    validateResult(result);
    return this.store.settle({ workerId, jobId, leaseToken, outcome: { status: "completed", result } });
  }

  fail(workerId: string, jobId: string, leaseToken: string, error: string): Promise<BuildJobRecord> {
    if (typeof error !== "string" || !error.trim()) throw new Error("Failure reason is required.");
    return this.store.settle({ workerId, jobId, leaseToken, outcome: { status: "failed", error: error.slice(0, 2_000) } });
  }

  async expireLeases(): Promise<{ requeued: number; failed: number; offlineWorkers: number }> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const stale = await connection.query<{ worker_id: string }>(
        `UPDATE sorella_workers SET availability = 'offline', offline_reason = 'heartbeat-timeout'
         WHERE availability <> 'offline'
           AND last_heartbeat_at <= clock_timestamp() - ($1::bigint * interval '1 millisecond')
         RETURNING worker_id`, [this.heartbeatTimeoutMs]
      );
      const candidates = await connection.query<{ worker_id: string }>(
        `SELECT DISTINCT worker_id FROM sorella_build_jobs
         WHERE status = 'running' AND lease_expires_at <= clock_timestamp() AND worker_id IS NOT NULL
         ORDER BY worker_id`
      );
      const workerIds = candidates.rows.map((row) => row.worker_id);
      if (workerIds.length) {
        await connection.query(
          "SELECT worker_id FROM sorella_workers WHERE worker_id = ANY($1::text[]) ORDER BY worker_id FOR UPDATE",
          [workerIds]
        );
      }
      const expired = await connection.query<{
        job_id: string; worker_id: string; attempts: number; max_attempts: number;
      }>(
        `SELECT job_id, worker_id, attempts, max_attempts FROM sorella_build_jobs
         WHERE status = 'running' AND lease_expires_at <= clock_timestamp()
           AND worker_id = ANY($1::text[])
         ORDER BY worker_id, job_id FOR UPDATE SKIP LOCKED`, [workerIds]
      );
      let requeued = 0;
      let failed = 0;
      for (const job of expired.rows) {
        const status = Number(job.attempts) < Number(job.max_attempts) ? "queued" : "failed";
        await connection.query(
          `UPDATE sorella_build_jobs SET status = $2, worker_id = NULL, lease_token = NULL,
           lease_expires_at = NULL, error_message = 'Worker lease expired before completion.',
           updated_at = clock_timestamp() WHERE job_id = $1`, [job.job_id, status]
        );
        await connection.query(
          `UPDATE sorella_workers SET active_jobs = GREATEST(0, active_jobs - 1),
             consecutive_failures = consecutive_failures + 1,
             circuit_open_until = CASE WHEN consecutive_failures + 1 >= 3
               THEN clock_timestamp() + interval '30 seconds' ELSE NULL END,
             circuit_probe_active = false WHERE worker_id = $1`,
          [job.worker_id]
        );
        if (status === "queued") requeued++; else failed++;
      }
      await connection.query("COMMIT");
      return { requeued, failed, offlineWorkers: stale.rowCount };
    } catch (error) {
      try { await connection.query("ROLLBACK"); } catch { /* Preserve the original error. */ }
      throw error;
    } finally { connection.release(); }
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
         consecutive_failures, circuit_open_until, circuit_probe_active, offline_reason,
         load_cpu_percent, load_memory_percent,
         extract(epoch from load_reported_at) * 1000 AS load_reported_at_ms,
         extract(epoch from last_heartbeat_at) * 1000 AS last_heartbeat_ms,
         extract(epoch from registered_at) * 1000 AS registered_ms
         FROM sorella_workers ORDER BY worker_id`
      );
      return result.rows.map(mapWorker);
    } finally { connection.release(); }
  }

  async queueStats(): Promise<{
    queued: number; running: number; completed: number; failed: number;
    onlineWorkers: number; drainingWorkers: number; offlineWorkers: number; staleWorkers: number;
    expiredLeases: number; oldestQueuedAt: number | null; oldestQueuedAgeMs: number;
  }> {
    const connection = await this.pool.connect();
    try {
      const jobs = await connection.query<{
        queued: number | string; running: number | string; completed: number | string; failed: number | string;
        expired_leases: number | string; oldest_queued_at: Date | string | null; oldest_queued_age_ms: number | string;
      }>(
        `SELECT
           count(*) FILTER (WHERE status = 'queued')::int AS queued,
           count(*) FILTER (WHERE status = 'running')::int AS running,
           count(*) FILTER (WHERE status = 'completed')::int AS completed,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           count(*) FILTER (WHERE status = 'running' AND lease_expires_at <= clock_timestamp())::int AS expired_leases,
           min(created_at) FILTER (WHERE status = 'queued') AS oldest_queued_at,
           COALESCE(floor(extract(epoch FROM (clock_timestamp() - (min(created_at) FILTER (WHERE status = 'queued')))) * 1000), 0)::bigint AS oldest_queued_age_ms
         FROM sorella_build_jobs`
      );
      const workers = await connection.query<{
        online: number | string; draining: number | string; offline: number | string; stale: number | string;
      }>(
        `SELECT
           count(*) FILTER (WHERE availability = 'online' AND last_heartbeat_at > clock_timestamp() - ($1::bigint * interval '1 millisecond'))::int AS online,
           count(*) FILTER (WHERE availability = 'draining')::int AS draining,
           count(*) FILTER (WHERE availability = 'offline')::int AS offline,
           count(*) FILTER (WHERE availability = 'online' AND last_heartbeat_at <= clock_timestamp() - ($1::bigint * interval '1 millisecond'))::int AS stale
         FROM sorella_workers`,
        [this.heartbeatTimeoutMs]
      );
      const job = jobs.rows[0];
      const worker = workers.rows[0];
      if (!job || !worker) throw new Error("Database did not return queue health metrics.");
      return {
        queued: Number(job.queued), running: Number(job.running),
        completed: Number(job.completed), failed: Number(job.failed),
        onlineWorkers: Number(worker.online), drainingWorkers: Number(worker.draining),
        offlineWorkers: Number(worker.offline), staleWorkers: Number(worker.stale),
        expiredLeases: Number(job.expired_leases),
        oldestQueuedAt: job.oldest_queued_at === null ? null : timestamp(job.oldest_queued_at),
        oldestQueuedAgeMs: Number(job.oldest_queued_age_ms)
      };
    } finally { connection.release(); }
  }
}

interface WorkerRow {
  worker_id: string; max_concurrent_jobs: number; labels: string[] | string;
  availability: WorkerAvailability; active_jobs: number; consecutive_failures?: number;
  circuit_open_until?: Date | string | null; circuit_probe_active?: boolean;
  last_heartbeat_ms: number; registered_ms: number;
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
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    circuitOpenedUntil: row.circuit_open_until ? timestamp(row.circuit_open_until) : null,
    circuitProbeActive: row.circuit_probe_active ?? false,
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

function validatePayload(payload: BuildJobPayload): void {
  if (!payload || typeof payload.projectId !== "string" || !payload.projectId.trim() ||
      !Number.isSafeInteger(payload.revision) || payload.revision < 0 ||
      !Array.isArray(payload.files) || payload.files.length > 2_000) {
    throw new Error("Build job payload is invalid.");
  }
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  let totalBytes = 0;
  for (const file of payload.files) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string" ||
        file.path.startsWith("/") || file.path.includes("\\\\") ||
        file.path.split("/").some((part) => !part || part === "." || part === "..") ||
        /[\\u0000-\\u001f\\u007f]/.test(file.path) || seen.has(file.path)) {
      throw new Error("Build job contains an unsafe or duplicate path.");
    }
    seen.add(file.path);
    const bytes = encoder.encode(file.content).byteLength;
    if (bytes > 2 * 1024 * 1024) throw new Error("Build job contains an oversized file.");
    totalBytes += bytes;
  }
  if (totalBytes > 20 * 1024 * 1024) throw new Error("Build job exceeds the workspace size limit.");
  const limits = payload.limits;
  if (!limits || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1 || limits.timeoutMs > 900_000 ||
      !Number.isSafeInteger(limits.memoryMb) || limits.memoryMb < 1 || limits.memoryMb > 8_192 ||
      !Number.isSafeInteger(limits.cpuCount) || limits.cpuCount < 1 || limits.cpuCount > 8 ||
      !Number.isSafeInteger(limits.maxOutputBytes) || limits.maxOutputBytes < 1 || limits.maxOutputBytes > 1_000_000) {
    throw new Error("Build job resource limits are invalid.");
  }
}
function validateResult(result: BuildRunnerResult): void {
  if (!result || !Number.isSafeInteger(result.exitCode) || result.exitCode < 0 ||
      typeof result.stdout !== "string" || typeof result.stderr !== "string" ||
      !Number.isFinite(result.durationMs) || result.durationMs < 0) {
    throw new Error("Build result is invalid.");
  }
  const outputBytes = new TextEncoder().encode(result.stdout).byteLength + new TextEncoder().encode(result.stderr).byteLength;
  if (outputBytes > 1_000_000) throw new Error("Build result output exceeds the storage limit.");
}
