import type { QueueDemandSample } from "./predictive-queue-scaling.js";

export interface ScaleDownGuardrailState {
  lastEvaluatedSampleAt: number | null;
  lowLoadSince: number | null;
  consecutiveLowLoadSignals: number;
  lastScaleDownAt: number | null;
}

export interface ScaleDownGuardrailConfig {
  currentWorkers: number;
  minWorkers: number;
  now: number;
  lowQueueThreshold: number;
  idleWorkers: number;
  activeJobs: number;
  requiredConsecutiveSignals: number;
  minLowLoadDurationMs: number;
  cooldownMs: number;
  minScaleDownIntervalMs: number;
  maxScaleDownWorkersPerDecision: number;
}

export interface ScaleDownGuardrailResult {
  decision: "hold" | "scale-down";
  recommendedWorkers: number;
  removeWorkers: number;
  consecutiveLowLoadSignals: number;
  lowLoadDurationMs: number;
  cooldownRemainingMs: number;
  reason: string;
  nextState: ScaleDownGuardrailState;
}

const INITIAL_STATE: ScaleDownGuardrailState = {
  lastEvaluatedSampleAt: null,
  lowLoadSince: null,
  consecutiveLowLoadSignals: 0,
  lastScaleDownAt: null
};

/**
 * Produces conservative scale-down advice only. It never terminates workers.
 * The caller must persist nextState and apply recommendations through its
 * normal drain/lease lifecycle so active jobs are never interrupted.
 */
export function evaluateScaleDownGuardrails(
  samples: readonly QueueDemandSample[],
  config: ScaleDownGuardrailConfig,
  state: ScaleDownGuardrailState = INITIAL_STATE
): ScaleDownGuardrailResult {
  validate(config, state);
  if (!Array.isArray(samples) || samples.length > 120) {
    throw new Error("Scale-down evaluation accepts at most 120 queue samples.");
  }
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (!Number.isSafeInteger(sample.timestamp) || sample.timestamp < 0 ||
        !Number.isSafeInteger(sample.queuedJobs) || sample.queuedJobs < 0 ||
        (index > 0 && sample.timestamp <= samples[index - 1]!.timestamp)) {
      throw new Error("Queue samples must be valid and strictly chronological.");
    }
  }

  const nextState = { ...state };
  const latest = samples.at(-1);
  const fresh = latest !== undefined && latest.timestamp !== state.lastEvaluatedSampleAt;
  const lowLoad = latest !== undefined && latest.queuedJobs <= config.lowQueueThreshold;

  if (!lowLoad) {
    nextState.lowLoadSince = null;
    nextState.consecutiveLowLoadSignals = 0;
    if (fresh && latest) nextState.lastEvaluatedSampleAt = latest.timestamp;
    return hold(config, nextState, "Queue demand is above the low-load threshold; retain capacity.");
  }
  if (!fresh) {
    return hold(config, nextState, "Waiting for a fresh queue sample; repeated observations cannot advance scale-down confirmation.");
  }

  nextState.lastEvaluatedSampleAt = latest.timestamp;
  const lowLoadSince = nextState.lowLoadSince ?? latest.timestamp;
  nextState.lowLoadSince = lowLoadSince;
  nextState.consecutiveLowLoadSignals += 1;

  if (nextState.consecutiveLowLoadSignals < config.requiredConsecutiveSignals) {
    return hold(config, nextState, "Low demand has not persisted for enough distinct samples.");
  }
  const lowLoadDurationMs = Math.max(0, config.now - lowLoadSince);
  if (lowLoadDurationMs < config.minLowLoadDurationMs) {
    return hold(config, nextState, "Low demand has not persisted for the required minimum duration.");
  }
  if (config.activeJobs > 0 || config.idleWorkers < 1) {
    return hold(config, nextState, "Scale-down is blocked while jobs are active or no idle worker is available.");
  }

  const elapsed = state.lastScaleDownAt === null
    ? Number.POSITIVE_INFINITY
    : config.now - state.lastScaleDownAt;
  const cooldownRemainingMs = Math.max(
    0,
    config.cooldownMs - elapsed,
    config.minScaleDownIntervalMs - elapsed
  );
  if (cooldownRemainingMs > 0) {
    return {
      ...hold(config, nextState, "Scale-down is temporarily blocked by cooldown or minimum interval."),
      lowLoadDurationMs,
      cooldownRemainingMs
    };
  }

  const removable = Math.max(0, config.currentWorkers - config.minWorkers);
  const removeWorkers = Math.min(
    removable,
    config.idleWorkers,
    config.maxScaleDownWorkersPerDecision
  );
  return {
    decision: removeWorkers > 0 ? "scale-down" : "hold",
    recommendedWorkers: config.currentWorkers - removeWorkers,
    removeWorkers,
    consecutiveLowLoadSignals: nextState.consecutiveLowLoadSignals,
    lowLoadDurationMs,
    cooldownRemainingMs: 0,
    reason: removeWorkers > 0
      ? `Sustained low demand; recommend draining ${removeWorkers} idle worker(s), within configured limits.`
      : "Minimum worker capacity is already reached.",
    nextState
  };
}

function hold(
  config: ScaleDownGuardrailConfig,
  nextState: ScaleDownGuardrailState,
  reason: string
): ScaleDownGuardrailResult {
  return {
    decision: "hold",
    recommendedWorkers: config.currentWorkers,
    removeWorkers: 0,
    consecutiveLowLoadSignals: nextState.consecutiveLowLoadSignals,
    lowLoadDurationMs: nextState.lowLoadSince === null ? 0 : Math.max(0, config.now - nextState.lowLoadSince),
    cooldownRemainingMs: 0,
    reason,
    nextState
  };
}

function validate(config: ScaleDownGuardrailConfig, state: ScaleDownGuardrailState): void {
  const nonNegative = [
    config?.currentWorkers, config?.minWorkers, config?.now,
    config?.lowQueueThreshold, config?.idleWorkers, config?.activeJobs,
    config?.minLowLoadDurationMs, config?.cooldownMs, config?.minScaleDownIntervalMs
  ];
  if (!config || nonNegative.some((value) => !Number.isSafeInteger(value) || value! < 0) ||
      config.minWorkers > config.currentWorkers ||
      !Number.isSafeInteger(config.requiredConsecutiveSignals) || config.requiredConsecutiveSignals < 1 ||
      !Number.isSafeInteger(config.maxScaleDownWorkersPerDecision) || config.maxScaleDownWorkersPerDecision < 1 ||
      config.idleWorkers > config.currentWorkers) {
    throw new Error("Scale-down guardrail configuration is invalid.");
  }
  if (!state || !Number.isSafeInteger(state.consecutiveLowLoadSignals) || state.consecutiveLowLoadSignals < 0 ||
      (state.lastEvaluatedSampleAt !== null && (!Number.isSafeInteger(state.lastEvaluatedSampleAt) || state.lastEvaluatedSampleAt < 0)) ||
      (state.lowLoadSince !== null && (!Number.isSafeInteger(state.lowLoadSince) || state.lowLoadSince < 0 || state.lowLoadSince > config.now)) ||
      (state.lastScaleDownAt !== null && (!Number.isSafeInteger(state.lastScaleDownAt) || state.lastScaleDownAt < 0 || state.lastScaleDownAt > config.now))) {
    throw new Error("Scale-down guardrail state is invalid.");
  }
}
