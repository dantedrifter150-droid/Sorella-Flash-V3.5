import { describe, expect, it } from "vitest";
import {
  CapacityOperationRevisionConflictError,
  InMemoryCapacityOperationStore,
  type CapacityOperationRecord
} from "./capacity-operation-store.js";

const record = (): CapacityOperationRecord => ({
  scopeId: "fleet-a", operationId: "op-100", phase: "planned",
  desiredWorkers: 4, previousWorkers: 2, changedWorkerIds: [],
  revision: 0, createdAt: 100, updatedAt: 100, lastError: null
});

describe("InMemoryCapacityOperationStore", () => {
  it("creates and retrieves an isolated durable-operation shape", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const saved = await store.get("fleet-a", "op-100");
    expect(saved).toEqual(record());
    (saved?.changedWorkerIds as string[]).push("mutated-copy");
    expect((await store.get("fleet-a", "op-100"))?.changedWorkerIds).toEqual([]);
  });

  it("uses compare-and-swap revisions for phase transitions", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    const updated = await store.transition("fleet-a", "op-100", 0, {
      phase: "provisioning", changedWorkerIds: ["worker-1"], lastError: null
    });
    expect(updated).toMatchObject({ phase: "provisioning", revision: 1, changedWorkerIds: ["worker-1"] });
    await expect(store.transition("fleet-a", "op-100", 0, {
      phase: "applied", changedWorkerIds: ["worker-1"], lastError: null
    })).rejects.toBeInstanceOf(CapacityOperationRevisionConflictError);
  });

  it("prevents terminal operations from being reopened", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    await store.transition("fleet-a", "op-100", 0, {
      phase: "provisioning", changedWorkerIds: ["worker-1"], lastError: null
    });
    await store.transition("fleet-a", "op-100", 1, {
      phase: "applied", changedWorkerIds: ["worker-1"], lastError: null
    });
    await expect(store.transition("fleet-a", "op-100", 2, {
      phase: "provisioning", changedWorkerIds: ["worker-1"], lastError: null
    })).rejects.toThrow("phase transition is not allowed");
  });

  it("rejects duplicate operation creation instead of overwriting its intent", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    await expect(store.create(record())).rejects.toBeInstanceOf(CapacityOperationRevisionConflictError);
  });

  it("lists only non-terminal operations oldest-first with defensive copies", async () => {
    const store = new InMemoryCapacityOperationStore();
    await store.create(record());
    await store.create({ ...record(), operationId: "op-101", createdAt: 200, updatedAt: 200 });
    await store.create({ ...record(), operationId: "op-099", createdAt: 50, updatedAt: 50 });
    await store.transition("fleet-a", "op-099", 0, {
      phase: "provisioning", changedWorkerIds: [], lastError: null
    });
    await store.transition("fleet-a", "op-099", 1, {
      phase: "applied", changedWorkerIds: [], lastError: null
    });

    const pending = await store.listNonTerminal("fleet-a", 1);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.operationId).toBe("op-100");
    (pending[0]?.changedWorkerIds as string[]).push("outside-mutation");
    expect((await store.get("fleet-a", "op-100"))?.changedWorkerIds).toEqual([]);
    expect(await store.listNonTerminal("fleet-a")).toHaveLength(2);
    await expect(store.listNonTerminal("fleet-a", 0)).rejects.toThrow(/limit/);
  });

  it("rejects malformed records and invalid worker identities", async () => {
    const store = new InMemoryCapacityOperationStore();
    await expect(store.create({ ...record(), desiredWorkers: -1 })).rejects.toThrow();
    await expect(store.create({ ...record(), changedWorkerIds: ["worker", "worker"] })).rejects.toThrow();
    await expect(store.get("../bad", "op-100")).rejects.toThrow();
  });
});
