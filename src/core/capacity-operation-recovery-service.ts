import {
  CapacityOperationRevisionConflictError,
  type CapacityOperationRecord,
  type CapacityOperationStore
} from "./capacity-operation-store.js";
import {
  assessCapacityOperationRecovery,
  type CapacityRecoveryAssessment
} from "./capacity-operation-recovery.js";
import type { WorkerCapacityLock } from "./worker-capacity-lock.js";
import type { WorkerProvisioningProvider } from "./worker-provisioning.js";

export type CapacityRecoveryResult =
  | { operationId: string; status: "marked-applied"; assessment: CapacityRecoveryAssessment; record: CapacityOperationRecord }
  | { operationId: string; status: "marked-for-review"; assessment: CapacityRecoveryAssessment; record: CapacityOperationRecord }
  | { operationId: string; status: "action-required"; assessment: CapacityRecoveryAssessment }
  | { operationId: string; status: "already-needs-review"; assessment: CapacityRecoveryAssessment }
  | { operationId: string; status: "revision-conflict"; assessment: CapacityRecoveryAssessment };

export interface CapacityOperationRecoveryServiceOptions {
  scopeId: string;
  store: CapacityOperationStore;
  provider: WorkerProvisioningProvider;
  lock: WorkerCapacityLock;
}

/**
 * Reconciles journal records against one fresh fleet snapshot while holding
 * the same per-scope lock used by capacity mutations. It only commits verified
 * completion or a manual-review marker; it never invokes lifecycle mutations.
 */
export class CapacityOperationRecoveryService {
  private readonly scopeId: string;
  private readonly store: CapacityOperationStore;
  private readonly provider: WorkerProvisioningProvider;
  private readonly lock: WorkerCapacityLock;

  constructor(options: CapacityOperationRecoveryServiceOptions) {
    if (!options || typeof options.scopeId !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(options.scopeId) ||
        !options.store || typeof options.store.listNonTerminal !== "function" ||
        typeof options.store.transition !== "function" ||
        !options.provider || typeof options.provider.listWorkers !== "function" ||
        !options.lock || typeof options.lock.runExclusive !== "function") {
      throw new Error("Capacity recovery service requires a valid scope, store, provider, and lock.");
    }
    this.scopeId = options.scopeId;
    this.store = options.store;
    this.provider = options.provider;
    this.lock = options.lock;
  }

  async recover(limit = 100): Promise<CapacityRecoveryResult[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Capacity recovery limit must be an integer from 1 to 500.");
    }
    return this.lock.runExclusive(this.scopeId, async () => {
      const operations = await this.store.listNonTerminal(this.scopeId, limit);
      if (operations.length === 0) return [];
      // Reconcile only the oldest operation per pass. Later operations may
      // depend on its outcome, so one fleet snapshot must never be applied to
      // multiple journal records as though they were independent mutations.
      const operation = operations[0];
      if (!operation) return [];
      const inventory = await this.provider.listWorkers();
      const assessment = assessCapacityOperationRecovery(operation, inventory);
      if (assessment.decision === "mark-applied") {
        return [await this.markApplied(operation, assessment)];
      }
      if (assessment.decision === "manual-reconciliation") {
        return [await this.markForReview(operation, assessment)];
      }
      return [{ operationId: operation.operationId, status: "action-required", assessment }];
    });
  }

  private async markApplied(
    operation: CapacityOperationRecord,
    assessment: CapacityRecoveryAssessment
  ): Promise<CapacityRecoveryResult> {
    try {
      const record = await this.store.transition(this.scopeId, operation.operationId, operation.revision, {
        phase: "applied", changedWorkerIds: [...operation.changedWorkerIds], lastError: null
      });
      return { operationId: operation.operationId, status: "marked-applied", assessment, record };
    } catch (error) {
      if (error instanceof CapacityOperationRevisionConflictError) {
        return { operationId: operation.operationId, status: "revision-conflict", assessment };
      }
      throw error;
    }
  }

  private async markForReview(
    operation: CapacityOperationRecord,
    assessment: CapacityRecoveryAssessment
  ): Promise<CapacityRecoveryResult> {
    if (operation.phase === "needs-reconciliation") {
      return { operationId: operation.operationId, status: "already-needs-review", assessment };
    }
    try {
      const record = await this.store.transition(this.scopeId, operation.operationId, operation.revision, {
        phase: "needs-reconciliation", changedWorkerIds: [...operation.changedWorkerIds],
        lastError: assessment.reason.slice(0, 2000)
      });
      return { operationId: operation.operationId, status: "marked-for-review", assessment, record };
    } catch (error) {
      if (error instanceof CapacityOperationRevisionConflictError) {
        return { operationId: operation.operationId, status: "revision-conflict", assessment };
      }
      throw error;
    }
  }
}
