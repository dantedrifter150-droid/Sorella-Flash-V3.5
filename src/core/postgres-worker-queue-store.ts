import { randomUUID } from "node:crypto";
import { classifyBuildFailure } from "./failure-recovery-policy.js";
import { evaluateWorkerCircuit } from "./worker-circuit-breaker.js";
import { evaluateWorkerLoad, type WorkerLoadSnapshot } from "./worker-load-protection.js";
import type { BuildRunnerResult } from "./build-verification.js";
import type { BuildJobPayload, BuildJobRecord, WorkerAvailability, WorkerLease, WorkerRecord } from "./worker-control-plane.js";

export interface SqlResult<Row> { rows: Row[]; rowCount: number; }
export interface SqlConnection {
  query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<SqlResult<Row>>;
  release(): void;
}
export interface SqlPool {
  connect(): Promise<SqlConnection>;
}

/** PostgreSQL-backed shared persistence. All state transitions use database transactions. */
export class PostgresWorkerQueueStore {
  constructor(readonly pool: SqlPool) {}

  async registerWorker(input: { workerId: string; maxConcurrentJobs: number; labels?: string[] }): Promise<WorkerRecord> {
    const result = await this.pool.connect();
    try {
      const saved = await result.query<WorkerRow>(
        `INSERT INTO sorella_workers (worker_id, max_concurrent_jobs, labels, availability, active_jobs, last_heartbeat_at)
         VALUES ($1, $2, $3::jsonb, 'online', 0, clock_timestamp())
         ON CONFLICT (worker_id) DO UPDATE SET
           max_concurrent_jobs = EXCLUDED.max_concurrent_jobs,
           labels = EXCLUDED.labels,
           availability = CASE WHEN sorella_workers.availability = 'draining' THEN 'draining'
             WHEN sorella_workers.offline_reason = 'operator' THEN 'offline' ELSE 'online' END,
           offline_reason = CASE WHEN sorella_workers.availability = 'draining' THEN sorella_workers.offline_reason
             WHEN sorella_workers.offline_reason = 'operator' THEN 'operator' ELSE NULL END,
           last_heartbeat_at = clock_timestamp()
         RETURNING worker_id, max_concurrent_jobs, labels, availability, active_jobs,
                   consecutive_failures, circuit_open_until, circuit_probe_active, offline_reason,
                   extract(epoch from last_heartbeat_at) * 1000 AS last_heartbeat_ms,
                   extract(epoch from registered_at) * 1000 AS registered_ms`,
        [input.workerId, input.maxConcurrentJobs, JSON.stringify(input.labels ?? [])]
      );
      return mapWorker(saved.rows[0]);
    } finally { result.release(); }
  }

  async setWorkerAvailability(workerId: string, availability: WorkerAvailability): Promise<WorkerRecord> {
    const connection = await this.pool.connect();
    try {
      const saved = await connection.query<WorkerRow>(
        `UPDATE sorella_workers SET availability = $2,
           offline_reason = CASE WHEN $2 = 'offline' THEN 'operator' ELSE NULL END,
           last_heartbeat_at = clock_timestamp()
         WHERE worker_id = $1 AND ($2 <> 'offline' OR active_jobs = 0)
         RETURNING worker_id, max_concurrent_jobs, labels, availability, active_jobs, offline_reason,
                   extract(epoch from last_heartbeat_at) * 1000 AS last_heartbeat_ms,
                   extract(epoch from registered_at) * 1000 AS registered_ms`,
        [workerId, availability]
      );
      if (!saved.rows[0]) throw new Error("Worker not found or cannot go offline while active jobs remain.");
      return mapWorker(saved.rows[0]);
    } finally { connection.release(); }
  }

  async enqueue(payload: BuildJobPayload, idempotencyKey: string, maxAttempts = 2): Promise<BuildJobRecord> {
    const connection = await this.pool.connect();
    try {
      const saved = await connection.query<JobRow>(
        `INSERT INTO sorella_build_jobs (job_id, idempotency_key, payload, status, attempts, max_attempts)
         VALUES ($1, $2, $3::jsonb, 'queued', 0, $4)
         ON CONFLICT (idempotency_key) DO UPDATE
         SET idempotency_key = sorella_build_jobs.idempotency_key
         WHERE sorella_build_jobs.payload = EXCLUDED.payload
           AND sorella_build_jobs.max_attempts = EXCLUDED.max_attempts
         RETURNING *`,
        [randomUUID(), idempotencyKey, JSON.stringify(payload), maxAttempts]
      );
      const existingOrCreated = saved.rows[0];
      if (!existingOrCreated) {
        throw new Error("Idempotency key was already used for a different payload or retry policy.");
      }
      return mapJob(existingOrCreated);
    } finally { connection.release(); }
  }

