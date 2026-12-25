import type { SqlPool } from "./postgres-worker-queue-store.js";

/** Serializes capacity mutations for one fleet scope across API replicas. */
export interface WorkerCapacityLock {
  runExclusive<T>(scopeId: string, operation: () => Promise<T>): Promise<T>;
}

/**
 * PostgreSQL session advisory lock. The same dedicated connection holds the
 * lock for the entire async operation, so independent API replicas cannot
 * simultaneously apply conflicting capacity evaluations for one scope.
 */
export class PostgresWorkerCapacityLock implements WorkerCapacityLock {
  constructor(private readonly pool: SqlPool) {
    if (!pool || typeof pool.connect !== "function") {
      throw new Error("PostgreSQL capacity lock requires a SQL connection pool.");
    }
  }

  async runExclusive<T>(scopeId: string, operation: () => Promise<T>): Promise<T> {
    if (typeof scopeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(scopeId) ||
        typeof operation !== "function") {
      throw new Error("Capacity lock scope or operation is invalid.");
    }
    const connection = await this.pool.connect();
    let acquired = false;
    try {
      await connection.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`sorella-capacity:${scopeId}`]);
      acquired = true;
      return await operation();
    } finally {
      try {
        if (acquired) {
          await connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`sorella-capacity:${scopeId}`]);
        }
      } finally {
        connection.release();
      }
    }
  }
}

/** Test/local-only lock. It coordinates one process, not multiple replicas. */
export class InMemoryWorkerCapacityLock implements WorkerCapacityLock {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(scopeId: string, operation: () => Promise<T>): Promise<T> {
    if (typeof scopeId !== "string" || !scopeId.trim() || typeof operation !== "function") {
      throw new Error("Capacity lock scope or operation is invalid.");
    }
    const previous = this.tails.get(scopeId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.tails.set(scopeId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.tails.get(scopeId) === current) this.tails.delete(scopeId);
    }
  }
}
