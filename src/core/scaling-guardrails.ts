import {
  evaluatePredictiveScaling,
  type PredictiveScalingConfig,
  type QueueDemandSample,
  type PredictiveScalingResult
} from "./predictive-queue-scaling.js";

export interface ScalingGuardrailState {
  /** Timestamp of the last queue sample counted toward a scale-up signal. */
  lastEvaluatedSampleAt: number | null;
  consecutiveScaleUpSignals: number;
  /** Timestamp when an operator last applied a scale-up. */
  lastScaleUpAt: number | null;
}

export interface ScalingGuardrailConfig extends PredictiveScalingConfig {
  now: number;
  cooldownMs: number;
  minScaleUpIntervalMs: number;
  maxScaleUpWorkersPerDecision: number;
  requiredConsecutiveSignals: number;
}

export interface ScalingGuardrailResult {
  decision: "hold" | "scale-up";
  recommendedWorkers: number;
  additionalWorkers: number;
  consecutiveScaleUpSignals: number;
  cooldownRemainingMs: number;
  reason: string;
  forecast: PredictiveScalingResult;
  nextState: ScalingGuardrailState;
}

const INITIAL_STATE: ScalingGuardrailState = {
  lastEvaluatedSampleAt: null,
  consecutiveScaleUpSignals: 0,
  lastScaleUpAt: null
};

/**
 * Applies cooldown, fresh-sample hysteresis, and per-decision growth limits
 * to the predictive scaling evaluator. State must be persisted by the caller.
 * This function is advisory and never applies a scaling action.
 */
export function evaluateScalingGuardrails(
  samples: readonly QueueDemandSample[],
  config: ScalingGuardrailConfig,
  state: ScalingGuardrailState = INITIAL_STATE
): ScalingGuardrailResult {
  validateGuardrails(config, state);
  const forecast = evaluatePredictiveScaling(samples, config);
  const latestSampleAt = samples.at(-1)?.timestamp ?? null;
  const nextState: ScalingGuardrailState = { ...state };
  const isFreshSample = latestSampleAt !== null && latestSampleAt !== state.lastEvaluatedSampleAt;

  if (forecast.recommendation !== "scale-up") {
    nextState.consecutiveScaleUpSignals = 0;
    if (isFreshSample) nextState.lastEvaluatedSampleAt = latestSampleAt;
    return hold(forecast, nextState, "Queue forecast does not currently justify scaling up.");
  }

  if (!isFreshSample) {
    return hold(forecast, nextState, "Waiting for a new queue sample; the same observation cannot satisfy the confirmation requirement.");
  }

  nextState.lastEvaluatedSampleAt = latestSampleAt;
  nextState.consecutiveScaleUpSignals += 1;
  if (nextState.consecutiveScaleUpSignals < config.requiredConsecutiveSignals) {
    return hold(
      forecast,
      nextState,
      `Scale-up signal confirmed ${nextState.consecutiveScaleUpSignals}/${config.requiredConsecutiveSignals} times; waiting for another fresh sample.`
    );
  }

  const elapsedSinceScaleUp = state.lastScaleUpAt === null ? Number.POSITIVE_INFINITY : config.now - state.lastScaleUpAt;
  const cooldownRemainingMs = Math.max(
    0,
    config.cooldownMs - elapsedSinceScaleUp,
    config.minScaleUpIntervalMs - elapsedSinceScaleUp
  );
  if (cooldownRemainingMs > 0) {
    return {
      ...hold(forecast, nextState, "Scale-up is temporarily blocked by the cooldown or minimum scale-up interval."),
      cooldownRemainingMs
    };
  }

  const additionalWorkers = Math.min(
    forecast.additionalWorkers,
    config.maxScaleUpWorkersPerDecision
  );
  const recommendedWorkers = config.currentWorkers + additionalWorkers;
  return {
    decision: additionalWorkers > 0 ? "scale-up" : "hold",
    recommendedWorkers,
    additionalWorkers,
    consecutiveScaleUpSignals: nextState.consecutiveScaleUpSignals,
    cooldownRemainingMs: 0,
    reason: additionalWorkers > 0
      ? `Confirmed demand trend; recommend adding ${additionalWorkers} worker(s) now, capped per decision.`
      : "No additional capacity is required.",
    forecast,
    nextState
  };
}

function hold(
  forecast: PredictiveScalingResult,
  nextState: ScalingGuardrailState,
  reason: string
): ScalingGuardrailResult {
  return {
    decision: "hold",
    recommendedWorkers: forecast.currentWorkers,
    additionalWorkers: 0,
    consecutiveScaleUpSignals: nextState.consecutiveScaleUpSignals,
    cooldownRemainingMs: 0,
    reason,
    forecast,
    nextState
  };
}

function validateGuardrails(config: ScalingGuardrailConfig, state: ScalingGuardrailState): void {
  if (!config || !Number.isSafeInteger(config.now) || config.now < 0 ||
      !Number.isSafeInteger(config.cooldownMs) || config.cooldownMs < 0 ||
      !Number.isSafeInteger(config.minScaleUpIntervalMs) || config.minScaleUpIntervalMs < 0 ||
      !Number.isSafeInteger(config.maxScaleUpWorkersPerDecision) || config.maxScaleUpWorkersPerDecision < 1 ||
      !Number.isSafeInteger(config.requiredConsecutiveSignals) || config.requiredConsecutiveSignals < 1) {
    throw new Error("Scaling guardrail configuration is invalid.");
  }
  if (!state || !Number.isSafeInteger(state.consecutiveScaleUpSignals) ||
      state.consecutiveScaleUpSignals < 0 ||
      (state.lastEvaluatedSampleAt !== null &&
        (!Number.isSafeInteger(state.lastEvaluatedSampleAt) || state.lastEvaluatedSampleAt < 0)) ||
      (state.lastScaleUpAt !== null &&
        (!Number.isSafeInteger(state.lastScaleUpAt) || state.lastScaleUpAt < 0 || state.lastScaleUpAt > config.now))) {
    throw new Error("Scaling guardrail state is invalid.");
  }
}
