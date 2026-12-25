import type { AdaptiveCapacityState } from "./adaptive-capacity.js";
import { AdaptiveCapacityRevisionConflictError, type AdaptiveCapacityStateStore, type StoredAdaptiveCapacityState } from "./adaptive-capacity-state-store.js";
import type { SqlPool } from "./postgres-worker-queue-store.js";

/** Shared PostgreSQL state with optimistic revision checks for concurrent orchestrators. */
export class PostgresAdaptiveCapacityStateStore implements AdaptiveCapacityStateStore {
  constructor(private readonly pool: SqlPool) {}

  async get(scopeId: string): Promise<StoredAdaptiveCapacityState | null> {
    validateScopeId(scopeId);
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<{
        scope_id: string; state: AdaptiveCapacityState | string; revision: number; updated_at_ms: number;
      }>(
        `SELECT scope_id, state, revision,
           (extract(epoch FROM updated_at) * 1000)::bigint AS updated_at_ms
         FROM sorella_adaptive_capacity_state WHERE scope_id = $1`, [scopeId]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        scopeId: row.scope_id,
        state: typeof row.state === "string" ? JSON.parse(row.state) as AdaptiveCapacityState : row.state,
        revision: Number(row.revision),
        updatedAt: Number(row.updated_at_ms)
      };
    } finally { connection.release(); }
  }

  async save(record: StoredAdaptiveCapacityState, expectedRevision = -1): Promise<void> {
    validateRecord(record);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < -1 ||
        record.revision !== expectedRevision + 1) {
      throw new Error("Adaptive capacity save must advance exactly one expected revision.");
    }
    const connection = await this.pool.connect();
    try {
      const result = await connection.query<{ scope_id: string }>(
        `INSERT INTO sorella_adaptive_capacity_state (scope_id, state, revision, updated_at)
         VALUES ($1, $2::jsonb, $3, to_timestamp($4::double precision / 1000))
         ON CONFLICT (scope_id) DO UPDATE SET
           state = EXCLUDED.state, revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at
         WHERE sorella_adaptive_capacity_state.revision = $5
         RETURNING scope_id`,
        [record.scopeId, JSON.stringify(record.state), record.revision, record.updatedAt, expectedRevision]
      );
      if (result.rowCount !== 1) throw new AdaptiveCapacityRevisionConflictError();
    } finally { connection.release(); }
  }

  async delete(scopeId: string): Promise<void> {
    validateScopeId(scopeId);
    const connection = await this.pool.connect();
    try {
      await connection.query("DELETE FROM sorella_adaptive_capacity_state WHERE scope_id = $1", [scopeId]);
    } finally { connection.release(); }
  }
}

function validateScopeId(scopeId: string): void {
  if (typeof scopeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(scopeId)) {
    throw new Error("Adaptive capacity scope ID is invalid.");
  }
}

function validateRecord(record: StoredAdaptiveCapacityState): void {
  validateScopeId(record?.scopeId);
  if (!Number.isSafeInteger(record.revision) || record.revision < 0 ||
      !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0) {
    throw new Error("Adaptive capacity record metadata is invalid.");
  }
  const up = record.state?.scaleUp;
  const down = record.state?.scaleDown;
  const timestamp = (value: number | null) => value === null || (Number.isSafeInteger(value) && value >= 0);
  if (!up || !down || !timestamp(up.lastEvaluatedSampleAt) || !timestamp(up.lastScaleUpAt) ||
      !Number.isSafeInteger(up.consecutiveScaleUpSignals) || up.consecutiveScaleUpSignals < 0 ||
      !timestamp(down.lastEvaluatedSampleAt) || !timestamp(down.lowLoadSince) ||
      !timestamp(down.lastScaleDownAt) || !Number.isSafeInteger(down.consecutiveLowLoadSignals) ||
      down.consecutiveLowLoadSignals < 0) {
    throw new Error("Adaptive capacity policy state is invalid.");
  }
}
