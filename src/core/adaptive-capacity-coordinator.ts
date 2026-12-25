import {
  evaluateAdaptiveCapacity,
  INITIAL_ADAPTIVE_CAPACITY_STATE,
  type AdaptiveCapacityConfig,
  type AdaptiveCapacityResult,
  type AdaptiveCapacityState
} from "./adaptive-capacity.js";
import {
  AdaptiveCapacityRevisionConflictError,
  type AdaptiveCapacityStateStore
} from "./adaptive-capacity-state-store.js";
import type { QueueDemandSample } from "./predictive-queue-scaling.js";

export interface AdaptiveCapacityCoordinatorOptions {
  store: AdaptiveCapacityStateStore;
  scopeId: string;
  maxConflictRetries?: number;
  now?: () => number;
}

export interface PersistedAdaptiveCapacityResult {
  evaluation: AdaptiveCapacityResult;
  revision: number;
  updatedAt: number;
  conflictRetries: number;
}

/**
 * Loads guardrail history, evaluates one snapshot batch, and commits the next
 * state revision. Concurrent writers are retried against the newest state.
 * This coordinator never provisions or shuts down workers.
 */
export class AdaptiveCapacityCoordinator {
  private readonly maxConflictRetries: number;
  private readonly now: () => number;

  constructor(private readonly options: AdaptiveCapacityCoordinatorOptions) {
    if (!options || !options.store || typeof options.store.get !== "function" ||
        typeof options.store.save !== "function" || typeof options.scopeId !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(options.scopeId)) {
      throw new Error("Adaptive capacity coordinator requires a valid store and scope ID.");
    }
    this.maxConflictRetries = options.maxConflictRetries ?? 3;
    this.now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.maxConflictRetries) || this.maxConflictRetries < 0 ||
        this.maxConflictRetries > 10 || typeof this.now !== "function") {
      throw new Error("Adaptive capacity coordinator retry configuration is invalid.");
    }
  }

  async evaluateAndPersist(
    samples: readonly QueueDemandSample[],
    config: AdaptiveCapacityConfig
  ): Promise<PersistedAdaptiveCapacityResult> {
    for (let attempt = 0; attempt <= this.maxConflictRetries; attempt += 1) {
      const stored = await this.options.store.get(this.options.scopeId);
      const state: AdaptiveCapacityState = stored?.state ?? structuredClone(INITIAL_ADAPTIVE_CAPACITY_STATE);
      const evaluation = evaluateAdaptiveCapacity(samples, config, state);
      const revision = (stored?.revision ?? -1) + 1;
      const updatedAt = this.now();
      if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
        throw new Error("Adaptive capacity coordinator clock returned an invalid timestamp.");
      }
      try {
        await this.options.store.save({
          scopeId: this.options.scopeId, state: evaluation.nextState, revision, updatedAt
        }, stored?.revision ?? -1);
        return { evaluation, revision, updatedAt, conflictRetries: attempt };
      } catch (error) {
        if (!(error instanceof AdaptiveCapacityRevisionConflictError) || attempt === this.maxConflictRetries) {
          throw error;
        }
      }
    }
    throw new Error("Adaptive capacity coordinator exhausted its revision retries.");
  }
}
