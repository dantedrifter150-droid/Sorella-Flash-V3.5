import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectFile } from "./contracts.js";
import { ChangeSetValidationError, normalizeProjectPath } from "./change-set.js";

export interface ProjectWorkspace {
  id: string;
  name: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  files: ProjectFile[];
}

export interface CreateWorkspaceInput {
  id: string;
  name: string;
  files?: ProjectFile[];
}

export interface SaveWorkspaceInput {
  workspace: ProjectWorkspace;
  expectedRevision: number;
}

export interface ProjectWorkspaceStore {
  create(input: CreateWorkspaceInput): Promise<ProjectWorkspace>;
  get(projectId: string): Promise<ProjectWorkspace | null>;
  list(): Promise<ProjectWorkspace[]>;
  save(input: SaveWorkspaceInput): Promise<ProjectWorkspace>;
  delete(projectId: string, expectedRevision: number): Promise<void>;
}

export class WorkspaceStoreError extends Error {
  constructor(
    message: string,
    public readonly code: "NOT_FOUND" | "ALREADY_EXISTS" | "REVISION_CONFLICT" | "INVALID_WORKSPACE" | "IO_ERROR"
  ) {
    super(message);
    this.name = "WorkspaceStoreError";
  }
}

const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_WORKSPACE_BYTES = 20_000_000;

function validateProjectId(projectId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(projectId)) {
    throw new WorkspaceStoreError("Project ID contains unsupported characters.", "INVALID_WORKSPACE");
  }
  return projectId;
}

function validateWorkspace(workspace: ProjectWorkspace): void {
  validateProjectId(workspace.id);
  if (!workspace.name.trim() || workspace.name.length > 160) {
    throw new WorkspaceStoreError("Workspace name must contain 1–160 characters.", "INVALID_WORKSPACE");
  }
  if (!Number.isInteger(workspace.revision) || workspace.revision < 0) {
    throw new WorkspaceStoreError("Workspace revision must be a non-negative integer.", "INVALID_WORKSPACE");
  }
  if (!Array.isArray(workspace.files) || workspace.files.length > MAX_FILES) {
    throw new WorkspaceStoreError(`Workspace may contain at most ${MAX_FILES} files.`, "INVALID_WORKSPACE");
  }

  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of workspace.files) {
    let path: string;
    try {
      path = normalizeProjectPath(file.path);
    } catch (error) {
      if (error instanceof ChangeSetValidationError) {
        throw new WorkspaceStoreError(error.message, "INVALID_WORKSPACE");
      }
      throw error;
    }
    if (seen.has(path)) {
      throw new WorkspaceStoreError(`Duplicate project file path: ${path}`, "INVALID_WORKSPACE");
    }
    seen.add(path);
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > MAX_FILE_BYTES) {
      throw new WorkspaceStoreError(`File exceeds the ${MAX_FILE_BYTES} byte limit: ${path}`, "INVALID_WORKSPACE");
    }
    totalBytes += bytes;
  }
  if (totalBytes > MAX_WORKSPACE_BYTES) {
    throw new WorkspaceStoreError("Workspace exceeds the 20 MB content limit.", "INVALID_WORKSPACE");
  }
}

/**
 * Server-side JSON workspace persistence.
 * Writes are atomic within one process and use revision checks to prevent stale updates.
 * For multi-instance deployments, replace this adapter with a database-backed implementation.
 */
export class JsonFileProjectWorkspaceStore implements ProjectWorkspaceStore {
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly rootDirectory: string) {
    if (!rootDirectory.trim()) throw new WorkspaceStoreError("A storage directory is required.", "INVALID_WORKSPACE");
  }

  async create(input: CreateWorkspaceInput): Promise<ProjectWorkspace> {
    const id = validateProjectId(input.id);
    return this.withLock(id, async () => {
      const existing = await this.read(id);
      if (existing) throw new WorkspaceStoreError(`Workspace already exists: ${id}`, "ALREADY_EXISTS");
      const timestamp = new Date().toISOString();
      const workspace: ProjectWorkspace = {
        id,
        name: input.name,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        files: input.files ?? []
      };
      validateWorkspace(workspace);
      await this.write(workspace);
      return workspace;
    });
  }

  async get(projectId: string): Promise<ProjectWorkspace | null> {
    return this.read(validateProjectId(projectId));
  }

  async list(): Promise<ProjectWorkspace[]> {
    await mkdir(this.rootDirectory, { recursive: true });
    const entries = await readdir(this.rootDirectory, { withFileTypes: true });
    const workspaces: ProjectWorkspace[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}\.json$/.test(entry.name)) continue;
      const workspace = await this.read(entry.name.slice(0, -5));
      if (workspace) workspaces.push(workspace);
    }
    return workspaces.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(input: SaveWorkspaceInput): Promise<ProjectWorkspace> {
    const id = validateProjectId(input.workspace.id);
    return this.withLock(id, async () => {
      const current = await this.read(id);
      if (!current) throw new WorkspaceStoreError(`Workspace not found: ${id}`, "NOT_FOUND");
      if (current.revision !== input.expectedRevision) {
        throw new WorkspaceStoreError(
          `Revision conflict for ${id}: expected ${input.expectedRevision}, current ${current.revision}.`,
          "REVISION_CONFLICT"
        );
      }
      const next: ProjectWorkspace = {
        ...input.workspace,
        id,
        revision: current.revision + 1,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString()
      };
      validateWorkspace(next);
      await this.write(next);
      return next;
    });
  }

  async delete(projectId: string, expectedRevision: number): Promise<void> {
    const id = validateProjectId(projectId);
    await this.withLock(id, async () => {
      const current = await this.read(id);
      if (!current) throw new WorkspaceStoreError(`Workspace not found: ${id}`, "NOT_FOUND");
      if (current.revision !== expectedRevision) {
        throw new WorkspaceStoreError("Revision conflict; reload before deleting this workspace.", "REVISION_CONFLICT");
      }
      await rm(this.filePath(id), { force: true });
    });
  }

  private async read(id: string): Promise<ProjectWorkspace | null> {
    try {
      const raw = await readFile(this.filePath(id), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !("id" in parsed) || !("files" in parsed)) {
        throw new WorkspaceStoreError(`Stored workspace is malformed: ${id}`, "IO_ERROR");
      }
      const workspace = parsed as ProjectWorkspace;
      validateWorkspace(workspace);
      if (workspace.id !== id) throw new WorkspaceStoreError("Workspace identity mismatch.", "IO_ERROR");
      return workspace;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      if (error instanceof WorkspaceStoreError) throw error;
      throw new WorkspaceStoreError(
        `Unable to read workspace ${id}: ${error instanceof Error ? error.message : "unknown error"}`,
        "IO_ERROR"
      );
    }
  }

  private async write(workspace: ProjectWorkspace): Promise<void> {
    await mkdir(this.rootDirectory, { recursive: true });
    const destination = this.filePath(workspace.id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(workspace), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new WorkspaceStoreError(
        `Unable to persist workspace ${workspace.id}: ${error instanceof Error ? error.message : "unknown error"}`,
        "IO_ERROR"
      );
    }
  }

  private filePath(id: string): string {
    return join(this.rootDirectory, `${validateProjectId(id)}.json`);
  }

  private async withLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.locks.set(id, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(id) === current) this.locks.delete(id);
    }
  }
}
