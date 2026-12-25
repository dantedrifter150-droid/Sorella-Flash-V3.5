import { describe, expect, it } from "vitest";
import {
  AdaptiveCapacityRevisionConflictError,
  type StoredAdaptiveCapacityState
} from "./adaptive-capacity-state-store.js";
import { PostgresAdaptiveCapacityStateStore } from "./postgres-adaptive-capacity-state-store.js";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";

const record: StoredAdaptiveCapacityState = {
  scopeId: "region-postgres",
  revision: 0,
  updatedAt: 1_700_000_000_000,
  state: {
    scaleUp: { lastEvaluatedSampleAt: 1_699_999_999_000, consecutiveScaleUpSignals: 1, lastScaleUpAt: null },
    scaleDown: { lastEvaluatedSampleAt: 1_699_999_999_000, lowLoadSince: null, consecutiveLowLoadSignals: 0, lastScaleDownAt: null }
  }
};

class FakePostgresPool implements SqlPool {
  row: { scope_id: string; state: unknown; revision: number; updated_at_ms: number } | null = null;
  async connect(): Promise<SqlConnection> {
    return {
      query: async <Row>(sql: string, values: readonly unknown[] = []): Promise<SqlResult<Row>> => {
        if (sql.includes("SELECT scope_id, state, revision")) {
          return { rows: (this.row ? [structuredClone(this.row)] : []) as Row[], rowCount: this.row ? 1 : 0 };
        }
        if (sql.includes("INSERT INTO sorella_adaptive_capacity_state")) {
          const expected = Number(values[4]);
          if ((this.row?.revision ?? -1) !== expected) return { rows: [], rowCount: 0 };
          this.row = {
            scope_id: String(values[0]), state: JSON.parse(String(values[1])),
            revision: Number(values[2]), updated_at_ms: Number(values[3])
          };
          return { rows: [{ scope_id: this.row.scope_id } as Row], rowCount: 1 };
        }
        if (sql.includes("DELETE FROM sorella_adaptive_capacity_state")) {
          if (this.row?.scope_id === values[0]) this.row = null;
          return { rows: [], rowCount: 1 };
        }
        throw new Error("Unexpected SQL in fake PostgreSQL adapter.");
      },
      release: () => undefined
    };
  }
}

describe("PostgresAdaptiveCapacityStateStore", () => {
  it("round-trips a revisioned state record", async () => {
    const store = new PostgresAdaptiveCapacityStateStore(new FakePostgresPool());
    await store.save(record, -1);
    expect(await store.get(record.scopeId)).toEqual(record);
  });

  it("rejects stale compare-and-swap revisions", async () => {
    const store = new PostgresAdaptiveCapacityStateStore(new FakePostgresPool());
    await store.save(record, -1);
    await expect(store.save({ ...record, revision: 0 }, -1))
      .rejects.toBeInstanceOf(AdaptiveCapacityRevisionConflictError);
    await store.save({ ...record, revision: 1 }, 0);
  });

  it("deletes a scope and validates scope identifiers", async () => {
    const store = new PostgresAdaptiveCapacityStateStore(new FakePostgresPool());
    await store.save(record, -1);
    await store.delete(record.scopeId);
    expect(await store.get(record.scopeId)).toBeNull();
    await expect(store.get("../unsafe")).rejects.toThrow(/scope ID/);
  });

  it("requires each save to advance exactly one revision", async () => {
    const store = new PostgresAdaptiveCapacityStateStore(new FakePostgresPool());
    await expect(store.save({ ...record, revision: 2 }, -1)).rejects.toThrow(/advance exactly one/);
  });
});
