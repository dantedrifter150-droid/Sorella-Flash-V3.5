import { describe, expect, it } from "vitest";
import { evaluateScalingGuardrails, type ScalingGuardrailConfig, type ScalingGuardrailState } from "./scaling-guardrails.js";
import type { QueueDemandSample } from "./predictive-queue-scaling.js";

const config: ScalingGuardrailConfig = {
  currentWorkers: 2,
  minWorkers: 1,
  maxWorkers: 20,
  jobsPerWorkerPerMinute: 10,
  forecastHorizonMinutes: 5,
  targetDrainMinutes: 5,
  now: 2_000_000,
  cooldownMs: 10 * 60_000,
  minScaleUpIntervalMs: 15 * 60_000,
  maxScaleUpWorkersPerDecision: 2,
  requiredConsecutiveSignals: 2
};
const history = (start: number): QueueDemandSample[] =>
  [10, 20, 30, 40, 50, 60, 70, 80].map((queuedJobs, index) => ({
    timestamp: start + index * 60_000,
    queuedJobs
  }));
const emptyState: ScalingGuardrailState = {
  lastEvaluatedSampleAt: null,
  consecutiveScaleUpSignals: 0,
  lastScaleUpAt: null
};

describe("evaluateScalingGuardrails", () => {
  it("requires distinct fresh samples before recommending scale-up", () => {
    const first = evaluateScalingGuardrails(history(1_000_000), config, emptyState);
    expect(first.decision).toBe("hold");
    expect(first.consecutiveScaleUpSignals).toBe(1);
    const repeated = evaluateScalingGuardrails(history(1_000_000), config, first.nextState);
    expect(repeated.decision).toBe("hold");
    expect(repeated.consecutiveScaleUpSignals).toBe(1);
    const second = evaluateScalingGuardrails(history(1_060_000), config, first.nextState);
    expect(second.decision).toBe("scale-up");
  });

  it("limits each recommendation to the configured worker increment", () => {
    const first = evaluateScalingGuardrails(history(1_000_000), config, emptyState);
    const second = evaluateScalingGuardrails(history(1_060_000), config, first.nextState);
    expect(second.additionalWorkers).toBeLessThanOrEqual(2);
    expect(second.recommendedWorkers).toBe(config.currentWorkers + 2);
  });

  it("blocks another increase during cooldown and reports remaining time", () => {
    const state = {
      lastEvaluatedSampleAt: null,
      consecutiveScaleUpSignals: 1,
      lastScaleUpAt: config.now - 60_000
    };
    const result = evaluateScalingGuardrails(history(1_000_000), config, state);
    expect(result.decision).toBe("hold");
    expect(result.cooldownRemainingMs).toBe(14 * 60_000);
  });

  it("resets confirmation count when the forecast no longer calls for scale-up", () => {
    const state = { ...emptyState, consecutiveScaleUpSignals: 1 };
    const result = evaluateScalingGuardrails(
      [1, 2, 3, 4].map((queuedJobs, index) => ({ timestamp: 1_000_000 + index * 60_000, queuedJobs })),
      config,
      state
    );
    expect(result.decision).toBe("hold");
    expect(result.nextState.consecutiveScaleUpSignals).toBe(0);
  });

  it("never scales down and does not mutate caller state", () => {
    const state = { ...emptyState };
    const before = structuredClone(state);
    const result = evaluateScalingGuardrails(
      [100, 80, 60, 40].map((queuedJobs, index) => ({ timestamp: 1_000_000 + index * 60_000, queuedJobs })),
      config,
      state
    );
    expect(result.decision).toBe("hold");
    expect(result.recommendedWorkers).toBe(config.currentWorkers);
    expect(state).toEqual(before);
  });

  it("rejects invalid guardrail settings and persisted state", () => {
    expect(() => evaluateScalingGuardrails([], { ...config, maxScaleUpWorkersPerDecision: 0 })).toThrow(/configuration/);
    expect(() => evaluateScalingGuardrails([], config, { ...emptyState, consecutiveScaleUpSignals: -1 })).toThrow(/state/);
  });
});
