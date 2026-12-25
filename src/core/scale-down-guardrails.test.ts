import { describe, expect, it } from "vitest";
import { evaluateScaleDownGuardrails, type ScaleDownGuardrailConfig, type ScaleDownGuardrailState } from "./scale-down-guardrails.js";

const config: ScaleDownGuardrailConfig = {
  currentWorkers: 8, minWorkers: 2, now: 2_000_000,
  lowQueueThreshold: 2, idleWorkers: 3, activeJobs: 0,
  requiredConsecutiveSignals: 3, minLowLoadDurationMs: 5 * 60_000,
  cooldownMs: 10 * 60_000, minScaleDownIntervalMs: 15 * 60_000,
  maxScaleDownWorkersPerDecision: 2
};
const state: ScaleDownGuardrailState = {
  lastEvaluatedSampleAt: null, lowLoadSince: null,
  consecutiveLowLoadSignals: 0, lastScaleDownAt: null
};
const samples = (start: number) => [0, 1, 1].map((queuedJobs, i) => ({
  timestamp: start + i * 3 * 60_000, queuedJobs
}));

describe("evaluateScaleDownGuardrails", () => {
  it("requires distinct low-load samples and a sustained low-load window", () => {
    const first = evaluateScaleDownGuardrails([{ timestamp: 1_000_000, queuedJobs: 0 }], config, state);
    expect(first.decision).toBe("hold");
    expect(first.consecutiveLowLoadSignals).toBe(1);
    const repeated = evaluateScaleDownGuardrails([{ timestamp: 1_000_000, queuedJobs: 0 }], config, first.nextState);
    expect(repeated.consecutiveLowLoadSignals).toBe(1);
    const second = evaluateScaleDownGuardrails([{ timestamp: 1_180_000, queuedJobs: 1 }], config, first.nextState);
    expect(second.decision).toBe("hold");
    const third = evaluateScaleDownGuardrails([{ timestamp: 1_360_000, queuedJobs: 1 }], config, second.nextState);
    expect(third.decision).toBe("scale-down");
  });

  it("never removes workers with active jobs", () => {
    const prior = { ...state, lastEvaluatedSampleAt: 1_180_000, lowLoadSince: 1_000_000, consecutiveLowLoadSignals: 2 };
    const result = evaluateScaleDownGuardrails([{ timestamp: 1_360_000, queuedJobs: 1 }], { ...config, activeJobs: 1 }, prior);
    expect(result.decision).toBe("hold");
    expect(result.removeWorkers).toBe(0);
  });

  it("limits removal to idle workers, per-decision cap, and minimum capacity", () => {
    const prior = { ...state, lastEvaluatedSampleAt: 1_180_000, lowLoadSince: 1_000_000, consecutiveLowLoadSignals: 2 };
    const result = evaluateScaleDownGuardrails([{ timestamp: 1_360_000, queuedJobs: 1 }], { ...config, idleWorkers: 1, minWorkers: 7 }, prior);
    expect(result.removeWorkers).toBe(1);
    expect(result.recommendedWorkers).toBe(7);
  });

  it("blocks scale-down during cooldown", () => {
    const prior = { ...state, lastEvaluatedSampleAt: 1_180_000, lowLoadSince: 1_000_000, consecutiveLowLoadSignals: 2, lastScaleDownAt: config.now - 60_000 };
    const result = evaluateScaleDownGuardrails(samples(1_180_001), config, prior);
    expect(result.decision).toBe("hold");
    expect(result.cooldownRemainingMs).toBe(14 * 60_000);
  });

  it("resets low-load confirmation when demand rises and does not mutate state", () => {
    const prior = { ...state, consecutiveLowLoadSignals: 2, lowLoadSince: 1_000_000 };
    const before = structuredClone(prior);
    const result = evaluateScaleDownGuardrails([{ timestamp: 1_300_000, queuedJobs: 20 }], config, prior);
    expect(result.nextState.consecutiveLowLoadSignals).toBe(0);
    expect(prior).toEqual(before);
  });

  it("rejects invalid limits and state", () => {
    expect(() => evaluateScaleDownGuardrails([], { ...config, minWorkers: 9 }, state)).toThrow(/configuration/);
    expect(() => evaluateScaleDownGuardrails([], config, { ...state, consecutiveLowLoadSignals: -1 })).toThrow(/state/);
  });
});
