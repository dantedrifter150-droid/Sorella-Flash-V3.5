import { randomUUID } from "node:crypto";
import type { BuildRunnerRequest, BuildRunnerResult } from "./build-verification.js";
import { classifyBuildFailure } from "./failure-recovery-policy.js";
import { evaluateWorkerCircuit, recordWorkerCircuitOutcome } from "./worker-circuit-breaker.js";
import { evaluateWorkerLoad, type WorkerLoadSnapshot } from "./worker-load-protection.js";

export type WorkerAvailability = "online" | "draining" | "offline";
export type BuildJobStatus = "queued" | "running" | "completed" | "failed";

export interface WorkerRegistration {
  workerId: string;
  maxConcurrentJobs: number;
  labels?: string[];
}

export interface WorkerRecord extends WorkerRegistration {
  availability: WorkerAvailability;
  activeJobs: number;
  lastHeartbeatAt: number;
  registeredAt: number;
  consecutiveFailures?: number;
  circuitOpenedUntil?: number | null;
  circuitProbeActive?: boolean;
  offlineReason?: "heartbeat-timeout" | "operator" | null;
  load?: WorkerLoadSnapshot | null;
  loadReportedAt?: number | null;
  overloaded?: boolean;
}

export interface BuildJobPayload {
  projectId: string;
  revision: number;
  files: BuildRunnerRequest["files"];
  limits: BuildRunnerRequest["limits"];
}

export interface BuildJobRecord {
  id: string;
  idempotencyKey: string;
  payload: BuildJobPayload;
  status: BuildJobStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  updatedAt: number;
  workerId?: string;
  leaseToken?: string;
  leaseExpiresAt?: number;
  result?: BuildRunnerResult;
  error?: string;
}

export interface WorkerLease {
  jobId: string;
  leaseToken: string;
  expiresAt: number;
  attempt: number;
  payload: BuildJobPayload;
}

export interface WorkerControlPlaneOptions {
  now?: () => number;
  heartbeatTimeoutMs?: number;
  leaseDurationMs?: number;
  maxAttempts?: number;
  maxJobsPerWorker?: number;
  maxQueueDepth?: number;
}

export class WorkerControlPlaneError extends Error {
  constructor(message: string, public readonly code: string) { super(message); this.name = "WorkerControlPlaneError"; }
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
const DEFAULT_LEASE_DURATION_MS = 90_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_MAX_JOBS_PER_WORKER = 8;
const DEFAULT_MAX_QUEUE_DEPTH = 500;

function requiredText(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new WorkerControlPlaneError(`${label} is required.`, "INVALID_INPUT");
  return value.trim();
}

function positiveInteger(value: number): boolean { return Number.isSafeInteger(value) && value > 0; }

function clone<T>(value: T): T { return structuredClone(value); }

/**
 * First control-plane implementation. It is deliberately single-process and in-memory;
 * replace its state layer with transactional shared storage before running multiple API replicas.
 */
export class WorkerControlPlane {
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly jobs = new Map<string, BuildJobRecord>();
  private readonly idempotency = new Map<string, string>();
  private readonly now: () => number;
  private readonly heartbeatTimeoutMs: number;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly maxJobsPerWorker: number;
  private readonly maxQueueDepth: number;
  private lock: Promise<void> = Promise.resolve();

  constructor(options: WorkerControlPlaneOptions = {}) {
    this.now = options.now ?? Date.now;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.maxJobsPerWorker = options.maxJobsPerWorker ?? DEFAULT_MAX_JOBS_PER_WORKER;
    this.maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    for (const value of [this.heartbeatTimeoutMs, this.leaseDurationMs, this.maxAttempts, this.maxJobsPerWorker, this.maxQueueDepth]) {
      if (!positiveInteger(value)) throw new WorkerControlPlaneError("Control-plane limits must be positive integers.", "INVALID_CONFIGURATION");
    }
  }

