import { describe, expect, it } from "vitest";
import { selectWorkerForJob } from "./worker-scheduler.js";
import type { WorkerRecord } from "./worker-control-plane.js";

function worker(overrides: Partial<WorkerRecord> & Pick<WorkerRecord, "workerId">): WorkerRecord {
  return {
    workerId: overrides.workerId,
    maxConcurrentJobs: overrides.maxConcurrentJobs ?? 4,
    activeJobs: overrides.activeJobs ?? 0,
    availability: overrides.availability ?? "online",
    lastHeartbeatAt: overrides.lastHeartbeatAt ?? 10_000,
    registeredAt: overrides.registeredAt ?? 1_000,
    ...(overrides.labels ? { labels: overrides.labels } : {})
  };
}

describe("selectWorkerForJob", () => {
  it("selects the least utilized worker rather than the worker with the fewest raw jobs", () => {
    const decision = selectWorkerForJob({
      now: 10_000, heartbeatTimeoutMs: 30_000,
      workers: [worker({ workerId: "small", maxConcurrentJobs: 2, activeJobs: 1 }),
        worker({ workerId: "large", maxConcurrentJobs: 8, activeJobs: 2 })]
    });
    expect(decision?.worker.workerId).toBe("large");
    expect(decision?.utilization).toBe(0.25);
  });

  it("filters stale, draining, offline, saturated, and label-incompatible workers", () => {
    const workers = [
      worker({ workerId: "stale", lastHeartbeatAt: 1 }),
      worker({ workerId: "draining", availability: "draining" }),
      worker({ workerId: "offline", availability: "offline" }),
      worker({ workerId: "full", activeJobs: 4 }),
      worker({ workerId: "wrong-label", labels: ["gpu"] })
    ];
    expect(selectWorkerForJob({
      now: 10_000, heartbeatTimeoutMs: 1_000, requiredLabels: ["linux"], workers
    })).toBeNull();
  });

  it("uses freshness and worker ID as deterministic tie breakers", () => {
    const decision = selectWorkerForJob({
      now: 10_000, heartbeatTimeoutMs: 30_000,
      workers: [
        worker({ workerId: "z-worker", lastHeartbeatAt: 9_000 }),
        worker({ workerId: "b-worker", lastHeartbeatAt: 9_500 }),
        worker({ workerId: "a-worker", lastHeartbeatAt: 9_500 })
      ]
    });
    expect(decision?.worker.workerId).toBe("a-worker");
  });

  it("does not mutate the supplied worker snapshot", () => {
    const workers = [worker({ workerId: "worker-a", labels: ["linux"] })];
    const before = structuredClone(workers);
    selectWorkerForJob({ now: 10_000, heartbeatTimeoutMs: 30_000, workers, requiredLabels: ["linux"] });
    expect(workers).toEqual(before);
  });

  it("rejects duplicate identities and invalid scheduling configuration", () => {
    expect(() => selectWorkerForJob({
      now: 10_000, heartbeatTimeoutMs: 30_000,
      workers: [worker({ workerId: "same" }), worker({ workerId: "same" })]
    })).toThrow(/duplicate/);
    expect(() => selectWorkerForJob({
      now: 10_000, heartbeatTimeoutMs: 0, workers: []
    })).toThrow(/invalid/);
  });
});
