export interface QueueHealthSnapshot {
  queued: number;
  running: number;
  completed: number;
  failed: number;
  onlineWorkers: number;
  drainingWorkers: number;
  offlineWorkers: number;
  staleWorkers: number;
  expiredLeases: number;
  oldestQueuedAt: number | null;
  oldestQueuedAgeMs: number;
}

export type QueueHealthSeverity = "warning" | "critical";
export interface QueueHealthAlert {
  code: "NO_AVAILABLE_WORKERS" | "QUEUE_BACKLOG" | "QUEUE_WAIT_TOO_LONG" |
    "EXPIRED_LEASES" | "STALE_WORKERS" | "HIGH_FAILURE_RATE";
  severity: QueueHealthSeverity;
  message: string;
  observed: number;
  threshold: number;
}
export interface QueueHealthReport {
  status: "healthy" | "degraded" | "critical";
  evaluatedAt: number;
  alerts: QueueHealthAlert[];
  snapshot: QueueHealthSnapshot;
}

export interface QueueHealthThresholds {
  maxQueuedJobs: number;
  maxQueueWaitMs: number;
  maxExpiredLeases: number;
  maxStaleWorkers: number;
  minCompletedOrFailedForFailureRate: number;
  maxFailureRate: number;
}

const DEFAULTS: QueueHealthThresholds = {
  maxQueuedJobs: 100,
  maxQueueWaitMs: 120_000,
  maxExpiredLeases: 0,
  maxStaleWorkers: 0,
  minCompletedOrFailedForFailureRate: 10,
  maxFailureRate: 0.5
};

/** Pure snapshot evaluator: emits deterministic alerts and never mutates queue state. */
export function evaluateQueueHealth(
  snapshot: QueueHealthSnapshot,
  options: { evaluatedAt?: number; thresholds?: Partial<QueueHealthThresholds> } = {}
): QueueHealthReport {
  validateSnapshot(snapshot);
  const evaluatedAt = options.evaluatedAt ?? Date.now();
  if (!Number.isSafeInteger(evaluatedAt) || evaluatedAt < 0) throw new Error("Queue health evaluation time is invalid.");
  const thresholds = { ...DEFAULTS, ...options.thresholds };
  validateThresholds(thresholds);
  const alerts: QueueHealthAlert[] = [];
  const add = (alert: QueueHealthAlert) => alerts.push(alert);

  const availableWorkers = snapshot.onlineWorkers;
  if (snapshot.queued > 0 && availableWorkers === 0) {
    add({ code: "NO_AVAILABLE_WORKERS", severity: "critical",
      message: "Queued jobs have no healthy online workers available.", observed: snapshot.queued, threshold: 0 });
  }
  if (snapshot.queued > thresholds.maxQueuedJobs) {
    add({ code: "QUEUE_BACKLOG", severity: "warning",
      message: "Queued job count is above the configured backlog threshold.",
      observed: snapshot.queued, threshold: thresholds.maxQueuedJobs });
  }
  if (snapshot.queued > 0 && snapshot.oldestQueuedAgeMs > thresholds.maxQueueWaitMs) {
    add({ code: "QUEUE_WAIT_TOO_LONG", severity: "warning",
      message: "The oldest queued job has waited longer than the configured limit.",
      observed: snapshot.oldestQueuedAgeMs, threshold: thresholds.maxQueueWaitMs });
  }
  if (snapshot.expiredLeases > thresholds.maxExpiredLeases) {
    add({ code: "EXPIRED_LEASES", severity: "critical",
      message: "Expired worker leases remain in the queue snapshot.",
      observed: snapshot.expiredLeases, threshold: thresholds.maxExpiredLeases });
  }
  if (snapshot.staleWorkers > thresholds.maxStaleWorkers) {
    add({ code: "STALE_WORKERS", severity: "warning",
      message: "One or more workers have stale heartbeats.",
      observed: snapshot.staleWorkers, threshold: thresholds.maxStaleWorkers });
  }
  const finished = snapshot.completed + snapshot.failed;
  const failureRate = finished === 0 ? 0 : snapshot.failed / finished;
  if (finished >= thresholds.minCompletedOrFailedForFailureRate && failureRate > thresholds.maxFailureRate) {
    add({ code: "HIGH_FAILURE_RATE", severity: "critical",
      message: "The observed build failure rate exceeds the configured limit.",
      observed: failureRate, threshold: thresholds.maxFailureRate });
  }
  return {
    status: alerts.some((alert) => alert.severity === "critical") ? "critical" :
      alerts.length ? "degraded" : "healthy",
    evaluatedAt,
    alerts,
    snapshot: { ...snapshot }
  };
}

function validateSnapshot(snapshot: QueueHealthSnapshot): void {
  if (!snapshot || typeof snapshot !== "object") throw new Error("Queue health snapshot is required.");
  for (const key of ["queued", "running", "completed", "failed", "onlineWorkers",
    "drainingWorkers", "offlineWorkers", "staleWorkers", "expiredLeases", "oldestQueuedAgeMs"] as const) {
    if (!Number.isSafeInteger(snapshot[key]) || snapshot[key] < 0) {
      throw new Error(`Queue health metric ${key} must be a non-negative safe integer.`);
    }
  }
  if (snapshot.oldestQueuedAt !== null &&
      (!Number.isSafeInteger(snapshot.oldestQueuedAt) || snapshot.oldestQueuedAt < 0)) {
    throw new Error("Queue health oldestQueuedAt must be null or a non-negative timestamp.");
  }
  if (snapshot.queued === 0 && snapshot.oldestQueuedAt !== null) {
    throw new Error("An empty queue cannot have an oldest queued timestamp.");
  }
}

function validateThresholds(value: QueueHealthThresholds): void {
  for (const key of ["maxQueuedJobs", "maxQueueWaitMs", "maxExpiredLeases", "maxStaleWorkers",
    "minCompletedOrFailedForFailureRate"] as const) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) {
      throw new Error(`Queue health threshold ${key} must be a non-negative safe integer.`);
    }
  }
  if (!Number.isFinite(value.maxFailureRate) || value.maxFailureRate < 0 || value.maxFailureRate > 1) {
    throw new Error("Queue health maxFailureRate must be between zero and one.");
  }
}
