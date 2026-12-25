export interface QueueDemandSample {
  /** Unix timestamp in milliseconds. */
  timestamp: number;
  queuedJobs: number;
}

export interface PredictiveScalingConfig {
  currentWorkers: number;
  minWorkers: number;
  maxWorkers: number;
  /** Measured sustainable jobs completed per worker per minute. */
  jobsPerWorkerPerMinute: number;
  /** Forecast horizon, in minutes. */
  forecastHorizonMinutes: number;
  /** Desired time to drain the forecast backlog, in minutes. */
  targetDrainMinutes: number;
}

export interface PredictiveScalingResult {
  recommendation: "hold" | "scale-up";
  currentWorkers: number;
  recommendedWorkers: number;
  additionalWorkers: number;
  observedQueueGrowthPerMinute: number;
  forecastQueuedJobs: number;
  confidence: "insufficient-data" | "low" | "medium" | "high";
  reason: string;
}

/**
 * Forecasts net queue growth with a least-squares trend over recent snapshots.
 * This is advisory only: it never provisions infrastructure or changes worker state.
 */
export function evaluatePredictiveScaling(
  samples: readonly QueueDemandSample[],
  config: PredictiveScalingConfig
): PredictiveScalingResult {
  validateConfig(config);
  if (!Array.isArray(samples) || samples.length > 120) {
    throw new Error("Predictive scaling requires between zero and 120 queue samples.");
  }
  const ordered = samples.map((sample) => {
    if (!sample || !Number.isSafeInteger(sample.timestamp) || sample.timestamp < 0 ||
        !Number.isSafeInteger(sample.queuedJobs) || sample.queuedJobs < 0) {
      throw new Error("Queue demand samples must contain valid timestamps and non-negative queue depths.");
    }
    return { ...sample };
  });
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.timestamp <= ordered[index - 1]!.timestamp) {
      throw new Error("Queue demand samples must be strictly chronological with unique timestamps.");
    }
  }

  const latest = ordered.at(-1)?.queuedJobs ?? 0;
  if (ordered.length < 3) {
    return {
      recommendation: "hold",
      currentWorkers: config.currentWorkers,
      recommendedWorkers: config.currentWorkers,
      additionalWorkers: 0,
      observedQueueGrowthPerMinute: 0,
      forecastQueuedJobs: latest,
      confidence: "insufficient-data",
      reason: "At least three queue samples are required before making a predictive scaling recommendation."
    };
  }

  // Center timestamps around the latest sample to keep regression numerically stable.
  const origin = ordered[0]!.timestamp;
  const points = ordered.map((sample) => ({
    x: (sample.timestamp - origin) / 60_000,
    y: sample.queuedJobs
  }));
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
  const denominator = points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0);
  const growth = denominator === 0 ? 0 :
    points.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0) / denominator;
  const latestX = points.at(-1)!.x;
  const forecast = Math.max(0, Math.ceil(latest + growth * config.forecastHorizonMinutes));
  const requiredRate = Math.max(0, growth + forecast / config.targetDrainMinutes);
  const rawTarget = Math.ceil(requiredRate / config.jobsPerWorkerPerMinute);
  const boundedTarget = Math.min(config.maxWorkers, Math.max(config.minWorkers, rawTarget));
  const recommendedWorkers = Math.max(config.currentWorkers, boundedTarget);
  const spanMinutes = points.at(-1)!.x - points[0]!.x;
  const confidence = ordered.length >= 8 && spanMinutes >= 10 ? "high" :
    ordered.length >= 5 && spanMinutes >= 5 ? "medium" : "low";
  const additionalWorkers = Math.max(0, recommendedWorkers - config.currentWorkers);

  return {
    recommendation: additionalWorkers > 0 ? "scale-up" : "hold",
    currentWorkers: config.currentWorkers,
    recommendedWorkers,
    additionalWorkers,
    observedQueueGrowthPerMinute: Number(growth.toFixed(3)),
    forecastQueuedJobs: forecast,
    confidence,
    reason: additionalWorkers > 0
      ? `Queue trend forecasts ${forecast} queued jobs; add up to ${additionalWorkers} workers within the configured capacity limit.`
      : "The forecast does not justify increasing worker capacity beyond the current level."
  };
}

function validateConfig(config: PredictiveScalingConfig): void {
  if (!config || !Number.isSafeInteger(config.currentWorkers) || config.currentWorkers < 0 ||
      !Number.isSafeInteger(config.minWorkers) || config.minWorkers < 0 ||
      !Number.isSafeInteger(config.maxWorkers) || config.maxWorkers < config.minWorkers ||
      config.currentWorkers > config.maxWorkers ||
      !Number.isFinite(config.jobsPerWorkerPerMinute) || config.jobsPerWorkerPerMinute <= 0 ||
      !Number.isFinite(config.forecastHorizonMinutes) || config.forecastHorizonMinutes <= 0 ||
      !Number.isFinite(config.targetDrainMinutes) || config.targetDrainMinutes <= 0) {
    throw new Error("Predictive scaling configuration is invalid.");
  }
}
