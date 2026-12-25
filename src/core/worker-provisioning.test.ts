import { describe, expect, it } from "vitest";
import type { AdaptiveCapacityResult } from "./adaptive-capacity.js";
import { InMemoryWorkerCapacityLock } from "./worker-capacity-lock.js";
import {
  WorkerCapacityActuator,
  type ProvisionedWorkerRecord,
  type WorkerLifecycleRequest,
  type WorkerProvisioningProvider,
  type WorkerProvisioningRequest
} from "./worker-provisioning.js";

function evaluation(
  decision: "hold" | "scale-up" | "scale-down",
  currentWorkers: number,
  recommendedWorkers: number,
  changeBy: number
): AdaptiveCapacityResult {
  return { decision, currentWorkers, recommendedWorkers, changeBy, reason: "test decision",
    nextState: {} as AdaptiveCapacityResult["nextState"],
    scaleUp: {} as AdaptiveCapacityResult["scaleUp"],
    scaleDown: {} as AdaptiveCapacityResult["scaleDown"] };
}

class FakeProvider implements WorkerProvisioningProvider {
  workers: ProvisionedWorkerRecord[];
  provisionCalls: WorkerProvisioningRequest[] = [];
  drainCalls: WorkerLifecycleRequest[] = [];
  terminateCalls: WorkerLifecycleRequest[] = [];
  confirmDrain = true;

  constructor(workers: ProvisionedWorkerRecord[]) { this.workers = workers.map((worker) => ({ ...worker })); }

  async listWorkers(): Promise<readonly ProvisionedWorkerRecord[]> {
    return this.workers.map((worker) => ({ ...worker }));
  }

  async provision(request: WorkerProvisioningRequest): Promise<readonly string[]> {
    this.provisionCalls.push(request);
    const ids = Array.from({ length: request.count }, (_, index) => `new-worker-${this.workers.length + index + 1}`);
    this.workers.push(...ids.map((workerId) => ({ workerId, availability: "online" as const, activeJobs: 0 })));
    return ids;
  }

  async drain(request: WorkerLifecycleRequest): Promise<void> {
    this.drainCalls.push(request);
    if (this.confirmDrain) {
      for (const worker of this.workers) {
        if (request.workerIds.includes(worker.workerId) && worker.activeJobs === 0) {
          worker.availability = "draining";
        }
      }
    }
  }

  async terminate(request: WorkerLifecycleRequest): Promise<void> {
    this.terminateCalls.push(request);
    this.workers = this.workers.filter((worker) => !request.workerIds.includes(worker.workerId));
  }
}

const options = (provider: FakeProvider) => ({ provider, lock: new InMemoryWorkerCapacityLock(), scopeId: "test-fleet", profile: "firecracker-build-small", labels: ["build"] });