  async registerWorker(input: WorkerRegistration): Promise<WorkerRecord> {
    return this.exclusive(() => {
      const workerId = requiredText(input.workerId, "Worker ID");
      if (!positiveInteger(input.maxConcurrentJobs) || input.maxConcurrentJobs > this.maxJobsPerWorker) {
        throw new WorkerControlPlaneError("Worker concurrency is outside the allowed range.", "INVALID_WORKER");
      }
      const existing = this.workers.get(workerId);
      const timestamp = this.now();
      const record: WorkerRecord = {
        workerId, maxConcurrentJobs: input.maxConcurrentJobs,
        ...(input.labels ? { labels: [...new Set(input.labels.map((label) => requiredText(label, "Worker label")))] } : {}),
        availability: existing?.availability === "draining" ? "draining" :
          existing?.offlineReason === "operator" ? "offline" : "online",
        activeJobs: existing?.activeJobs ?? 0, lastHeartbeatAt: timestamp, registeredAt: existing?.registeredAt ?? timestamp,
        consecutiveFailures: existing?.consecutiveFailures ?? 0, circuitOpenedUntil: existing?.circuitOpenedUntil ?? null,
        circuitProbeActive: existing?.circuitProbeActive ?? false, offlineReason: existing?.offlineReason ?? null,
        load: existing?.load ?? null, loadReportedAt: existing?.loadReportedAt ?? null,
        overloaded: existing?.overloaded ?? false
      };
      this.workers.set(workerId, record);
      return clone(record);
    });
  }

  async setWorkerAvailability(workerIdInput: string, availability: WorkerAvailability): Promise<WorkerRecord> {
    return this.exclusive(() => {
      const worker = this.requireWorker(workerIdInput);
      if (availability === "offline" && worker.activeJobs > 0) {
        throw new WorkerControlPlaneError("Workers cannot go offline while active jobs remain.", "WORKER_HAS_ACTIVE_JOBS");
      }
      worker.availability = availability;
      worker.offlineReason = availability === "offline" ? "operator" : null;
      worker.lastHeartbeatAt = this.now();
      return clone(worker);
    });
  }

  async heartbeat(workerIdInput: string, activeJobIds: string[] = [], load?: WorkerLoadSnapshot): Promise<WorkerRecord> {
    return this.exclusive(() => {
      const worker = this.requireWorker(workerIdInput);
      const timestamp = this.now();
      const recovering = worker.availability === "offline";
      if (recovering && worker.offlineReason !== "heartbeat-timeout") {
        throw new WorkerControlPlaneError("A manually offline worker must be explicitly re-enabled.", "WORKER_MANUALLY_OFFLINE");
      }
      const owned = [...this.jobs.values()].filter((job) => job.status === "running" && job.workerId === worker.workerId);
      if (owned.some((job) => job.leaseExpiresAt === undefined || job.leaseExpiresAt <= timestamp)) {
        throw new WorkerControlPlaneError("Worker recovery is blocked by an expired lease; run lease recovery first.", "WORKER_RECOVERY_BLOCKED");
      }
      const reported = new Set(activeJobIds);
      if (reported.size !== activeJobIds.length || owned.some((job) => !reported.has(job.id)) ||
        [...reported].some((id) => !owned.some((job) => job.id === id))) {
        throw new WorkerControlPlaneError("Worker heartbeat job list does not match active leases.", "LEASE_MISMATCH");
      }
      const loadDecision = evaluateWorkerLoad(load);
      worker.lastHeartbeatAt = timestamp;
      worker.load = load === undefined ? null : { ...load };
      worker.loadReportedAt = load === undefined ? null : timestamp;
      worker.overloaded = loadDecision.overloaded;
      if (recovering) { worker.availability = "online"; worker.offlineReason = null; }
      for (const job of owned) job.leaseExpiresAt = timestamp + this.leaseDurationMs;
      return clone(worker);
    });
  }

