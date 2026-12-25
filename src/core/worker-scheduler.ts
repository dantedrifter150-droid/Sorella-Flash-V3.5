import type { WorkerRecord } from "./worker-control-plane.js";

export interface WorkerSchedulingRequest {
  workers: readonly WorkerRecord[];
  now: number;
  heartbeatTimeoutMs: number;
  requiredLabels?: readonly string[];
}

export interface WorkerSchedulingDecision {
  worker: WorkerRecord;
  reason: "lowest-utilization-eligible-worker";
  utilization: number;
}

/**
 * Deterministic pull-worker selection policy.
 *
 * This is a routing decision only: the selected worker must still call claimNext,
 * where the control plane atomically checks capacity and creates the lease.
 */
export function selectWorkerForJob(request: WorkerSchedulingRequest): WorkerSchedulingDecision | null {
  if (!Number.isFinite(request.now) || !Number.isSafeInteger(request.heartbeatTimeoutMs) ||
      request.heartbeatTimeoutMs < 1) {
    throw new Error("Worker scheduling time and heartbeat timeout are invalid.");
  }

  const requiredLabels = [...new Set(request.requiredLabels ?? [])];
  if (requiredLabels.some((label) => typeof label !== "string" || !label.trim())) {
    throw new Error("Required worker labels must be non-empty strings.");
  }

  const seen = new Set<string>();
  const eligible = request.workers.filter((worker) => {
    if (!worker || typeof worker.workerId !== "string" || !worker.workerId.trim() ||
        seen.has(worker.workerId)) {
      throw new Error("Worker scheduling input contains an invalid or duplicate worker.");
    }
    seen.add(worker.workerId);

    if (!Number.isSafeInteger(worker.maxConcurrentJobs) || worker.maxConcurrentJobs < 1 ||
        !Number.isSafeInteger(worker.activeJobs) || worker.activeJobs < 0 ||
        worker.activeJobs > worker.maxConcurrentJobs || !Number.isFinite(worker.lastHeartbeatAt)) {
      throw new Error(`Worker '${worker.workerId}' has invalid capacity or heartbeat data.`);
    }

    if (worker.availability !== "online" ||
        request.now - worker.lastHeartbeatAt > request.heartbeatTimeoutMs ||
        worker.lastHeartbeatAt > request.now ||
        worker.activeJobs >= worker.maxConcurrentJobs) return false;

    const labels = new Set(worker.labels ?? []);
    return requiredLabels.every((label) => labels.has(label));
  });

  eligible.sort((a, b) => {
    // Compare utilization ratios without rounding (a.active/a.max vs b.active/b.max).
    const utilizationOrder = a.activeJobs * b.maxConcurrentJobs - b.activeJobs * a.maxConcurrentJobs;
    return utilizationOrder ||
      a.activeJobs - b.activeJobs ||
      b.lastHeartbeatAt - a.lastHeartbeatAt ||
      a.workerId.localeCompare(b.workerId);
  });

  const worker = eligible[0];
  if (!worker) return null;
  return {
    worker: structuredClone(worker),
    reason: "lowest-utilization-eligible-worker",
    utilization: worker.activeJobs / worker.maxConcurrentJobs
  };
}
