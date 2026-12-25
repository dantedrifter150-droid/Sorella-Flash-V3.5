import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppliedChangeSet } from "./change-application.js";
import type { ChangeSetPreview } from "./change-set.js";

export interface StoredPreview {
  id: string;
  ownerId: string;
  projectId: string;
  baseRevision: number;
  preview: ChangeSetPreview;
  createdAt: number;
}

export interface StoredApplication {
  id: string;
  ownerId: string;
  applied: AppliedChangeSet;
}

export interface BuildStateStore {
  getPreview(id: string): Promise<StoredPreview | null>;
  savePreview(record: StoredPreview): Promise<void>;
  deletePreview(id: string): Promise<void>;
  getApplication(id: string): Promise<StoredApplication | null>;
  saveApplication(record: StoredApplication): Promise<void>;
  deleteApplication(id: string): Promise<void>;
}

function validateId(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("Build-state record ID is invalid.");
  }
  return id;
}

/** Default process-local adapter. Use a durable adapter for restart-safe deployments. */
export class InMemoryBuildStateStore implements BuildStateStore {
  private readonly previews = new Map<string, StoredPreview>();
  private readonly applications = new Map<string, StoredApplication>();

  async getPreview(id: string): Promise<StoredPreview | null> {
    const record = this.previews.get(validateId(id));
    return record ? structuredClone(record) : null;
  }
  async savePreview(record: StoredPreview): Promise<void> {
    this.previews.set(validateId(record.id), structuredClone(record));
  }
  async deletePreview(id: string): Promise<void> { this.previews.delete(validateId(id)); }
  async getApplication(id: string): Promise<StoredApplication | null> {
    const record = this.applications.get(validateId(id));
    return record ? structuredClone(record) : null;
  }
  async saveApplication(record: StoredApplication): Promise<void> {
    this.applications.set(validateId(record.id), structuredClone(record));
  }
  async deleteApplication(id: string): Promise<void> { this.applications.delete(validateId(id)); }
}

/**
 * Durable single-process JSON adapter. Atomic file replacement protects individual records.
 * Use a transactional database-backed implementation for multi-instance production deployments.
 */
export class JsonFileBuildStateStore implements BuildStateStore {
  constructor(private readonly rootDirectory: string) {
    if (!rootDirectory.trim()) throw new Error("A build-state storage directory is required.");
  }

  getPreview(id: string): Promise<StoredPreview | null> {
    return this.read<StoredPreview>("preview", id);
  }
  savePreview(record: StoredPreview): Promise<void> {
    return this.write("preview", record.id, record);
  }
  deletePreview(id: string): Promise<void> { return this.remove("preview", id); }
  getApplication(id: string): Promise<StoredApplication | null> {
    return this.read<StoredApplication>("application", id);
  }
  saveApplication(record: StoredApplication): Promise<void> {
    return this.write("application", record.id, record);
  }
  deleteApplication(id: string): Promise<void> { return this.remove("application", id); }

  private async read<T>(kind: "preview" | "application", id: string): Promise<T | null> {
    const path = this.filePath(kind, id);
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!value || typeof value !== "object" || !("id" in value) || value.id !== id) {
        throw new Error("Stored build-state record is malformed or has the wrong identity.");
      }
      return value as T;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  private async write<T>(kind: "preview" | "application", id: string, record: T): Promise<void> {
    const destination = this.filePath(kind, id);
    await mkdir(this.rootDirectory, { recursive: true });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async remove(kind: "preview" | "application", id: string): Promise<void> {
    await rm(this.filePath(kind, id), { force: true });
  }

  private filePath(kind: "preview" | "application", id: string): string {
    return join(this.rootDirectory, `${kind}-${validateId(id)}.json`);
  }
}