  /** Atomically reserves one FIFO job. SKIP LOCKED lets independent API replicas claim concurrently. */
  async claimNext(workerId: string, leaseDurationMs: number, heartbeatTimeoutMs = 30_000): Promise<WorkerLease | null> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const workerResult = await connection.query<WorkerRow>(
        `SELECT worker_id, max_concurrent_jobs, labels, availability, active_jobs,
                consecutive_failures, circuit_open_until, circuit_probe_active, offline_reason,
                load_cpu_percent, load_memory_percent,
                extract(epoch from load_reported_at) * 1000 AS load_reported_at_ms,
                extract(epoch from last_heartbeat_at) * 1000 AS last_heartbeat_ms,
                extract(epoch from registered_at) * 1000 AS registered_ms,
                 (last_heartbeat_at > clock_timestamp() - ($2::bigint * interval '1 millisecond')) AS heartbeat_fresh
         FROM sorella_workers WHERE worker_id = $1 FOR UPDATE`, [workerId, heartbeatTimeoutMs]
      );
      const worker = workerResult.rows[0];
      const loadDecision = worker ? evaluateWorkerLoad(worker.load_cpu_percent == null || worker.load_memory_percent == null
        ? null : { cpuPercent: Number(worker.load_cpu_percent), memoryPercent: Number(worker.load_memory_percent) }) : null;
      if (!worker || worker.availability !== "online" || worker.heartbeat_fresh !== true ||
          Number(worker.active_jobs) >= Number(worker.max_concurrent_jobs) || loadDecision?.overloaded) {
        await connection.query("COMMIT");
        return null;
      }
      const circuit = evaluateWorkerCircuit({
        consecutiveFailures: Number(worker.consecutive_failures ?? 0),
        openedUntil: worker.circuit_open_until ? epoch(worker.circuit_open_until) ?? null : null,
        probeActive: worker.circuit_probe_active ?? false
      }, Date.now());
      if (!circuit.allowWork || (circuit.state === "half-open" && Number(worker.active_jobs) > 0)) {
        await connection.query("COMMIT");
        return null;
      }
      const claimed = await connection.query<JobRow>(
        `SELECT * FROM sorella_build_jobs
         WHERE status = 'queued' AND attempts < max_attempts
         ORDER BY created_at, job_id
         LIMIT 1 FOR UPDATE SKIP LOCKED`
      );
      const job = claimed.rows[0];
      if (!job) { await connection.query("COMMIT"); return null; }
      if (circuit.state === "half-open") {
        await connection.query("UPDATE sorella_workers SET circuit_probe_active = true WHERE worker_id = $1", [workerId]);
      }
      const token = randomUUID();
      const updated = await connection.query<JobRow>(
        `UPDATE sorella_build_jobs
         SET status = 'running', attempts = attempts + 1, worker_id = $2,
             lease_token = $3, lease_expires_at = clock_timestamp() + ($4::bigint * interval '1 millisecond'),
             updated_at = clock_timestamp()
         WHERE job_id = $1 RETURNING *`,
        [job.job_id, workerId, token, leaseDurationMs]
      );
      await connection.query(
        "UPDATE sorella_workers SET active_jobs = active_jobs + 1 WHERE worker_id = $1", [workerId]
      );
      await connection.query("COMMIT");
      const record = mapJob(updated.rows[0]);
      return {
        jobId: record.id, leaseToken: token,
        expiresAt: record.leaseExpiresAt!, attempt: record.attempts, payload: record.payload
      };
    } catch (error) {
      await safeRollback(connection);
      throw error;
    } finally { connection.release(); }
  }

  async heartbeat(workerId: string, activeJobIds: string[], leaseDurationMs: number, load?: WorkerLoadSnapshot): Promise<void> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const workerLock = await connection.query<{ worker_id: string; availability: string; offline_reason: string | null }>(
        `SELECT worker_id, availability, offline_reason
         FROM sorella_workers WHERE worker_id = $1 FOR UPDATE`, [workerId]
      );
      const workerRecord = workerLock.rows[0];
      if (!workerRecord) throw new Error("Worker is not registered.");
      const recovering = workerRecord.availability === "offline";
      if (recovering && workerRecord.offline_reason !== "heartbeat-timeout") {
        throw new Error("A manually offline worker must be explicitly re-enabled.");
      }
      const owned = await connection.query<{ job_id: string; lease_valid: boolean }>(
        `SELECT job_id, (lease_expires_at > clock_timestamp()) AS lease_valid
         FROM sorella_build_jobs WHERE worker_id = $1 AND status = 'running' FOR UPDATE`, [workerId]
      );
      if (owned.rows.some((row) => row.lease_valid !== true)) {
        throw new Error("Worker recovery is blocked by an expired lease; run lease recovery first.");
      }
      const expected = owned.rows.map((row) => row.job_id).sort();
      const reported = [...activeJobIds].sort();
      if (expected.length !== reported.length || expected.some((id, index) => id !== reported[index])) {
        throw new Error("Worker heartbeat does not match active leases.");
      }
      if (load !== undefined) evaluateWorkerLoad(load);
      const worker = await connection.query(
        `UPDATE sorella_workers SET last_heartbeat_at = clock_timestamp(),
           availability = CASE WHEN availability = 'offline' THEN 'online' ELSE availability END,
           offline_reason = CASE WHEN availability = 'offline' THEN NULL ELSE offline_reason END,
           load_cpu_percent = COALESCE($2, load_cpu_percent),
           load_memory_percent = COALESCE($3, load_memory_percent),
           load_reported_at = CASE WHEN $2::double precision IS NULL THEN load_reported_at ELSE clock_timestamp() END
         WHERE worker_id = $1`, [workerId, load?.cpuPercent ?? null, load?.memoryPercent ?? null]
      );
      if (worker.rowCount !== 1) throw new Error("Worker is not registered.");
      await connection.query(
        `UPDATE sorella_build_jobs SET lease_expires_at = clock_timestamp() + ($2::bigint * interval '1 millisecond')
         WHERE worker_id = $1 AND status = 'running'`, [workerId, leaseDurationMs]
      );
      await connection.query("COMMIT");
    } catch (error) {
      await safeRollback(connection);
      throw error;
    } finally { connection.release(); }
  }

  async settle(input: {
    workerId: string; jobId: string; leaseToken: string;
    outcome: { status: "completed"; result: BuildRunnerResult } | { status: "failed"; error: string };
  }): Promise<BuildJobRecord> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const workerLock = await connection.query("SELECT worker_id FROM sorella_workers WHERE worker_id = $1 FOR UPDATE", [input.workerId]);
      if (workerLock.rowCount !== 1) throw new Error("Worker is not registered.");
      const selected = await connection.query<JobRow>(
        `SELECT * FROM sorella_build_jobs
         WHERE job_id = $1 AND worker_id = $2 AND lease_token = $3
           AND status = 'running' AND lease_expires_at > clock_timestamp()
         FOR UPDATE`, [input.jobId, input.workerId, input.leaseToken]
      );
      const job = selected.rows[0];
      if (!job) throw new Error("Lease is invalid, expired, or not owned by this worker.");
      const retry = input.outcome.status === "failed" && classifyBuildFailure(input.outcome.error).retryable &&
        Number(job.attempts) < Number(job.max_attempts);
      const status = input.outcome.status === "completed" ? "completed" : retry ? "queued" : "failed";
      const saved = await connection.query<JobRow>(
        `UPDATE sorella_build_jobs SET status = $2, result = $3::jsonb, error_message = $4,
           worker_id = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
         WHERE job_id = $1 RETURNING *`,
        [input.jobId, status, input.outcome.status === "completed" ? JSON.stringify(input.outcome.result) : null,
         input.outcome.status === "failed" ? input.outcome.error.slice(0, 2000) : null]
      );
      const classification = input.outcome.status === "failed" ? classifyBuildFailure(input.outcome.error) : null;
      if (input.outcome.status === "completed" || classification?.category !== "transient") {
        await connection.query(
          `UPDATE sorella_workers SET active_jobs = GREATEST(0, active_jobs - 1),
             consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END,
             circuit_open_until = CASE WHEN $2 THEN NULL ELSE circuit_open_until END,
             circuit_probe_active = false WHERE worker_id = $1`,
          [input.workerId, input.outcome.status === "completed"]
        );
      } else {
        await connection.query(
          `UPDATE sorella_workers SET active_jobs = GREATEST(0, active_jobs - 1),
             consecutive_failures = consecutive_failures + 1,
             circuit_open_until = CASE WHEN consecutive_failures + 1 >= 3
               THEN clock_timestamp() + interval '30 seconds' ELSE NULL END,
             circuit_probe_active = false WHERE worker_id = $1`,
          [input.workerId]
        );
      }
      await connection.query("COMMIT");
      return mapJob(saved.rows[0]);
    } catch (error) {
      await safeRollback(connection);
      throw error;
    } finally { connection.release(); }
  }

  async recoverExpiredLeases(): Promise<{ requeued: number; failed: number }> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      // Keep the global lock order consistent with claim, heartbeat, and settlement:
      // lock worker rows first, then job rows. The initial read is intentionally unlocked;
      // the expiry predicate is rechecked by the locked query below.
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
      const expired = await connection.query<{ job_id: string; worker_id: string; attempts: number; max_attempts: number }>(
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
      return { requeued, failed };
    } catch (error) {
      await safeRollback(connection);
      throw error;
    } finally { connection.release(); }
  }
}

