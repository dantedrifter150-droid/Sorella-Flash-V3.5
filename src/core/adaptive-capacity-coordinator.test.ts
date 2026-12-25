import { describe, expect, it } from "vitest";
import { AdaptiveCapacityCoordinator } from "./adaptive-capacity-coordinator.js";
import { INITIAL_ADAPTIVE_CAPACITY_STATE, type AdaptiveCapacityConfig } from "./adaptive-capacity.js";
import { AdaptiveCapacityRevisionConflictError, InMemoryAdaptiveCapacityStateStore } from "./adaptive-capacity-state-store.js";

const config: AdaptiveCapacityConfig = {
  scaleUp: {
    currentWorkers: 8, minWorkers: 2, maxWorkers: 20, jobsPerWorkerPerMinute: 2,
    forecastHorizonMinutes: 5, targetDrainMinutes: 5, now: 2_000_000,
    cooldownMs: 0, minScaleUpIntervalMs: 0, maxScaleUpWorkersPerDecision: 2,
    requiredConsecutiveSignals: 1
  },
  scaleDown: {
    currentWorkers: 8, minWorkers: 2, now: 2_000_000, lowQueueThreshold: 2,
    idleWorkers: 3, activeJobs: 0, requiredConsecutiveSignals: 3,
    minLowLoadDurationMs: 5 * 60_000, cooldownMs: 0, minScaleDownIntervalMs: 0,
    maxScaleDownWorkersPerDecision: 2
  }
};

describe("AdaptiveCapacityCoordinator", () => {
  it("persists guardrail history between evaluation calls", async () => {
    const store = new InMemoryAdaptiveCapacityStateStore();
    let now = 10_000;
    const coordinator = new AdaptiveCapacityCoordinator({ store, scopeId: "region-a", now: () => now++ });
    const first = await coordinator.evaluateAndPersist([{ timestamp: 1_000_000, queuedJobs: 0 }], config);
    const second = await coordinator.evaluateAndPersist([{ timestamp: 1_180_000, queuedJobs: 1 }], config);
    const third = await coordinator.evaluateAndPersist([{ timestamp: 1_360_000, queuedJobs: 1 }], config);
    expect([first.revision, second.revision, third.revision]).toEqual([0, 1, 2]);
    expect(third.evaluation.decision).toBe("scale-down");
    expect((await store.get("region-a"))?.state).toEqual(third.evaluation.nextState);
  });

  it("retries a concurrent revision conflict against the latest stored state", async () => {
    const backing = new InMemoryAdaptiveCapacityStateStore();
    let conflictOnce = true;
    const store = {
      get: (scopeId: string) => backing.get(scopeId),
      delete: (scopeId: string) => backing.delete(scopeId),
      save: async (record: Parameters<typeof backing.save>[0], expectedRevision?: number) => {
        if (conflictOnce) {
          conflictOnce = false;
          await backing.save({
            scopeId: record.scopeId, state: structuredClone(INITIAL_ADAPTIVE_CAPACITY_STATE),
            revision: 0, updatedAt: 9_999
          }, -1);
          throw new AdaptiveCapacityRevisionConflictError();
        }
        return backing.save(record, expectedRevision);
      }
    };
    const coordinator = new AdaptiveCapacityCoordinator({ store, scopeId: "region-b", now: () => 10_000 });
    const result = await coordinator.evaluateAndPersist([{ timestamp: 1_000_000, queuedJobs: 0 }], config);
    expect(result.revision).toBe(1);
    expect(result.conflictRetries).toBe(1);
    expect((await backing.get("region-b"))?.revision).toBe(1);
  });

  it("does not retry non-conflict persistence failures", async () => {
    const coordinator = new AdaptiveCapacityCoordinator({
      scopeId: "region-c",
      now: () => 10_000,
      store: {
        get: async () => null,
        delete: async () => undefined,
        save: async () => { throw new Error("database unavailable"); }
      }
    });
    await expect(coordinator.evaluateAndPersist([], config)).rejects.toThrow("database unavailable");
  });

  it("validates retry limits and scope identity", () => {
    const store = new InMemoryAdaptiveCapacityStateStore();
    expect(() => new AdaptiveCapacityCoordinator({ store, scopeId: "../bad" })).toThrow(/valid store and scope/);
    expect(() => new AdaptiveCapacityCoordinator({ store, scopeId: "region", maxConflictRetries: 11 })).toThrow(/retry configuration/);
  });
});
