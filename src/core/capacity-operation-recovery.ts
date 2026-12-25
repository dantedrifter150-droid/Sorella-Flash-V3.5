import type { CapacityOperationRecord } from "./capacity-operation-store.js";
import type { ProvisionedWorkerRecord } from "./worker-provisioning.js";

export type CapacityRecoveryDecision =
  | "start-planned-operation"
  | "mark-applied"
  | "continue-termination"
  | "manual-reconciliation";

export interface CapacityRecoveryAssessment {
  operationId: string;
  decision: CapacityRecoveryDecision;
  observedWorkers: number;
  reason: string;
}

/**
 * Produces a conservative, side-effect-free recovery assessment from a
 * durable operation and fresh provider inventory. It never calls a provider.
 */
export function assessCapacityOperationRecovery(
  operation: CapacityOperationRecord,
  inventory: readonly ProvisionedWorkerRecord[]
): CapacityRecoveryAssessment {
  validateOperation(operation);
  validateInventory(inventory);

  const ids = new Set(inventory.map((worker) => worker.workerId));
  const desiredDelta = operation.desiredWorkers - operation.previousWorkers;
  const changed = operation.changedWorkerIds;

  if (operation.phase === "planned") {
    if (inventory.length === operation.previousWorkers && changed.length === 0) {
      return assessment(operation, "start-planned-operation", inventory.length,
        "Inventory still matches the recorded baseline; no changed workers were journaled.");
    }
    return assessment(operation, "manual-reconciliation", inventory.length,
      "A planned operation has unexpected inventory changes; verify the provider before proceeding.");
  }

  if (operation.phase === "provisioning") {
    const expectedCreated = desiredDelta;
    if (expectedCreated > 0 && changed.length === expectedCreated &&
        changed.every((id) => ids.has(id)) && inventory.length === operation.desiredWorkers) {
      return assessment(operation, "mark-applied", inventory.length,
        "Every journaled new worker is present and the observed fleet matches the target.");
    }
    return assessment(operation, "manual-reconciliation", inventory.length,
      "Provisioning outcome is ambiguous; do not replay without provider idempotency and inventory reconciliation.");
  }

  if (operation.phase === "draining") {
    const selected = new Map(inventory.map((worker) => [worker.workerId, worker]));
    const allSafelyDrained = desiredDelta < 0 &&
      changed.length === Math.abs(desiredDelta) &&
      inventory.length === operation.previousWorkers &&
      changed.every((id) => {
        const worker = selected.get(id);
        return worker?.availability === "draining" && worker.activeJobs === 0;
      });
    if (allSafelyDrained) {
      return assessment(operation, "continue-termination", inventory.length,
        "All journaled workers are confirmed draining with zero active jobs; termination may proceed using its stable idempotency key.");
    }
    return assessment(operation, "manual-reconciliation", inventory.length,
      "Drain state is incomplete or inconsistent; do not terminate any worker.");
  }

  if (operation.phase === "terminating") {
    if (desiredDelta < 0 && changed.length === Math.abs(desiredDelta) &&
        changed.every((id) => !ids.has(id)) && inventory.length === operation.desiredWorkers) {
      return assessment(operation, "mark-applied", inventory.length,
        "All journaled workers are absent and the observed fleet matches the target.");
    }
    return assessment(operation, "manual-reconciliation", inventory.length,
      "Termination outcome is ambiguous; verify provider inventory before any retry.");
  }

  return assessment(operation, "manual-reconciliation", inventory.length,
    "This operation requires explicit reconciliation; no infrastructure action is authorized.");
}

function assessment(
  operation: CapacityOperationRecord,
  decision: CapacityRecoveryDecision,
  observedWorkers: number,
  reason: string
): CapacityRecoveryAssessment {
  return { operationId: operation.operationId, decision, observedWorkers, reason };
}

function validateOperation(operation: CapacityOperationRecord): void {
  if (!operation || !operation.scopeId || !operation.operationId ||
      !Number.isSafeInteger(operation.desiredWorkers) || operation.desiredWorkers < 0 ||
      !Number.isSafeInteger(operation.previousWorkers) || operation.previousWorkers < 0 ||
      !Array.isArray(operation.changedWorkerIds) ||
      operation.changedWorkerIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(operation.changedWorkerIds).size !== operation.changedWorkerIds.length ||
      !["planned", "provisioning", "draining", "terminating", "applied", "needs-reconciliation", "failed"].includes(operation.phase)) {
    throw new Error("Capacity recovery operation is invalid.");
  }
}

function validateInventory(inventory: readonly ProvisionedWorkerRecord[]): void {
  if (!Array.isArray(inventory)) throw new Error("Capacity recovery inventory must be an array.");
  const ids = new Set<string>();
  for (const worker of inventory) {
    if (!worker || typeof worker.workerId !== "string" || !worker.workerId.trim() ||
        ids.has(worker.workerId) ||
        !["online", "draining", "offline"].includes(worker.availability) ||
        !Number.isSafeInteger(worker.activeJobs) || worker.activeJobs < 0) {
      throw new Error("Capacity recovery inventory is malformed or contains duplicate workers.");
    }
    ids.add(worker.workerId);
  }
}