interface WorkerRow {
  heartbeat_fresh?: boolean;
  worker_id: string; max_concurrent_jobs: number; labels: string[] | string;
  availability: WorkerAvailability; active_jobs: number; consecutive_failures?: number;
  circuit_open_until?: Date | string | null; circuit_probe_active?: boolean;
  offline_reason?: "heartbeat-timeout" | "operator" | null;
  load_cpu_percent?: number | null; load_memory_percent?: number | null; load_reported_at_ms?: number | null;
  last_heartbeat_ms: number; registered_ms: number;
}
interface JobRow {
  job_id: string; idempotency_key: string; payload: BuildJobPayload | string; status: BuildJobRecord["status"];
  attempts: number; max_attempts: number; created_at: Date | string; updated_at: Date | string;
  worker_id: string | null; lease_token: string | null; lease_expires_at: Date | string | null;
  result: BuildRunnerResult | string | null; error_message: string | null;
}
function parseJson<T>(value: T | string): T { return typeof value === "string" ? JSON.parse(value) as T : value; }
function epoch(value: Date | string | null): number | undefined {
  if (value === null) return undefined;
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(timestamp)) throw new Error("Database returned an invalid timestamp.");
  return timestamp;
}
function mapWorker(row: WorkerRow | undefined): WorkerRecord {
  if (!row) throw new Error("Database did not return a worker record.");
  return {
    workerId: row.worker_id, maxConcurrentJobs: Number(row.max_concurrent_jobs),
    labels: parseJson(row.labels), availability: row.availability, activeJobs: Number(row.active_jobs),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    circuitOpenedUntil: row.circuit_open_until ? epoch(row.circuit_open_until) ?? null : null,
    circuitProbeActive: row.circuit_probe_active ?? false,
    offlineReason: row.offline_reason ?? null,
    load: row.load_cpu_percent == null || row.load_memory_percent == null ? null : {
      cpuPercent: Number(row.load_cpu_percent), memoryPercent: Number(row.load_memory_percent)
    },
    loadReportedAt: row.load_reported_at_ms == null ? null : Number(row.load_reported_at_ms),
    overloaded: evaluateWorkerLoad(row.load_cpu_percent == null || row.load_memory_percent == null ? null : {
      cpuPercent: Number(row.load_cpu_percent), memoryPercent: Number(row.load_memory_percent)
    }).overloaded,
    lastHeartbeatAt: Number(row.last_heartbeat_ms), registeredAt: Number(row.registered_ms)
  };
}
function mapJob(row: JobRow | undefined): BuildJobRecord {
  if (!row) throw new Error("Database did not return a job record.");
  const leaseExpiresAt = epoch(row.lease_expires_at);
  return {
    id: row.job_id, idempotencyKey: row.idempotency_key, payload: parseJson(row.payload), status: row.status,
    attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
    createdAt: epoch(row.created_at)!, updatedAt: epoch(row.updated_at)!,
    ...(row.worker_id ? { workerId: row.worker_id } : {}),
    ...(row.lease_token ? { leaseToken: row.lease_token } : {}),
    ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
    ...(row.result ? { result: parseJson(row.result) } : {}),
    ...(row.error_message ? { error: row.error_message } : {})
  };
}
async function safeRollback(connection: SqlConnection): Promise<void> {
  try { await connection.query("ROLLBACK"); } catch { /* Preserve the original transaction error. */ }
}
