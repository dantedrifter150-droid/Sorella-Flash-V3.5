import type { AgentPlan, AgentResult, FileChange, ProjectFile } from "./contracts.js";

export type ChangeKind = "create" | "update";

export interface PlannedFileChange {
  path: string;
  kind: ChangeKind;
  reason: string;
  before: string | null;
  after: string;
  baseHash: string | null;
  proposedHash: string;
}

export interface ChangeSetPreview {
  projectId: string;
  taskId: string;
  summary: string;
  changes: PlannedFileChange[];
  warnings: string[];
  createdAt: string;
}

export interface ChangeSetInput {
  projectId: string;
  taskId: string;
  plan: AgentPlan;
  result: AgentResult;
  currentFiles: ProjectFile[];
  createdAt?: string;
}

export interface ProjectVersion {
  id: string;
  projectId: string;
  taskId: string;
  parentVersionId: string | null;
  createdAt: string;
  changeSet: ChangeSetPreview;
}

export interface ProjectVersionStore {
  save(version: ProjectVersion): Promise<void>;
  get(versionId: string): Promise<ProjectVersion | null>;
  list(projectId: string): Promise<ProjectVersion[]>;
}

export class ChangeSetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeSetValidationError";
  }
}

/** Normalize repository-relative paths and reject traversal or ambiguous paths. */
export function normalizeProjectPath(input: string): string {
  if (!input || input.includes("\\0") || /[\\u0000-\\u001f\\u007f]/.test(input)) {
    throw new ChangeSetValidationError("File paths must be non-empty and contain no control characters.");
  }

  const path = input.replaceAll("\\\\", "/");
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) {
    throw new ChangeSetValidationError(`Absolute file paths are not allowed: ${input}`);
  }

  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new ChangeSetValidationError(`Unsafe or ambiguous file path: ${input}`);
  }
  return parts.join("/");
}

/** Small deterministic fingerprint used for stale-preview detection, not cryptographic security. */
export function fingerprintContent(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function createChangeSetPreview(input: ChangeSetInput): ChangeSetPreview {
  if (!input.projectId.trim() || !input.taskId.trim()) {
    throw new ChangeSetValidationError("Project ID and task ID are required.");
  }

  const currentByPath = new Map<string, ProjectFile>();
  for (const file of input.currentFiles) {
    const path = normalizeProjectPath(file.path);
    if (currentByPath.has(path)) {
      throw new ChangeSetValidationError(`Project contains duplicate normalized path: ${path}`);
    }
    currentByPath.set(path, file);
  }

  const approvedPaths = new Set(input.plan.filesToChange.map(normalizeProjectPath));
  const seen = new Set<string>();
  const changes: PlannedFileChange[] = [];

  for (const change of input.result.changes) {
    const path = normalizeProjectPath(change.path);
    if (!approvedPaths.has(path)) {
      throw new ChangeSetValidationError(`Generated change was not approved by the plan: ${path}`);
    }
    if (seen.has(path)) {
      throw new ChangeSetValidationError(`Duplicate generated change: ${path}`);
    }
    if (typeof change.content !== "string") {
      throw new ChangeSetValidationError(`Generated content must be text: ${path}`);
    }
    seen.add(path);

    const existing = currentByPath.get(path);
    changes.push({
      path,
      kind: existing ? "update" : "create",
      reason: change.reason,
      before: existing?.content ?? null,
      after: change.content,
      baseHash: existing ? fingerprintContent(existing.content) : null,
      proposedHash: fingerprintContent(change.content)
    });
  }

  const warnings = input.plan.filesToChange
    .map(normalizeProjectPath)
    .filter((path) => !seen.has(path))
    .map((path) => `Planned file was not generated: ${path}`);

  return {
    projectId: input.projectId,
    taskId: input.taskId,
    summary: input.result.summary,
    changes,
    warnings,
    createdAt: input.createdAt ?? new Date().toISOString()
  };
}

/** Require a fresh preview against the current project snapshot before a future apply operation. */
export function assertPreviewIsCurrent(
  preview: ChangeSetPreview,
  currentFiles: ProjectFile[],
  explicitlyApproved: boolean
): void {
  if (!explicitlyApproved) {
    throw new ChangeSetValidationError("Change set must be explicitly approved before application.");
  }

  const currentByPath = new Map<string, ProjectFile>();
  for (const file of currentFiles) {
    const path = normalizeProjectPath(file.path);
    if (currentByPath.has(path)) {
      throw new ChangeSetValidationError(`Project contains duplicate normalized path: ${path}`);
    }
    currentByPath.set(path, file);
  }

  for (const change of preview.changes) {
    const current = currentByPath.get(change.path);
    if (change.baseHash === null) {
      if (current) {
        throw new ChangeSetValidationError(`Preview is stale; file now exists: ${change.path}`);
      }
    } else if (!current || fingerprintContent(current.content) !== change.baseHash) {
      throw new ChangeSetValidationError(`Preview is stale; file changed since preview: ${change.path}`);
    }
  }
}
