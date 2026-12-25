import { evaluateScalingGuardrails, type ScalingGuardrailConfig, type ScalingGuardrailState } from "./scaling-guardrails.js";
import { evaluateScaleDownGuardrails, type ScaleDownGuardrailConfig, type ScaleDownGuardrailState } from "./scale-down-guardrails.js";
import type { QueueDemandSample } from "./predictive-queue-scaling.js";

export interface AdaptiveCapacityState {
  scaleUp: ScalingGuardrailState;
  scaleDown: ScaleDownGuardrailState;
}
export interface AdaptiveCapacityConfig {
  scaleUp: ScalingGuardrailConfig;
  scaleDown: ScaleDownGuardrailConfig;
}
export interface AdaptiveCapacityResult {
  decision: "hold" | "scale-up" | "scale-down";
  currentWorkers: number;
  recommendedWorkers: number;
  changeBy: number;
  reason: string;
  nextState: AdaptiveCapacityState;
  scaleUp: ReturnType<typeof evaluateScalingGuardrails>;
  scaleDown: ReturnType<typeof evaluateScaleDownGuardrails>;
}
export const INITIAL_ADAPTIVE_CAPACITY_STATE: AdaptiveCapacityState = {
  scaleUp: { lastEvaluatedSampleAt: null, consecutiveScaleUpSignals: 0, lastScaleUpAt: null },
  scaleDown: { lastEvaluatedSampleAt: null, lowLoadSince: null, consecutiveLowLoadSignals: 0, lastScaleDownAt: null }
};

/**
 * Coordinates advisory scale-up and scale-down policies into one capacity decision.
 * Scale-up always wins if its guarded recommendation is actionable. This planner
 * never provisions, drains, or terminates workers; callers persist nextState and
 * execute approved changes through the worker lifecycle.
 */
export function evaluateAdaptiveCapacity(
  samples: readonly QueueDemandSample[],
  config: AdaptiveCapacityConfig,
  state: AdaptiveCapacityState = INITIAL_ADAPTIVE_CAPACITY_STATE
): AdaptiveCapacityResult {
  if (!config || !config.scaleUp || !config.scaleDown ||
      config.scaleUp.currentWorkers !== config.scaleDown.currentWorkers ||
      config.scaleUp.minWorkers !== config.scaleDown.minWorkers ||
      config.scaleUp.maxWorkers < config.scaleDown.minWorkers ||
      config.scaleDown.minWorkers > config.scaleUp.maxWorkers) {
    throw new Error("Adaptive capacity policies must share a consistent current and minimum worker floor.");
  }
  if (!state || !state.scaleUp || !state.scaleDown) {
    throw new Error("Adaptive capacity state must include both policy states.");
  }
  const up = evaluateScalingGuardrails(samples, config.scaleUp, state.scaleUp);
  const down = evaluateScaleDownGuardrails(samples, config.scaleDown, state.scaleDown);
  const currentWorkers = config.scaleUp.currentWorkers;

  if (up.decision === "scale-up") {
    return {
      decision: "scale-up", currentWorkers, recommendedWorkers: up.recommendedWorkers,
      changeBy: up.additionalWorkers, reason: up.reason,
      nextState: { scaleUp: up.nextState, scaleDown: state.scaleDown }, scaleUp: up, scaleDown: down
    };
  }
  if (down.decision === "scale-down") {
    return {
      decision: "scale-down", currentWorkers, recommendedWorkers: down.recommendedWorkers,
      changeBy: -down.removeWorkers, reason: down.reason,
      nextState: { scaleUp: up.nextState, scaleDown: down.nextState }, scaleUp: up, scaleDown: down
    };
  }
  return {
    decision: "hold", currentWorkers, recommendedWorkers: currentWorkers, changeBy: 0,
    reason: up.reason !== "Queue forecast does not currently justify scaling up." ? up.reason : down.reason,
    nextState: { scaleUp: up.nextState, scaleDown: down.nextState }, scaleUp: up, scaleDown: down
  };
}
