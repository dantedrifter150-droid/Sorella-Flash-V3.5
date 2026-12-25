import type { AdaptiveCapacityResult } from "./adaptive-capacity.js";
import type { WorkerCapacityLock } from "./worker-capacity-lock.js";

export type ProvisionedWorkerAvailability = "online" | "draining" | "offline";

export interface ProvisionedWorkerRecord {
  workerId: string;
  availability: ProvisionedWorkerAvailability;
  activeJobs: number;
}

export interface WorkerProvisioningRequest {
  /** Stable across retries of the same logical capacity change. */
  idempotencyKey: string;
  count: number;
  profile: string;
  labels: readonly string[];
}

export interface WorkerLifecycleRequest {
  /** Stable across retries of the same logical capacity change. */
  idempotencyKey: string;
  workerIds: readonly string[];
}

/**
 * Infrastructure boundary for a worker fleet.
 *
 * Implementations must make each mutating operation idempotent by idempotencyKey,
 * enforce resource limits in the infrastructure layer, and never terminate a
 * worker with active jobs. The caller must not assume a request succeeded until
 * a fresh listWorkers() confirms the resulting inventory.
 */
export interface WorkerProvisioningProvider {
  listWorkers(): Promise<readonly ProvisionedWorkerRecord[]>;
  provision(request: WorkerProvisioningRequest): Promise<readonly string[]>;
  drain(request: WorkerLifecycleRequest): Promise<void>;
  terminate(request: WorkerLifecycleRequest): Promise<void>;
}

export interface WorkerCapacityActuatorOptions {
  provider: WorkerProvisioningProvider;
  lock: WorkerCapacityLock;
  scopeId: string;
  profile: string;
  labels?: readonly string[];
}

export interface WorkerCapacityApplyRequest {
  operationId: string;
  evaluation: AdaptiveCapacityResult;
  minWorkers: number;
  maxWorkers: number;
}

export interface WorkerCapacityApplyResult {
  status: "held" | "applied";
  operationId: string;
  previousWorkers: number;
  desiredWorkers: number;
  actualWorkers: number;
  changedWorkerIds: string[];
}

/**
 * Executes an already-approved advisory capacity decision against an
 * infrastructure provider. It deliberately requires fresh inventory checks
 * and only selects idle workers for scale-down.
 */
export class WorkerCapacityActuator {
  private readonly provider: WorkerProvisioningProvider;
  private readonly lock: WorkerCapacityLock;
  private readonly scopeId: string;
  private readonly profile: string;
  private readonly labels: readonly string[];

  constructor(options: WorkerCapacityActuatorOptions) {
    if (!options || !options.provider || !options.lock ||
        typeof options.lock.runExclusive !== "function" ||
        typeof options.scopeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(options.scopeId) ||
        typeof options.provider.listWorkers !== "function" ||
        typeof options.provider.provision !== "function" ||
        typeof options.provider.drain !== "function" ||
        typeof options.provider.terminate !== "function" ||
        typeof options.profile !== "string" || !options.profile.trim()) {
      throw new Error("Worker capacity actuator requires a valid provider and worker profile.");
    }
    this.provider = options.provider;
    this.lock = options.lock;
    this.scopeId = options.scopeId;
    this.profile = options.profile.trim();
    if (options.labels !== undefined && !Array.isArray(options.labels)) {
      throw new Error("Worker labels must be provided as an array of non-empty strings.");
    }
    this.labels = Object.freeze((options.labels ?? []).map((label) => typeof label === "string" ? label.trim() : label));
    if (this.labels.some((label) => typeof label !== "string" || !label)) {
      throw new Error("Worker labels must be non-empty strings.");
    }
  }

  async apply(request: WorkerCapacityApplyRequest): Promise<WorkerCapacityApplyResult> {
    validateApplyRequest(request);
    return this.lock.runExclusive(this.scopeId, () => this.applyLocked(request));
  }

