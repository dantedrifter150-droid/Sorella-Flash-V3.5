import { describe, expect, it } from "vitest";
import type { CapacityOperationRecord } from "./capacity-operation-store.js";
import { assessCapacityOperationRecovery } from "./capacity-operation-recovery.js";
import type { ProvisionedWorkerRecord } from "./worker-provisioning.js";

const operation = (overrides: Partial<CapacityOperationRecord> = {}): CapacityOperationRecord => ({
  scopeId: "fleet-a", operationId: "op-1", phase: "planned",
  desiredWorkers: 3, previousWorkers: 2, changedWorkerIds: [],
  revision: 0, createdAt: 100, updatedAt: 100, lastError: null,
  ...overrides
});

const inventory = (...workers: ProvisionedWorkerRecord[]): ProvisionedWorkerRecord[] => workers;
const online = (workerId: string): ProvisionedWorkerRecord => ({ workerId, availability: "online", activeJobs: 0 });

describe("assessCapacityOperationRecovery", () => {
  it("allows a planned operation to start only when inventory matches baseline", () => {
    expect(assessCapacityOperationRecovery(operation(), inventory(online("a"), online("b"))).decision)
      .toBe("start-planned-operation");
    expect(assessCapacityOperationRecovery(operation(), inventory(online("a"))).decision)
      .toBe("manual-reconciliation");
  });

  it("marks provisioning applied only when all journaled workers and target count are verified", () => {
    const op = operation({ phase: "provisioning", changedWorkerIds: ["c"] });
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), online("b"), online("c"))).decision)
      .toBe("mark-applied");
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), online("b"))).decision)
      .toBe("manual-reconciliation");
  });

  it("permits termination only after every selected worker is drained and idle", () => {
    const op = operation({ desiredWorkers: 1, previousWorkers: 2, phase: "draining", changedWorkerIds: ["b"] });
    const drained = { workerId: "b", availability: "draining" as const, activeJobs: 0 };
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), drained)).decision)
      .toBe("continue-termination");
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), { ...drained, activeJobs: 1 })).decision)
      .toBe("manual-reconciliation");
  });

  it("marks termination applied only when selected workers are absent and target count matches", () => {
    const op = operation({ desiredWorkers: 1, previousWorkers: 2, phase: "terminating", changedWorkerIds: ["b"] });
    expect(assessCapacityOperationRecovery(op, inventory(online("a"))).decision).toBe("mark-applied");
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), online("b"))).decision)
      .toBe("manual-reconciliation");
  });

  it("never authorizes automatic action for reconciliation-required phases", () => {
    const op = operation({ phase: "needs-reconciliation" });
    expect(assessCapacityOperationRecovery(op, inventory(online("a"), online("b"))).decision)
      .toBe("manual-reconciliation");
  });

  it("rejects duplicate or malformed inventory", () => {
    expect(() => assessCapacityOperationRecovery(operation(), inventory(online("a"), online("a"))))
      .toThrow(/malformed|duplicate/);
    expect(() => assessCapacityOperationRecovery(operation(), [{ ...online("a"), activeJobs: -1 }]))
      .toThrow(/malformed|duplicate/);
  });
});
