import { describe, expect, it } from "vitest";
import { evaluatePredictiveScaling, type PredictiveScalingConfig, type QueueDemandSample } from "./predictive-queue-scaling.js";

const config: PredictiveScalingConfig = {
  currentWorkers: 2,
  minWorkers: 1,
  maxWorkers: 12,
  jobsPerWorkerPerMinute: 10,
  forecastHorizonMinutes: 5,
  targetDrainMinutes: 5
};
const samples = (depths: number[]): QueueDemandSample[] =>
  depths.map((queuedJobs, index) => ({ timestamp: 1_000_000 + index * 60_000, queuedJobs }));

describe("evaluatePredictiveScaling", () => {
  it("holds when there is not enough history to forecast safely", () => {
    const result = evaluatePredictiveScaling(samples([2, 8]), config);
    expect(result.recommendation).toBe("hold");
    expect(result.confidence).toBe("insufficient-data");
    expect(result.recommendedWorkers).toBe(2);
  });

  it("predicts rising queue demand and recommends bounded additional workers", () => {
    const result = evaluatePredictiveScaling(samples([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]), config);
    expect(result.recommendation).toBe("scale-up");
    expect(result.observedQueueGrowthPerMinute).toBe(10);
    expect(result.forecastQueuedJobs).toBe(160);
    expect(result.additionalWorkers).toBeGreaterThan(0);
    expect(result.recommendedWorkers).toBeLessThanOrEqual(config.maxWorkers);
    expect(result.confidence).toBe("high");
  });

  it("does not recommend scaling down when demand is falling", () => {
    const result = evaluatePredictiveScaling(samples([100, 80, 60, 40]), config);
    expect(result.recommendation).toBe("hold");
    expect(result.recommendedWorkers).toBe(config.currentWorkers);
  });

  it("respects the configured maximum even during a sharp spike", () => {
    const result = evaluatePredictiveScaling(samples([10, 100, 200, 300]), config);
    expect(result.recommendedWorkers).toBe(config.maxWorkers);
  });

  it("does not mutate supplied samples", () => {
    const history = samples([1, 2, 3, 4]);
    const before = structuredClone(history);
    evaluatePredictiveScaling(history, config);
    expect(history).toEqual(before);
  });

  it("rejects invalid configuration, invalid samples, and unordered timestamps", () => {
    expect(() => evaluatePredictiveScaling([], { ...config, maxWorkers: 1 })).toThrow(/configuration/);
    expect(() => evaluatePredictiveScaling([{ timestamp: 1, queuedJobs: -1 }], config)).toThrow(/samples/);
    expect(() => evaluatePredictiveScaling(samples([1, 2, 3]).reverse(), config)).toThrow(/chronological/);
  });
});
