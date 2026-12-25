import { describe, expect, it, vi } from "vitest";
import { InMemoryCapacityOperationStore, type CapacityOperationRecord } from "./capacity-operation-store.js";
import { CapacityOperationRecoveryService } from "./capacity-operation-recovery-service.js";
import { InMemoryWorkerCapacityLock } from "./worker-capacity-lock.js";
import type { ProvisionedWorkerRecord, WorkerProvisioningProvider } from "./worker-provisioning.js";

const record = (overrides: Partial<CapacityOperationRecord> = {}): CapacityOperationRecord => ({
  scopeId: "fleet-a", operationId: "op-1", phase: "provisioning",
  desiredWorkers: 2, previousWorkers: 1, changedWorkerIds: ["worker-b"],
  revision: 0, createdAt: 1, updatedAt: 1, lastError: null, ...overrides
});
const worker = (workerId: string): ProvisionedWorkerRecord => ({
  workerId, availability: "online", activeJobs: 0
});

function provider(inventory: ProvisionedWorkerRecord[]): WorkerProvisioningProvider {
  return {
    listWorkers: vi.fn(async () => inventory),
    provision: vi.fn(async () => { throw new Error("recovery must not provision"); }),
    drain: vi.fn(async () => { throw new Error("recovery must not drain"); }),
    terminate: vi.fn(async () => { throw new Error("recovery must not terminate"); })
  };
}

describe("CapacityOperationRecoveryService", () => {
  it("marks verified provisioning complete using the observed inventory", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const fleet = provider([worker("worker-a"), worker("worker-b")]);
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
    });
    const result = await service.recover();
    expect(result[0]?.status).toBe("marked-applied");
    expect(await store.get("fleet-a", "op-1")).toMatchObject({ phase: "applied", revision: 1 });
    expect(fleet.listWorkers).toHaveBeenCalledTimes(1);
    expect(fleet.provision).not.toHaveBeenCalled();
    expect(fleet.drain).not.toHaveBeenCalled();
    expect(fleet.terminate).not.toHaveBeenCalled();
  });

  it("marks ambiguous operations for manual reconciliation without retrying", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record({ changedWorkerIds: ["missing-worker"] }));
    const fleet = provider([worker("worker-a")]);
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
    });
    const result = await service.recover();
    expect(result[0]?.status).toBe("marked-for-review");
    expect(await store.get("fleet-a", "op-1")).toMatchObject({
      phase: "needs-reconciliation", revision: 1
    });
    expect(fleet.provision).not.toHaveBeenCalled();
    expect(fleet.terminate).not.toHaveBeenCalled();
  });

  it("leaves a safe planned operation as action-required rather than executing it", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record({ phase: "planned", changedWorkerIds: [] }));
    const fleet = provider([worker("worker-a")]);
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
    });
    expect((await service.recover())[0]?.status).toBe("action-required");
    expect(await store.get("fleet-a", "op-1")).toMatchObject({ phase: "planned", revision: 0 });
    expect(fleet.provision).not.toHaveBeenCalled();
  });

  it("reconciles only the oldest operation in each pass", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record({ operationId: "op-oldest", createdAt: 1, updatedAt: 1 }));
    await store.create(record({
      operationId: "op-newer", createdAt: 2, updatedAt: 2,
      changedWorkerIds: ["worker-c"], desiredWorkers: 3
    }));
    const fleet = provider([worker("worker-a"), worker("worker-b")]);
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
    });

    const result = await service.recover(100);
    expect(result.map((item) => item.operationId)).toEqual(["op-oldest"]);
    expect(await store.get("fleet-a", "op-oldest")).toMatchObject({ phase: "applied" });
    expect(await store.get("fleet-a", "op-newer")).toMatchObject({ phase: "provisioning", revision: 0 });
    expect(fleet.listWorkers).toHaveBeenCalledTimes(1);
  });

  it("does not fetch provider inventory when there is no pending journal work", async () => {
    const store = new InMemoryCapacityOperationStore();
    const fleet = provider([]);
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store, provider: fleet, lock: new InMemoryWorkerCapacityLock()
    });
    expect(await service.recover()).toEqual([]);
    expect(fleet.listWorkers).not.toHaveBeenCalled();
  });

  it("validates bounded recovery page sizes", async () => {
    const service = new CapacityOperationRecoveryService({
      scopeId: "fleet-a", store: new InMemoryCapacityOperationStore(),
      provider: provider([]), lock: new InMemoryWorkerCapacityLock()
    });
    await expect(service.recover(0)).rejects.toThrow(/limit/);
    await expect(service.recover(501)).rejects.toThrow(/limit/);
  });
});