describe("WorkerCapacityActuator", () => {
  it("rejects malformed label configuration instead of leaking a runtime type error", () => {
    const provider = new FakeProvider([]);
    expect(() => new WorkerCapacityActuator({
      ...options(provider), labels: "build" as unknown as readonly string[]
    })).toThrow(/provided as an array/);
  });

  it("normalizes and isolates labels from later caller mutation", async () => {
    const provider = new FakeProvider([]);
    const labels = [" build "];
    const actuator = new WorkerCapacityActuator({ ...options(provider), labels });
    labels[0] = "changed";
    await actuator.apply({
      operationId: "capacity-112", evaluation: evaluation("scale-up", 0, 1, 1), minWorkers: 0, maxWorkers: 2
    });
    expect(provider.provisionCalls[0]?.labels).toEqual(["build"]);
  });

  it("provisions the exact scale-up delta with a stable idempotency key and verifies inventory", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    const result = await actuator.apply({
      operationId: "capacity-101", evaluation: evaluation("scale-up", 1, 3, 2), minWorkers: 1, maxWorkers: 5
    });
    expect(result).toMatchObject({ status: "applied", previousWorkers: 1, desiredWorkers: 3, actualWorkers: 3 });
    expect(provider.provisionCalls[0]).toMatchObject({
      idempotencyKey: "capacity-101:provision", count: 2, profile: "firecracker-build-small", labels: ["build"]
    });
  });

  it("rejects non-canonical worker IDs in provider inventory before mutation", async () => {
    const provider = new FakeProvider([{ workerId: " worker-a ", availability: "online", activeJobs: 0 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-110", evaluation: evaluation("scale-up", 1, 2, 1), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/malformed or duplicate/);
    expect(provider.provisionCalls).toHaveLength(0);
  });

  it("rejects non-canonical IDs returned by provisioning", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    provider.provision = async (request) => {
      provider.provisionCalls.push(request);
      provider.workers.push({ workerId: "worker-b", availability: "online", activeJobs: 0 });
      return [" worker-b "];
    };
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-111", evaluation: evaluation("scale-up", 1, 2, 1), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/invalid or incomplete/);
  });

  it("rejects a provider that reports a pre-existing worker as newly provisioned", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    provider.provision = async (request) => {
      provider.provisionCalls.push(request);
      provider.workers.push({ workerId: "worker-b", availability: "online", activeJobs: 0 });
      return ["worker-a"];
    };
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-108", evaluation: evaluation("scale-up", 1, 2, 1), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/already existed/);
  });

  it("drains only idle workers before terminating and verifies final inventory", async () => {
    const provider = new FakeProvider([
      { workerId: "worker-a", availability: "online", activeJobs: 0 },
      { workerId: "worker-b", availability: "online", activeJobs: 2 },
      { workerId: "worker-c", availability: "online", activeJobs: 0 }
    ]);
    const actuator = new WorkerCapacityActuator(options(provider));
    const result = await actuator.apply({
      operationId: "capacity-102", evaluation: evaluation("scale-down", 3, 2, -1), minWorkers: 1, maxWorkers: 5
    });
    expect(provider.drainCalls[0]?.workerIds).toEqual(["worker-a"]);
    expect(provider.terminateCalls[0]?.workerIds).toEqual(["worker-a"]);
    expect(result).toMatchObject({ status: "applied", actualWorkers: 2, changedWorkerIds: ["worker-a"] });
  });

  it("rejects scale-down if termination also removes an unrelated worker", async () => {
    const provider = new FakeProvider([
      { workerId: "worker-a", availability: "online", activeJobs: 0 },
      { workerId: "worker-b", availability: "online", activeJobs: 0 }
    ]);
    provider.terminate = async (request) => {
      provider.terminateCalls.push(request);
      provider.workers = provider.workers.filter((worker) =>
        worker.workerId !== request.workerIds[0] && worker.workerId !== "worker-b");
    };
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-109", evaluation: evaluation("scale-down", 2, 1, -1), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/unrelated worker inventory/);
  });

  it("blocks scale-down when there are not enough idle workers", async () => {
    const provider = new FakeProvider([{ workerId: "busy", availability: "online", activeJobs: 1 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-103", evaluation: evaluation("scale-down", 1, 0, -1), minWorkers: 0, maxWorkers: 2
    })).rejects.toThrow(/not enough idle/);
    expect(provider.drainCalls).toHaveLength(0);
    expect(provider.terminateCalls).toHaveLength(0);
  });

  it("never terminates unless the provider confirms every worker is drained and idle", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    provider.confirmDrain = false;
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-104", evaluation: evaluation("scale-down", 1, 0, -1), minWorkers: 0, maxWorkers: 2
    })).rejects.toThrow(/not confirmed/);
    expect(provider.terminateCalls).toHaveLength(0);
  });

  it("rejects stale capacity evaluations before any mutation", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-105", evaluation: evaluation("scale-up", 2, 3, 1), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/does not match/);
    expect(provider.provisionCalls).toHaveLength(0);
  });

  it("holds without provisioning or lifecycle operations", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    const result = await actuator.apply({
      operationId: "capacity-106", evaluation: evaluation("hold", 1, 1, 0), minWorkers: 1, maxWorkers: 5
    });
    expect(result.status).toBe("held");
    expect(provider.provisionCalls).toHaveLength(0);
    expect(provider.drainCalls).toHaveLength(0);
    expect(provider.terminateCalls).toHaveLength(0);
  });

  it("rejects recommendations outside configured capacity bounds", async () => {
    const provider = new FakeProvider([{ workerId: "worker-a", availability: "online", activeJobs: 0 }]);
    const actuator = new WorkerCapacityActuator(options(provider));
    await expect(actuator.apply({
      operationId: "capacity-107", evaluation: evaluation("scale-up", 1, 6, 5), minWorkers: 1, maxWorkers: 5
    })).rejects.toThrow(/bounds/);
    expect(provider.provisionCalls).toHaveLength(0);
  });
});
