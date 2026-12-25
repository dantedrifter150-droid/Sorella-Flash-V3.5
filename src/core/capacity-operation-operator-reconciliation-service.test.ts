import { describe, expect, it, vi } from "vitest";
import {
  CapacityOperationRevisionConflictError,
  InMemoryCapacityOperationStore,
  type CapacityOperationRecord
} from "./capacity-operation-store.js";
import { CapacityOperationOperatorReconciliationService } from "./capacity-operation-operator-reconciliation-service.js";
import { InMemoryWorkerCapacityLock } from "./worker-capacity-lock.js";
import type { ProvisionedWorkerRecord, WorkerProvisioningProvider } from "./worker-provisioning.js";

const record = (overrides: Partial<CapacityOperationRecord> = {}): CapacityOperationRecord => ({
  scopeId: "fleet-a", operationId: "op-review", phase: "needs-reconciliation",
  desiredWorkers: 2, previousWorkers: 1, changedWorkerIds: ["worker-b"],
  revision: 0, createdAt: 1, updatedAt: 1, lastError: "ambiguous provider response",
  ...overrides
});
const worker = (workerId: string, availability: ProvisionedWorkerRecord["availability"] = "online"): ProvisionedWorkerRecord => ({
  workerId, availability, activeJobs: 0
});
function provider(inventory: ProvisionedWorkerRecord[]): WorkerProvisioningProvider {
  return {
    listWorkers: vi.fn(async () => inventory),
    provision: vi.fn(async () => { throw new Error("operator reconciliation must not provision"); }),
    drain: vi.fn(async () => { throw new Error("operator reconciliation must not drain"); }),
    terminate: vi.fn(async () => { throw new Error("operator reconciliation must not terminate"); })
  };
}
function service(store: InMemoryCapacityOperationStore, fleet: WorkerProvisioningProvider) {
  return new CapacityOperationOperatorReconciliationService({
    scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
  });
}

describe("CapacityOperationOperatorReconciliationService", () => {
  it("marks applied only when fresh inventory proves the target and journaled IDs", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const fleet = provider([worker("worker-a"), worker("worker-b")]);
    const result = await service(store, fleet).resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "applied",
      evidence: "Provider inventory confirms worker-b is online."
    });
    expect(result).toMatchObject({ status: "resolved", outcome: "applied", observedWorkers: 2 });
    expect(result.record).toMatchObject({ phase: "applied", revision: 1 });
    expect(fleet.listWorkers).toHaveBeenCalledTimes(1);
    expect(fleet.provision).not.toHaveBeenCalled();
    expect(fleet.drain).not.toHaveBeenCalled();
    expect(fleet.terminate).not.toHaveBeenCalled();
  });

  it("marks failed only when fresh inventory proves the original baseline is restored", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const fleet = provider([worker("worker-a")]);
    const result = await service(store, fleet).resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "failed",
      evidence: "No created worker remains in the provider inventory."
    });
    expect(result.record).toMatchObject({ phase: "failed", revision: 1 });
  });

  it("rejects applied when journaled worker IDs are missing", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    await expect(service(store, provider([worker("worker-a")])).resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "applied",
      evidence: "The provider says the operation succeeded."
    })).rejects.toThrow(/does not prove/);
    expect((await store.get("fleet-a", "op-review"))?.phase).toBe("needs-reconciliation");
  });

  it("rejects failed when the original fleet baseline is not restored", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    await expect(service(store, provider([worker("worker-a"), worker("worker-b")])).resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "failed",
      evidence: "Attempted operation was not successful."
    })).rejects.toThrow(/fully restored/);
  });

  it("rejects stale revisions before reading provider inventory", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const fleet = provider([worker("worker-a"), worker("worker-b")]);
    await expect(service(store, fleet).resolve({
      operationId: "op-review", expectedRevision: 2, outcome: "applied",
      evidence: "Provider inventory confirms worker-b is online."
    })).rejects.toBeInstanceOf(CapacityOperationRevisionConflictError);
    expect(fleet.listWorkers).not.toHaveBeenCalled();
  });

  it("requires a review state and meaningful operator evidence", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const reconciler = service(store, provider([worker("worker-a"), worker("worker-b")]));
    await expect(reconciler.resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "applied", evidence: "Looks good."
    })).rejects.toThrow(/10–1800/);

    const activeStore = new InMemoryCapacityOperationStore();
    await activeStore.create(record({ phase: "provisioning" }));
    await expect(service(activeStore, provider([worker("worker-a"), worker("worker-b")])).resolve({
      operationId: "op-review", expectedRevision: 0, outcome: "applied",
      evidence: "Provider confirms success and all workers are present."
    })).rejects.toThrow(/needs-reconciliation/);
  });
});