  async enqueue(payload: BuildJobPayload, idempotencyKeyInput: string): Promise<BuildJobRecord> {
    return this.exclusive(() => {
      const idempotencyKey = requiredText(idempotencyKeyInput, "Idempotency key");
      const existingId = this.idempotency.get(idempotencyKey);
      if (existingId) return clone(this.jobs.get(existingId)!);
      const queuedCount = [...this.jobs.values()].filter((job) => job.status === "queued").length;
      if (queuedCount >= this.maxQueueDepth) throw new WorkerControlPlaneError("Build queue is full.", "QUEUE_FULL");
      this.validatePayload(payload);
      const timestamp = this.now();
      const job: BuildJobRecord = {
        id: randomUUID(), idempotencyKey, payload: clone(payload), status: "queued",
        attempts: 0, maxAttempts: this.maxAttempts, createdAt: timestamp, updatedAt: timestamp
      };
      this.jobs.set(job.id, job);
      this.idempotency.set(idempotencyKey, job.id);
      return clone(job);
    });
  }

  async claimNext(workerIdInput: string): Promise<WorkerLease | null> {
    return this.exclusive(() => {
      const worker = this.requireWorker(workerIdInput);
      const timestamp = this.now();
      if (worker.availability !== "online" || timestamp - worker.lastHeartbeatAt > this.heartbeatTimeoutMs ||
        worker.activeJobs >= worker.maxConcurrentJobs || worker.overloaded === true) return null;
      const circuit = evaluateWorkerCircuit({ consecutiveFailures: worker.consecutiveFailures ?? 0,
        openedUntil: worker.circuitOpenedUntil ?? null, probeActive: worker.circuitProbeActive ?? false }, timestamp);
      if (!circuit.allowWork || (circuit.state === "half-open" && worker.activeJobs > 0)) return null;
      const job = [...this.jobs.values()]
        .filter((candidate) => candidate.status === "queued" && candidate.attempts < candidate.maxAttempts)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
      if (!job) return null;
      if (circuit.state === "half-open") worker.circuitProbeActive = true;
      job.status = "running";
      job.attempts += 1;
      job.workerId = worker.workerId;
      job.leaseToken = randomUUID();
      job.leaseExpiresAt = timestamp + this.leaseDurationMs;
      job.updatedAt = timestamp;
      worker.activeJobs += 1;
      return { jobId: job.id, leaseToken: job.leaseToken, expiresAt: job.leaseExpiresAt, attempt: job.attempts, payload: clone(job.payload) };
    });
  }

  async complete(workerIdInput: string, jobIdInput: string, leaseTokenInput: string, result: BuildRunnerResult): Promise<BuildJobRecord> {
    return this.finish(workerIdInput, jobIdInput, leaseTokenInput, (job) => {
      if (!Number.isSafeInteger(result.exitCode) || !Number.isFinite(result.durationMs) || result.durationMs < 0 ||
        typeof result.stdout !== "string" || typeof result.stderr !== "string") {
        throw new WorkerControlPlaneError("Worker result is malformed.", "INVALID_RESULT");
      }
      const worker = this.requireWorker(job.workerId!);
      const circuit = recordWorkerCircuitOutcome({ consecutiveFailures: worker.consecutiveFailures ?? 0,
        openedUntil: worker.circuitOpenedUntil ?? null, probeActive: worker.circuitProbeActive ?? false }, "success", this.now());
      Object.assign(worker, { consecutiveFailures: circuit.consecutiveFailures,
        circuitOpenedUntil: circuit.openedUntil, circuitProbeActive: circuit.probeActive });
      job.status = "completed";
      job.result = clone(result);
      delete job.error;
    });
  }