  private async applyLocked(request: WorkerCapacityApplyRequest): Promise<WorkerCapacityApplyResult> {
    const { evaluation, operationId, minWorkers, maxWorkers } = request;
    const inventory = await this.readInventory();
    if (inventory.length !== evaluation.currentWorkers) {
      throw new Error("Worker inventory does not match the capacity evaluation; refresh demand and reevaluate.");
    }

    if (evaluation.decision === "hold") {
      if (evaluation.recommendedWorkers !== evaluation.currentWorkers || evaluation.changeBy !== 0) {
        throw new Error("Hold decision contains an inconsistent capacity target.");
      }
      return {
        status: "held", operationId, previousWorkers: inventory.length,
        desiredWorkers: inventory.length, actualWorkers: inventory.length, changedWorkerIds: []
      };
    }

    const desiredWorkers = evaluation.recommendedWorkers;
    if (desiredWorkers < minWorkers || desiredWorkers > maxWorkers ||
        desiredWorkers !== evaluation.currentWorkers + evaluation.changeBy ||
        (evaluation.decision === "scale-up" && evaluation.changeBy <= 0) ||
        (evaluation.decision === "scale-down" && evaluation.changeBy >= 0)) {
      throw new Error("Capacity recommendation violates the configured worker bounds or decision direction.");
    }

    if (evaluation.decision === "scale-up") {
      const expectedCount = evaluation.changeBy;
      const createdIds = await this.provider.provision({
        idempotencyKey: `${operationId}:provision`,
        count: expectedCount,
        profile: this.profile,
        labels: this.labels
      });
      validateReturnedIds(createdIds, expectedCount);
      const previousIds = new Set(inventory.map((worker) => worker.workerId));
      if (createdIds.some((id) => previousIds.has(id))) {
        throw new Error("Provisioning provider returned worker IDs that already existed before this operation.");
      }
      const after = await this.readInventory();
      const expectedIds = new Set([...previousIds, ...createdIds]);
      if (after.length !== desiredWorkers || after.some((worker) => !expectedIds.has(worker.workerId)) ||
          expectedIds.size !== after.length ||
          createdIds.some((id) => !after.some((worker) =>
            worker.workerId === id && worker.availability === "online" && worker.activeJobs === 0))) {
        throw new Error("Provisioning provider did not produce the exact, verifiable worker inventory.");
      }
      return {
        status: "applied", operationId, previousWorkers: inventory.length,
        desiredWorkers, actualWorkers: after.length, changedWorkerIds: [...createdIds]
      };
    }

    const removeCount = Math.abs(evaluation.changeBy);
    const candidates = inventory
      .filter((worker) => worker.availability === "online" && worker.activeJobs === 0)
      .sort((a, b) => a.workerId.localeCompare(b.workerId));
    if (candidates.length < removeCount) {
      throw new Error("Scale-down blocked: there are not enough idle online workers to remove safely.");
    }
    const workerIds = candidates.slice(0, removeCount).map((worker) => worker.workerId);
    const lifecycleRequest = { idempotencyKey: `${operationId}:drain`, workerIds };
    await this.provider.drain(lifecycleRequest);

    const drainedInventory = await this.readInventory();
    const drained = new Set(drainedInventory
      .filter((worker) => workerIds.includes(worker.workerId) &&
        worker.availability === "draining" && worker.activeJobs === 0)
      .map((worker) => worker.workerId));
    if (drained.size !== workerIds.length) {
      throw new Error("Scale-down paused: provider has not confirmed every selected worker is drained and idle.");
    }

    await this.provider.terminate({
      idempotencyKey: `${operationId}:terminate`, workerIds
    });
    const after = await this.readInventory();
    const removedIds = new Set(workerIds);
    const expectedRemainingIds = new Set(inventory
      .map((worker) => worker.workerId)
      .filter((id) => !removedIds.has(id)));
    if (after.length !== desiredWorkers || after.some((worker) => !expectedRemainingIds.has(worker.workerId)) ||
        expectedRemainingIds.size !== after.length) {
      throw new Error("Termination provider changed unrelated worker inventory or failed to reach the exact target.");
    }
    return {
      status: "applied", operationId, previousWorkers: inventory.length,
      desiredWorkers, actualWorkers: after.length, changedWorkerIds: workerIds
    };
  }

  private async readInventory(): Promise<ProvisionedWorkerRecord[]> {
    const workers = await this.provider.listWorkers();
    if (!Array.isArray(workers)) throw new Error("Provisioning provider returned an invalid worker inventory.");
    const ids = new Set<string>();
    for (const worker of workers) {
      if (!worker || typeof worker.workerId !== "string" || !worker.workerId.trim() ||
          worker.workerId !== worker.workerId.trim() || ids.has(worker.workerId) ||
          !["online", "draining", "offline"].includes(worker.availability) ||
          !Number.isSafeInteger(worker.activeJobs) || worker.activeJobs < 0) {
        throw new Error("Provisioning provider returned malformed or duplicate worker records.");
      }
      ids.add(worker.workerId);
    }
    return workers.map((worker) => ({ ...worker }));
  }
}

function validateApplyRequest(request: WorkerCapacityApplyRequest): void {
  if (!request || typeof request.operationId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(request.operationId) ||
      !request.evaluation || !["hold", "scale-up", "scale-down"].includes(request.evaluation.decision) ||
      !Number.isSafeInteger(request.evaluation.currentWorkers) || request.evaluation.currentWorkers < 0 ||
      !Number.isSafeInteger(request.evaluation.recommendedWorkers) || request.evaluation.recommendedWorkers < 0 ||
      !Number.isSafeInteger(request.evaluation.changeBy) ||
      !Number.isSafeInteger(request.minWorkers) || request.minWorkers < 0 ||
      !Number.isSafeInteger(request.maxWorkers) || request.maxWorkers < request.minWorkers ||
      request.evaluation.currentWorkers < request.minWorkers ||
      request.evaluation.currentWorkers > request.maxWorkers) {
    throw new Error("Worker capacity apply request is invalid.");
  }
}

function validateReturnedIds(ids: readonly string[], expectedCount: number): void {
  if (!Array.isArray(ids) || ids.length !== expectedCount ||
      ids.some((id) => typeof id !== "string" || !id.trim() || id !== id.trim()) ||
      new Set(ids).size !== ids.length) {
    throw new Error("Provisioning provider returned an invalid or incomplete worker ID set.");
  }
}
