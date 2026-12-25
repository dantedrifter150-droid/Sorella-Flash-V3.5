import type { BuildJobRecord } from "./worker-control-plane.js";

export interface FairQueueRequest {
  /** A snapshot containing queued and running jobs. */
  jobs: readonly BuildJobRecord[];
}

export interface FairQueueDecision {
  job: BuildJobRecord;
  projectRunningJobs: number;
  reason: "least-active-project-then-oldest-job";
}

/**
 * Selects the next eligible queued job while favoring projects with fewer
 * currently running builds. FIFO ordering within equal-load projects keeps
 * older work ahead of newer work. This is a dispatch hint; claimNext remains
 * authoritative for leases and concurrency.
 */
export function selectFairQueuedJob(request: FairQueueRequest): FairQueueDecision | null {
  if (!request || !Array.isArray(request.jobs)) {
    throw new Error("Fair queue requires a jobs array.");
  }

  const ids = new Set<string>();
  const runningByProject = new Map<string, number>();

  for (const job of request.jobs) {
    if (!job || typeof job.id !== "string" || !job.id.trim() || ids.has(job.id) ||
        typeof job.payload?.projectId !== "string" || !job.payload.projectId.trim() ||
        !["queued", "running", "completed", "failed"].includes(job.status) ||
        !Number.isSafeInteger(job.attempts) || job.attempts < 0 ||
        !Number.isSafeInteger(job.maxAttempts) || job.maxAttempts < 1) {
      throw new Error("Fair queue snapshot contains an invalid or duplicate job.");
    }
    ids.add(job.id);
    if (job.status === "running") {
      const projectId = job.payload.projectId;
      runningByProject.set(projectId, (runningByProject.get(projectId) ?? 0) + 1);
    }
  }

  const eligible = request.jobs.filter((job) =>
    job.status === "queued" && job.attempts < job.maxAttempts
  );
  eligible.sort((a, b) => {
    const aLoad = runningByProject.get(a.payload.projectId) ?? 0;
    const bLoad = runningByProject.get(b.payload.projectId) ?? 0;
    return aLoad - bLoad ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id);
  });

  const job = eligible[0];
  if (!job) return null;
  return {
    job: structuredClone(job),
    projectRunningJobs: runningByProject.get(job.payload.projectId) ?? 0,
    reason: "least-active-project-then-oldest-job"
  };
}