  async fail(workerIdInput: string, jobIdInput: string, leaseTokenInput: string, errorInput: string): Promise<BuildJobRecord> {
    const error = requiredText(errorInput, "Failure reason").slice(0, 2_000);
    return this.finish(workerIdInput, jobIdInput, leaseTokenInput, (job) => {
      job.error = error;
      const worker = this.requireWorker(job.workerId!);
      const classification = classifyBuildFailure(error);
      const circuit = recordWorkerCircuitOutcome({ consecutiveFailures: worker.consecutiveFailures ?? 0,
        openedUntil: worker.circuitOpenedUntil ?? null, probeActive: worker.circuitProbeActive ?? false },
        classification.category === "transient" ? "failure" : "ignored", this.now());
      Object.assign(worker, { consecutiveFailures: circuit.consecutiveFailures,
        circuitOpenedUntil: circuit.openedUntil, circuitProbeActive: circuit.probeActive });
      job.status = classification.retryable && job.attempts < job.maxAttempts ? "queued" : "failed";
      delete job.result;
    });
  }

  async expireLeases(): Promise<{ requeued: number; failed: number; offlineWorkers: number }> {
    return this.exclusive(() => {
      const timestamp = this.now();
      let requeued = 0;
      let failed = 0;
      let offlineWorkers = 0;
      for (const worker of this.workers.values()) {
        if (worker.availability !== "offline" && timestamp - worker.lastHeartbeatAt > this.heartbeatTimeoutMs) {
          worker.availability = "offline";
          worker.offlineReason = "heartbeat-timeout";
          offlineWorkers += 1;
        }
      }
      for (const job of this.jobs.values()) {
        if (job.status !== "running" || job.leaseExpiresAt === undefined || job.leaseExpiresAt > timestamp) continue;
        const worker = job.workerId ? this.workers.get(job.workerId) : undefined;
        if (worker) {
          worker.activeJobs = Math.max(0, worker.activeJobs - 1);
          const circuit = recordWorkerCircuitOutcome({ consecutiveFailures: worker.consecutiveFailures ?? 0,
            openedUntil: worker.circuitOpenedUntil ?? null, probeActive: worker.circuitProbeActive ?? false }, "failure", timestamp);
          Object.assign(worker, { consecutiveFailures: circuit.consecutiveFailures,
            circuitOpenedUntil: circuit.openedUntil, circuitProbeActive: circuit.probeActive });
        }
        job.status = job.attempts < job.maxAttempts ? "queued" : "failed";
        job.error = "Worker lease expired before the job completed.";
        job.updatedAt = timestamp;
        delete job.workerId; delete job.leaseToken; delete job.leaseExpiresAt;
        if (job.status === "queued") requeued += 1; else failed += 1;
      }
      return { requeued, failed, offlineWorkers };
    });
  }

  async getJob(jobIdInput: string): Promise<BuildJobRecord | null> {
    return this.exclusive(() => { const job = this.jobs.get(requiredText(jobIdInput, "Job ID")); return job ? clone(job) : null; });
  }

  async listWorkers(): Promise<WorkerRecord[]> { return this.exclusive(() => [...this.workers.values()].map(clone)); }

