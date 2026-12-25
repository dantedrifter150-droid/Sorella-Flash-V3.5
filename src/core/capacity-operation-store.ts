export type CapacityOperationPhase =
  | "planned" | "provisioning" | "draining" | "terminating"
  | "applied" | "needs-reconciliation" | "failed";

export interface CapacityOperationRecord {
  operationId: string;
  scopeId: string;
  phase: CapacityOperationPhase;
  desiredWorkers: number;
  previousWorkers: number;
  changedWorkerIds: readonly string[];
  revision: number;
  createdAt: number;
  updatedAt: number;
  lastError: string | null;
}

export interface CapacityOperationStore {
  get(scopeId: string, operationId: string): Promise<CapacityOperationRecord | null>;
  /** Lists recoverable operations oldest-first; terminal records are excluded. */
  listNonTerminal(scopeId: string, limit?: number): Promise<CapacityOperationRecord[]>;
  create(record: CapacityOperationRecord): Promise<void>;
  transition(
    scopeId: string,
    operationId: string,
    expectedRevision: number,
    next: Pick<CapacityOperationRecord, "phase" | "changedWorkerIds" | "lastError">
  ): Promise<CapacityOperationRecord>;
}

export class CapacityOperationRevisionConflictError extends Error {
  constructor() {
    super("Capacity operation revision conflict; reload the operation before retrying.");
    this.name = "CapacityOperationRevisionConflictError";
  }
}

export class InMemoryCapacityOperationStore implements CapacityOperationStore {
  private readonly records = new Map<string, CapacityOperationRecord>();

  async get(scopeId: string, operationId: string): Promise<CapacityOperationRecord | null> {
    const record = this.records.get(key(scopeId, operationId));
    return record ? clone(record) : null;
  }

  async listNonTerminal(scopeId: string, limit = 100): Promise<CapacityOperationRecord[]> {
    validateIdentifier(scopeId, "scope");
    validateListLimit(limit);
    return [...this.records.values()]
      .filter((record) => record.scopeId === scopeId && record.phase !== "applied" && record.phase !== "failed")
      .sort((a, b) => a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId))
      .slice(0, limit)
      .map(clone);
  }

  async create(record: CapacityOperationRecord): Promise<void> {
    validateRecord(record);
    const id = key(record.scopeId, record.operationId);
    if (this.records.has(id)) throw new CapacityOperationRevisionConflictError();
    if (record.revision !== 0) throw new Error("New capacity operations must start at revision zero.");
    this.records.set(id, clone(record));
  }

  async transition(
    scopeId: string,
    operationId: string,
    expectedRevision: number,
    next: Pick<CapacityOperationRecord, "phase" | "changedWorkerIds" | "lastError">
  ): Promise<CapacityOperationRecord> {
    const id = key(scopeId, operationId);
    const current = this.records.get(id);
    if (!current || current.revision !== expectedRevision) throw new CapacityOperationRevisionConflictError();
    if (!isAllowedTransition(current.phase, next.phase)) throw new Error("Capacity operation phase transition is not allowed.");
    const updated = { ...current, ...next, changedWorkerIds: [...next.changedWorkerIds],
      revision: current.revision + 1, updatedAt: Date.now() };
    validateRecord(updated);
    this.records.set(id, updated);
    return clone(updated);
  }
}

function validateListLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error("Capacity operation list limit must be an integer from 1 to 500.");
  }
}

function key(scopeId: string, operationId: string): string {
  validateIdentifier(scopeId, "scope");
  validateIdentifier(operationId, "operation");
  return scopeId + ":" + operationId;
}

function validateIdentifier(value: string, kind: string): void {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value)) {
    throw new Error("Capacity " + kind + " ID is invalid.");
  }
}

function validateRecord(record: CapacityOperationRecord): void {
  key(record?.scopeId, record?.operationId);
  if (!["planned", "provisioning", "draining", "terminating", "applied", "needs-reconciliation", "failed"].includes(record.phase) ||
      !Number.isSafeInteger(record.desiredWorkers) || record.desiredWorkers < 0 ||
      !Number.isSafeInteger(record.previousWorkers) || record.previousWorkers < 0 ||
      !Number.isSafeInteger(record.revision) || record.revision < 0 ||
      !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 ||
      !Number.isSafeInteger(record.updatedAt) || record.updatedAt < record.createdAt ||
      !Array.isArray(record.changedWorkerIds) ||
      record.changedWorkerIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(record.changedWorkerIds).size !== record.changedWorkerIds.length ||
      (record.lastError !== null && (typeof record.lastError !== "string" || record.lastError.length > 2000))) {
    throw new Error("Capacity operation record is invalid.");
  }
}

function isAllowedTransition(from: CapacityOperationPhase, to: CapacityOperationPhase): boolean {
  const allowed: Record<CapacityOperationPhase, readonly CapacityOperationPhase[]> = {
    planned: ["provisioning", "draining", "failed", "needs-reconciliation"],
    provisioning: ["applied", "failed", "needs-reconciliation"],
    draining: ["terminating", "failed", "needs-reconciliation"],
    terminating: ["applied", "failed", "needs-reconciliation"],
    "needs-reconciliation": ["provisioning", "draining", "terminating", "applied", "failed"],
    applied: [],
    failed: []
  };
  return allowed[from].includes(to);
}

function clone(record: CapacityOperationRecord): CapacityOperationRecord {
  return { ...record, changedWorkerIds: [...record.changedWorkerIds] };
}
