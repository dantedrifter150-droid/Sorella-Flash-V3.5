import {
  CapacityOperationRevisionConflictError,
  type CapacityOperationRecord,
  type CapacityOperationStore
} from "./capacity-operation-store.js";
import type { WorkerCapacityLock } from "./worker-capacity-lock.js";
import type { ProvisionedWorkerRecord, WorkerProvisioningProvider } from "./worker-provisioning.js";

export type CapacityOperatorResolution = "applied" | "failed";

export interface CapacityOperatorReconciliationRequest {
  operationId: string;
  expectedRevision: number;
  outcome: CapacityOperatorResolution;
  evidence: string;
}

export interface CapacityOperatorReconciliationResult {
  status: "resolved";
  outcome: CapacityOperatorResolution;
  record: CapacityOperationRecord;
  observedWorkers: number;
}

/**
 * Closes a manual-review journal record only after a fresh provider snapshot
 * proves the operator's declared outcome. This service never mutates workers.
 */
export class CapacityOperationOperatorReconciliationService {
  constructor(
    private readonly options: {
      scopeId: string;
      store: CapacityOperationStore;
      provider: WorkerProvisioningProvider;
      lock: WorkerCapacityLock;
    }
  ) {
    const { scopeId, store, provider, lock } = options ?? {};
    if (typeof scopeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(scopeId) ||
        !store || typeof store.get !== "function" || typeof store.transition !== "function" ||
        !provider || typeof provider.listWorkers !== "function" ||
        !lock || typeof lock.runExclusive !== "function") {
      throw new Error("Operator reconciliation requires a valid scope, store, provider, and lock.");
    }
  }

  async resolve(request: CapacityOperatorReconciliationRequest): Promise<CapacityOperatorReconciliationResult> {
    validateRequest(request);
    const { scopeId, store, provider, lock } = this.options;
    return lock.runExclusive(scopeId, async () => {
      const current = await store.get(scopeId, request.operationId);
      if (!current || current.phase !== "needs-reconciliation") {
        throw new Error("Only an existing operation in needs-reconciliation can be resolved.");
      }
      if (current.revision !== request.expectedRevision) {
        throw new CapacityOperationRevisionConflictError();
      }
      const inventory = await provider.listWorkers();
      validateInventory(inventory);
      assertOutcomeSupported(current, inventory, request.outcome);

      const record = await store.transition(scopeId, current.operationId, current.revision, {
        phase: request.outcome,
        changedWorkerIds: [...current.changedWorkerIds],
        lastError: ("Operator " + request.outcome + ": " + request.evidence.trim()).slice(0, 2000)
      });
      return {
        status: "resolved", outcome: request.outcome, record,
        observedWorkers: inventory.length
      };
    });
  }
}

function validateRequest(request: CapacityOperatorReconciliationRequest): void {
  if (!request || typeof request.operationId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(request.operationId) ||
      !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0 ||
      !["applied", "failed"].includes(request.outcome) ||
      typeof request.evidence !== "string" || request.evidence.trim().length < 10 ||
      request.evidence.trim().length > 1800) {
    throw new Error("Operator reconciliation request is invalid; provide a revision, outcome, and 10–1800 characters of evidence.");
  }
}

function validateInventory(inventory: readonly ProvisionedWorkerRecord[]): void {
  if (!Array.isArray(inventory)) throw new Error("Provider inventory must be an array.");
  const ids = new Set<string>();
  for (const worker of inventory) {
    if (!worker || typeof worker.workerId !== "string" || !worker.workerId.trim() ||
        ids.has(worker.workerId) ||
        !["online", "draining", "offline"].includes(worker.availability) ||
        !Number.isSafeInteger(worker.activeJobs) || worker.activeJobs < 0) {
      throw new Error("Provider inventory is malformed or contains duplicate workers.");
    }
    ids.add(worker.workerId);
  }
}

function assertOutcomeSupported(
  operation: CapacityOperationRecord,
  inventory: readonly ProvisionedWorkerRecord[],
  outcome: CapacityOperatorResolution
): void {
  const ids = new Map(inventory.map((worker) => [worker.workerId, worker]));
  const delta = operation.desiredWorkers - operation.previousWorkers;
  const changed = operation.changedWorkerIds;

  if (outcome === "applied") {
    const verified = delta > 0
      ? changed.length === delta && changed.every((id) => ids.has(id)) &&
        inventory.length === operation.desiredWorkers
      : delta < 0
        ? changed.length === Math.abs(delta) && changed.every((id) => !ids.has(id)) &&
          inventory.length === operation.desiredWorkers
        : false;
    if (!verified) {
      throw new Error("Cannot mark applied: fresh inventory does not prove every journaled change and the desired fleet size.");
    }
    return;
  }

  const restoredBaseline = inventory.length === operation.previousWorkers &&
    (delta > 0
      ? changed.length === delta && changed.every((id) => !ids.has(id))
      : delta < 0
        ? changed.length === Math.abs(delta) &&
          changed.every((id) => ids.get(id)?.availability === "online")
        : false);
  if (!restoredBaseline) {
    throw new Error("Cannot mark failed: fresh inventory does not prove the original fleet was fully restored.");
  }
}