  async queueStats(): Promise<{
    queued: number; running: number; completed: number; failed: number;
    onlineWorkers: number; drainingWorkers: number; offlineWorkers: number; staleWorkers: number;
    expiredLeases: number; oldestQueuedAt: number | null; oldestQueuedAgeMs: number;
  }> {
    return this.exclusive(() => {
      const now = this.now();
      const jobs = [...this.jobs.values()];
      const queued = jobs.filter((job) => job.status === "queued");
      const oldestQueuedAt = queued.length ? Math.min(...queued.map((job) => job.createdAt)) : null;
      const workers = [...this.workers.values()];
      return {
        queued: queued.length,
        running: jobs.filter((job) => job.status === "running").length,
        completed: jobs.filter((job) => job.status === "completed").length,
        failed: jobs.filter((job) => job.status === "failed").length,
        onlineWorkers: workers.filter((worker) => worker.availability === "online" && now - worker.lastHeartbeatAt <= this.heartbeatTimeoutMs).length,
        drainingWorkers: workers.filter((worker) => worker.availability === "draining").length,
        offlineWorkers: workers.filter((worker) => worker.availability === "offline").length,
        staleWorkers: workers.filter((worker) => worker.availability === "online" && now - worker.lastHeartbeatAt > this.heartbeatTimeoutMs).length,
        expiredLeases: jobs.filter((job) => job.status === "running" && job.leaseExpiresAt !== undefined && job.leaseExpiresAt <= now).length,
        oldestQueuedAt,
        oldestQueuedAgeMs: oldestQueuedAt === null ? 0 : Math.max(0, now - oldestQueuedAt)
      };
    });
  }
  private async finish(workerIdInput: string, jobIdInput: string, leaseTokenInput: string, update: (job: BuildJobRecord) => void): Promise<BuildJobRecord> {
    return this.exclusive(() => {
      const worker = this.requireWorker(workerIdInput);
      const job = this.jobs.get(requiredText(jobIdInput, "Job ID"));
      if (!job || job.status !== "running" || job.workerId !== worker.workerId || job.leaseToken !== requiredText(leaseTokenInput, "Lease token")) {
        throw new WorkerControlPlaneError("Job lease is invalid, expired, or owned by another worker.", "INVALID_LEASE");
      }
      if (job.leaseExpiresAt === undefined || job.leaseExpiresAt <= this.now()) {
        throw new WorkerControlPlaneError("Job lease has expired.", "LEASE_EXPIRED");
      }
      update(job);
      job.updatedAt = this.now();
      delete job.workerId; delete job.leaseToken; delete job.leaseExpiresAt;
      worker.activeJobs = Math.max(0, worker.activeJobs - 1);
      return clone(job);
    });
  }

  private requireWorker(workerIdInput: string): WorkerRecord {
    const worker = this.workers.get(requiredText(workerIdInput, "Worker ID"));
    if (!worker) throw new WorkerControlPlaneError("Worker is not registered.", "WORKER_NOT_FOUND");
    return worker;
  }

  private validatePayload(payload: BuildJobPayload): void {
    if (!payload || !requiredText(payload.projectId, "Project ID") || !Number.isSafeInteger(payload.revision) || payload.revision < 0 ||
      !Array.isArray(payload.files) || payload.files.length > 2_000) {
      throw new WorkerControlPlaneError("Build job payload is invalid.", "INVALID_PAYLOAD");
    }
    let totalBytes = 0;
    const encoder = new TextEncoder();
    const seen = new Set<string>();
    for (const file of payload.files) {
      if (!file || typeof file.path !== "string" || typeof file.content !== "string" || file.path.startsWith("/") || file.path.includes("\\") ||
        file.path.split("/").some((part) => !part || part === "." || part === "..") ||
        /[\u0000-\u001f\u007f]/.test(file.path) || seen.has(file.path)) {
        throw new WorkerControlPlaneError("Build job contains an unsafe or duplicate project path.", "INVALID_PAYLOAD");
      }
      seen.add(file.path);
      const bytes = encoder.encode(file.content).byteLength;
      if (bytes > 2 * 1024 * 1024) throw new WorkerControlPlaneError("Build job contains an oversized file.", "INVALID_PAYLOAD");
      totalBytes += bytes;
    }
    if (totalBytes > 20 * 1024 * 1024) throw new WorkerControlPlaneError("Build job exceeds the workspace size limit.", "INVALID_PAYLOAD");
    const limits = payload.limits;
    if (!limits || !positiveInteger(limits.timeoutMs) || limits.timeoutMs > 900_000 || !positiveInteger(limits.memoryMb) ||
      limits.memoryMb > 8192 || !positiveInteger(limits.cpuCount) || limits.cpuCount > 8 ||
      !positiveInteger(limits.maxOutputBytes) || limits.maxOutputBytes > 1_000_000) {
      throw new WorkerControlPlaneError("Build job resource limits are invalid.", "INVALID_PAYLOAD");
    }
  }

  private async exclusive<T>(operation: () => T): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return operation(); } finally { release(); }
  }
}