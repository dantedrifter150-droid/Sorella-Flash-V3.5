import {
  CapacityOperationRevisionConflictError,
  type CapacityOperationRecord,
  type CapacityOperationStore
} from "./capacity-operation-store.js";
import type { SqlPool } from "./postgres-worker-queue-store.js";

/** Durable operation journal; revision-checked transitions are safe across replicas. */
export class PostgresCapacityOperationStore implements CapacityOperationStore {
  constructor(private readonly pool: SqlPool) {
    if (!pool || typeof pool.connect !== "function") throw new Error("Capacity operation store requires PostgreSQL.");
  }

  async get(scopeId: string, operationId: string): Promise<CapacityOperationRecord | null> {
    validateIds(scopeId, operationId);
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<OperationRow>(
        `SELECT scope_id, operation_id, phase, desired_workers, previous_workers,
          changed_worker_ids, revision,
          (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms,
          (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms, last_error
         FROM sorella_capacity_operations WHERE scope_id = $1 AND operation_id = $2`,
        [scopeId, operationId]
      );
      return result.rows[0] ? mapRow(result.rows[0]) : null;
    } finally { connection.release(); }
  }

  async listNonTerminal(scopeId: string, limit = 100): Promise<CapacityOperationRecord[]> {
    validateIds(scopeId, "list");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Capacity operation list limit must be an integer from 1 to 500.");
    }
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<OperationRow>(
        `SELECT scope_id, operation_id, phase, desired_workers, previous_workers,
          changed_worker_ids, revision,
          (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms,
          (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms, last_error
         FROM sorella_capacity_operations
         WHERE scope_id = $1 AND phase NOT IN ('applied', 'failed')
         ORDER BY created_at ASC, operation_id ASC LIMIT $2`,
        [scopeId, limit]
      );
      return result.rows.map(mapRow);
    } finally { connection.release(); }
  }
  async create(record: CapacityOperationRecord): Promise<void> {
    validateRecord(record);
    if (record.revision !== 0) throw new Error("New capacity operations must start at revision zero.");
    const connection = await this.pool.connect();
    try {
      const result = await connection.query(
        `INSERT INTO sorella_capacity_operations
          (scope_id, operation_id, phase, desired_workers, previous_workers,
           changed_worker_ids, revision, created_at, updated_at, last_error)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 0,
           to_timestamp($7::double precision / 1000), to_timestamp($8::double precision / 1000), $9)
         ON CONFLICT (scope_id, operation_id) DO NOTHING RETURNING operation_id`,
        [record.scopeId, record.operationId, record.phase, record.desiredWorkers,
          record.previousWorkers, JSON.stringify(record.changedWorkerIds), record.createdAt,
          record.updatedAt, record.lastError]
      );
      if (result.rowCount !== 1) throw new CapacityOperationRevisionConflictError();
    } finally { connection.release(); }
  }

  async transition(
    scopeId: string,
    operationId: string,
    expectedRevision: number,
    next: Pick<CapacityOperationRecord, "phase" | "changedWorkerIds" | "lastError">
  ): Promise<CapacityOperationRecord> {
    validateIds(scopeId, operationId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !validPhase(next?.phase) || !Array.isArray(next.changedWorkerIds) ||
        next.changedWorkerIds.some((id) => typeof id !== "string" || !id.trim()) ||
        new Set(next.changedWorkerIds).size !== next.changedWorkerIds.length ||
        (next.lastError !== null && (typeof next.lastError !== "string" || next.lastError.length > 2000))) {
      throw new Error("Capacity operation transition is invalid.");
    }
    const current = await this.get(scopeId, operationId);
    if (!current || current.revision !== expectedRevision) throw new CapacityOperationRevisionConflictError();
    if (!isAllowedTransition(current.phase, next.phase)) throw new Error("Capacity operation phase transition is not allowed.");
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<OperationRow>(
        `UPDATE sorella_capacity_operations SET phase = $4,
           changed_worker_ids = $5::jsonb, last_error = $6,
           revision = revision + 1, updated_at = clock_timestamp()
         WHERE scope_id = $1 AND operation_id = $2 AND revision = $3
         RETURNING scope_id, operation_id, phase, desired_workers, previous_workers,
           changed_worker_ids, revision,
           (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms,
           (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms, last_error`,
        [scopeId, operationId, expectedRevision, next.phase,
          JSON.stringify(next.changedWorkerIds), next.lastError]
      );
      if (!result.rows[0]) throw new CapacityOperationRevisionConflictError();
      return mapRow(result.rows[0]);
    } finally { connection.release(); }
  }
}

interface OperationRow {
  scope_id: string; operation_id: string; phase: CapacityOperationRecord["phase"];
  desired_workers: number; previous_workers: number; changed_worker_ids: string[] | string;
  revision: number; created_at_ms: number; updated_at_ms: number; last_error: string | null;
}

function mapRow(row: OperationRow): CapacityOperationRecord {
  return {
    scopeId: row.scope_id, operationId: row.operation_id, phase: row.phase,
    desiredWorkers: Number(row.desired_workers), previousWorkers: Number(row.previous_workers),
    changedWorkerIds: typeof row.changed_worker_ids === "string"
      ? JSON.parse(row.changed_worker_ids) as string[] : row.changed_worker_ids,
    revision: Number(row.revision), createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms), lastError: row.last_error
  };
}

function validateIds(scopeId: string, operationId: string): void {
  const valid = (value: string) => typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value);
  if (!valid(scopeId) || !valid(operationId)) throw new Error("Capacity operation identifiers are invalid.");
}

function validPhase(value: unknown): value is CapacityOperationRecord["phase"] {
  return ["planned", "provisioning", "draining", "terminating", "applied", "needs-reconciliation", "failed"].includes(String(value));
}

function isAllowedTransition(from: CapacityOperationRecord["phase"], to: CapacityOperationRecord["phase"]): boolean {
  const allowed: Record<CapacityOperationRecord["phase"], readonly CapacityOperationRecord["phase"][]> = {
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

function validateRecord(record: CapacityOperationRecord): void {
  validateIds(record?.scopeId, record?.operationId);
  if (!validPhase(record.phase) || !Number.isSafeInteger(record.desiredWorkers) || record.desiredWorkers < 0 ||
      !Number.isSafeInteger(record.previousWorkers) || record.previousWorkers < 0 ||
      !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 ||
      !Number.isSafeInteger(record.updatedAt) || record.updatedAt < record.createdAt ||
      !Array.isArray(record.changedWorkerIds) ||
      record.changedWorkerIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(record.changedWorkerIds).size !== record.changedWorkerIds.length ||
      (record.lastError !== null && (typeof record.lastError !== "string" || record.lastError.length > 2000))) {
    throw new Error("Capacity operation record is invalid.");
  }
}
