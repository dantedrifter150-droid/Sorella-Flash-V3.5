import { describe, expect, it } from "vitest";
import {
  InMemoryWorkerCapacityLock,
  PostgresWorkerCapacityLock
} from "./worker-capacity-lock.js";
import type { SqlConnection, SqlPool, SqlResult } from "./postgres-worker-queue-store.js";

class FakeConnection implements SqlConnection {
  statements: string[] = [];
  released = false;
  async query<Row>(sql: string): Promise<SqlResult<Row>> {
    this.statements.push(sql);
    return { rows: [], rowCount: 1 };
  }
  release(): void { this.released = true; }
}

class FakePool implements SqlPool {
  readonly connection = new FakeConnection();
  async connect(): Promise<SqlConnection> { return this.connection; }
}

describe("WorkerCapacityLock", () => {
  it("serializes overlapping operations within one in-memory fleet scope", async () => {
    const lock = new InMemoryWorkerCapacityLock();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = lock.runExclusive("fleet-a", async () => {
      order.push("first-start");
      await gate;
      order.push("first-end");
    });
    const second = lock.runExclusive("fleet-a", async () => { order.push("second"); });
    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("allows independent fleet scopes to execute concurrently", async () => {
    const lock = new InMemoryWorkerCapacityLock();
    const order: string[] = [];
    await Promise.all([
      lock.runExclusive("fleet-a", async () => { order.push("a"); }),
      lock.runExclusive("fleet-b", async () => { order.push("b"); })
    ]);
    expect(order).toHaveLength(2);
    expect(new Set(order)).toEqual(new Set(["a", "b"]));
  });

  it("uses a PostgreSQL session advisory lock and always unlocks/releases", async () => {
    const pool = new FakePool();
    const lock = new PostgresWorkerCapacityLock(pool);
    const result = await lock.runExclusive("production", async () => "complete");
    expect(result).toBe("complete");
    expect(pool.connection.statements).toHaveLength(2);
    expect(pool.connection.statements[0]).toContain("pg_advisory_lock");
    expect(pool.connection.statements[1]).toContain("pg_advisory_unlock");
    expect(pool.connection.released).toBe(true);
  });

  it("releases a PostgreSQL advisory lock when the protected operation fails", async () => {
    const pool = new FakePool();
    const lock = new PostgresWorkerCapacityLock(pool);
    await expect(lock.runExclusive("production", async () => { throw new Error("provider failure"); }))
      .rejects.toThrow("provider failure");
    expect(pool.connection.statements.some((sql) => sql.includes("pg_advisory_unlock"))).toBe(true);
    expect(pool.connection.released).toBe(true);
  });

  it("rejects invalid fleet scopes before acquiring a connection", async () => {
    const pool = new FakePool();
    const lock = new PostgresWorkerCapacityLock(pool);
    await expect(lock.runExclusive("../bad", async () => undefined)).rejects.toThrow();
    expect(pool.connection.statements).toHaveLength(0);
    expect(pool.connection.released).toBe(false);
  });
});
