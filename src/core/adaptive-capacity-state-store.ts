import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdaptiveCapacityState } from "./adaptive-capacity.js";

export interface StoredAdaptiveCapacityState {
  scopeId: string;
  state: AdaptiveCapacityState;
  revision: number;
  updatedAt: number;
}

export class AdaptiveCapacityRevisionConflictError extends Error {
  constructor() { super("Adaptive capacity state revision conflict."); this.name = "AdaptiveCapacityRevisionConflictError"; }
}

export interface AdaptiveCapacityStateStore {
  get(scopeId: string): Promise<StoredAdaptiveCapacityState | null>;
  save(record: StoredAdaptiveCapacityState, expectedRevision?: number): Promise<void>;
  delete(scopeId: string): Promise<void>;
}

function validateScopeId(scopeId: string): string {
  if (typeof scopeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(scopeId)) {
    throw new Error("Adaptive capacity scope ID is invalid.");
  }
  return scopeId;
}

function validateRecord(record: StoredAdaptiveCapacityState): void {
  validateScopeId(record?.scopeId);
  if (!Number.isSafeInteger(record.revision) || record.revision < 0 ||
      !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0) {
    throw new Error("Adaptive capacity record metadata is invalid.");
  }
  const up = record.state?.scaleUp;
  const down = record.state?.scaleDown;
  if (!up || !down ||
      !validNullableTimestamp(up.lastEvaluatedSampleAt) ||
      !validNullableTimestamp(up.lastScaleUpAt) ||
      !Number.isSafeInteger(up.consecutiveScaleUpSignals) || up.consecutiveScaleUpSignals < 0 ||
      !validNullableTimestamp(down.lastEvaluatedSampleAt) ||
      !validNullableTimestamp(down.lowLoadSince) ||
      !validNullableTimestamp(down.lastScaleDownAt) ||
      !Number.isSafeInteger(down.consecutiveLowLoadSignals) || down.consecutiveLowLoadSignals < 0) {
    throw new Error("Adaptive capacity policy state is invalid.");
  }
}

function validNullableTimestamp(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

/** Process-local adapter for tests and single-process development. */
export class InMemoryAdaptiveCapacityStateStore implements AdaptiveCapacityStateStore {
  private readonly records = new Map<string, StoredAdaptiveCapacityState>();

  async get(scopeId: string): Promise<StoredAdaptiveCapacityState | null> {
    const record = this.records.get(validateScopeId(scopeId));
    return record ? structuredClone(record) : null;
  }
  async save(record: StoredAdaptiveCapacityState, expectedRevision?: number): Promise<void> {
    validateRecord(record);
    const current = this.records.get(record.scopeId);
    if (expectedRevision !== undefined && (current?.revision ?? -1) !== expectedRevision) {
      throw new AdaptiveCapacityRevisionConflictError();
    }
    if (current && record.revision <= current.revision) throw new Error("Adaptive capacity revision must increase.");
    this.records.set(record.scopeId, structuredClone(record));
  }
  async delete(scopeId: string): Promise<void> {
    this.records.delete(validateScopeId(scopeId));
  }
}

/**
 * Atomic JSON persistence for a single application process. For multi-instance
 * deployments, use a transactional database adapter with compare-and-swap revisions.
 */
export class JsonFileAdaptiveCapacityStateStore implements AdaptiveCapacityStateStore {
  constructor(private readonly rootDirectory: string) {
    if (typeof rootDirectory !== "string" || !rootDirectory.trim()) {
      throw new Error("An adaptive capacity state directory is required.");
    }
  }

  async get(scopeId: string): Promise<StoredAdaptiveCapacityState | null> {
    const id = validateScopeId(scopeId);
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath(id), "utf8"));
      if (!parsed || typeof parsed !== "object" || !("scopeId" in parsed) ||
          parsed.scopeId !== id) {
        throw new Error("Stored adaptive capacity state has an invalid identity.");
      }
      validateRecord(parsed as StoredAdaptiveCapacityState);
      return parsed as StoredAdaptiveCapacityState;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  async save(record: StoredAdaptiveCapacityState, expectedRevision?: number): Promise<void> {
    validateRecord(record);
    const current = await this.get(record.scopeId);
    if (expectedRevision !== undefined && (current?.revision ?? -1) !== expectedRevision) {
      throw new Error("Adaptive capacity state revision conflict.");
    }
    if (current && record.revision <= current.revision) throw new Error("Adaptive capacity revision must increase.");
    await mkdir(this.rootDirectory, { recursive: true });
    const destination = this.filePath(record.scopeId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async delete(scopeId: string): Promise<void> {
    await rm(this.filePath(validateScopeId(scopeId)), { force: true });
  }

  private filePath(scopeId: string): string {
    return join(this.rootDirectory, `adaptive-capacity-${scopeId}.json`);
  }
}
