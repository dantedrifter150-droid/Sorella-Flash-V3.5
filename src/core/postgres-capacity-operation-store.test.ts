import { describe, expect, it } from "vitest";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";
import { PostgresCapacityOperationStore } from "./postgres-capacity-operation-store.js";

class RecoveryListPool implements SqlPool {
  statements: Array<{ sql: string; values: readonly unknown[] }> = [];
  released = 0;
  rows = [
    { scope_id: "fleet-a", operation_id: "op-1", phase: "provisioning", desired_workers: 4,
      previous_workers: 2, changed_worker_ids: ["worker-a"], revision: 1,
      created_at_ms: 100, updated_at_ms: 110, last_error: null },
    { scope_id: "fleet-a", operation_id: "op-2", phase: "needs-reconciliation", desired_workers: 5,
      previous_workers: 4, changed_worker_ids: [], revision: 2,
      created_at_ms: 200, updated_at_ms: 210, last_error: "provider timeout" }
  ];

  async connect(): Promise<SqlConnection> {
    return {
      query: async <Row>(sql: string, values: readonly unknown[] = []): Promise<SqlResult<Row>> => {
        this.statements.push({ sql, values });
        return { rows: this.rows.slice(0, Number(values[1])) as Row[], rowCount: Math.min(this.rows.length, Number(values[1])) };
      },
      release: () => { this.released += 1; }
    };
  }
}

describe("PostgresCapacityOperationStore recovery listing", () => {
  it("lists scoped non-terminal operations in stable oldest-first order", async () => {
    const pool = new RecoveryListPool();
    const store = new PostgresCapacityOperationStore(pool);
    const result = await store.listNonTerminal("fleet-a", 1);
    expect(result).toMatchObject([{ operationId: "op-1", phase: "provisioning", revision: 1 }]);
    expect(pool.statements[0]?.sql).toContain("phase NOT IN ('applied', 'failed')");
    expect(pool.statements[0]?.sql).toContain("ORDER BY created_at ASC, operation_id ASC LIMIT $2");
    expect(pool.statements[0]?.values).toEqual(["fleet-a", 1]);
    expect(pool.released).toBe(1);
  });

  it("rejects invalid scopes and out-of-range limits before querying", async () => {
    const pool = new RecoveryListPool();
    const store = new PostgresCapacityOperationStore(pool);
    await expect(store.listNonTerminal("../unsafe")).rejects.toThrow();
    await expect(store.listNonTerminal("fleet-a", 501)).rejects.toThrow(/limit/);
    expect(pool.statements).toHaveLength(0);
  });
});
