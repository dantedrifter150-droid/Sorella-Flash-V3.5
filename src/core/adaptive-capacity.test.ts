import { describe, expect, it } from "vitest";
import { evaluateAdaptiveCapacity, type AdaptiveCapacityConfig, type AdaptiveCapacityState } from "./adaptive-capacity.js";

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
const emptyState: AdaptiveCapacityState = {
  scaleUp: { lastEvaluatedSampleAt: null, consecutiveScaleUpSignals: 0, lastScaleUpAt: null },
  scaleDown: { lastEvaluatedSampleAt: null, lowLoadSince: null, consecutiveLowLoadSignals: 0, lastScaleDownAt: null }
};

describe("evaluateAdaptiveCapacity", () => {
  it("recommends bounded scale-up when sustained forecast demand requires it", () => {
    const samples = [10,20,30,40,50,60,70,80,90,100,110].map((queuedJobs,index)=>({timestamp:1_000_000+index*60_000,queuedJobs}));
    const result = evaluateAdaptiveCapacity(samples, config, emptyState);
    expect(result.decision).toBe("scale-up");
    expect(result.changeBy).toBeLessThanOrEqual(2);
    expect(result.recommendedWorkers).toBe(config.scaleUp.currentWorkers + result.changeBy);
  });

  it("recommends bounded scale-down only after fresh low-load confirmation", () => {
    const first = evaluateAdaptiveCapacity([{timestamp:1_000_000,queuedJobs:0}], config, emptyState);
    const second = evaluateAdaptiveCapacity([{timestamp:1_180_000,queuedJobs:1}], config, first.nextState);
    const result = evaluateAdaptiveCapacity([{timestamp:1_360_000,queuedJobs:1}], config, second.nextState);
    expect(result.decision).toBe("scale-down");
    expect(result.changeBy).toBe(-2);
    expect(result.recommendedWorkers).toBe(6);
  });

  it("holds capacity when active jobs prevent scale-down", () => {
    const guardedConfig = { ...config, scaleDown: { ...config.scaleDown, activeJobs: 1 } };
    const first = evaluateAdaptiveCapacity([{timestamp:1_000_000,queuedJobs:0}], guardedConfig, emptyState);
    const second = evaluateAdaptiveCapacity([{timestamp:1_180_000,queuedJobs:1}], guardedConfig, first.nextState);
    const result = evaluateAdaptiveCapacity([{timestamp:1_360_000,queuedJobs:1}], guardedConfig, second.nextState);
    expect(result.decision).toBe("hold");
    expect(result.recommendedWorkers).toBe(8);
  });

  it("preserves scale-down state when scale-up takes priority", () => {
    const samples = [10,20,30,40,50,60,70,80,90,100,110].map((queuedJobs,index)=>({timestamp:1_000_000+index*60_000,queuedJobs}));
    const state = { ...emptyState, scaleDown: { ...emptyState.scaleDown, consecutiveLowLoadSignals: 2 } };
    const result = evaluateAdaptiveCapacity(samples, config, state);
    expect(result.decision).toBe("scale-up");
    expect(result.nextState.scaleDown).toEqual(state.scaleDown);
  });

  it("rejects mismatched capacity floors", () => {
    expect(() => evaluateAdaptiveCapacity([], {
      ...config, scaleDown: { ...config.scaleDown, currentWorkers: 7 }
    }, emptyState)).toThrow(/consistent/);
  });

  it("does not mutate persisted state", () => {
    const state = structuredClone(emptyState);
    const before = structuredClone(state);
    evaluateAdaptiveCapacity([{timestamp:1_000_000,queuedJobs:0}], config, state);
    expect(state).toEqual(before);
  });
});
