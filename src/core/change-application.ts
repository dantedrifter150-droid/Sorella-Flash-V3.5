import type { ProjectFile } from "./contracts.js";
import {
  assertPreviewIsCurrent,
  ChangeSetValidationError,
  fingerprintContent,
  normalizeProjectPath,
  type ChangeSetPreview
} from "./change-set.js";
import {
  WorkspaceStoreError,
  type ProjectWorkspace,
  type ProjectWorkspaceStore
} from "./project-workspace-store.js";

export interface ApplyChangeSetInput {
  store: ProjectWorkspaceStore;
  preview: ChangeSetPreview;
  /** Must be true only after a user explicitly approves this exact preview. */
  explicitlyApproved: boolean;
  /** Revision shown when the preview was reviewed. */
  expectedRevision: number;
}

export interface AppliedChangeSet {
  projectId: string;
  taskId: string;
  appliedRevision: number;
  previousFiles: ProjectFile[];
  updatedWorkspace: ProjectWorkspace;
}

export interface RollbackChangeSetInput {
  store: ProjectWorkspaceStore;
  applied: AppliedChangeSet;
  /** Current revision the caller expects to roll back. */
  expectedCurrentRevision: number;
}

export class ChangeApplicationError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "APPROVAL_REQUIRED"
      | "PROJECT_MISMATCH"
      | "REVISION_CONFLICT"
      | "STALE_PREVIEW"
      | "INVALID_PREVIEW"
      | "ROLLBACK_CONFLICT"
      | "STORAGE_ERROR"
  ) {
    super(message);
    this.name = "ChangeApplicationError";
  }
}

/** Applies a reviewed preview as one revision-checked workspace save. */
export async function applyApprovedChangeSet(
  input: ApplyChangeSetInput
): Promise<AppliedChangeSet> {
  if (!input.explicitlyApproved) {
    throw new ChangeApplicationError("Explicit approval is required.", "APPROVAL_REQUIRED");
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ChangeApplicationError("A valid reviewed workspace revision is required.", "INVALID_PREVIEW");
  }

  try {
    const workspace = await input.store.get(input.preview.projectId);
    if (!workspace) throw new ChangeApplicationError("Project workspace was not found.", "PROJECT_MISMATCH");
    if (workspace.id !== input.preview.projectId) {
      throw new ChangeApplicationError("Preview project does not match the workspace.", "PROJECT_MISMATCH");
    }
    if (workspace.revision !== input.expectedRevision) {
      throw new ChangeApplicationError("Workspace changed after this preview was reviewed.", "REVISION_CONFLICT");
    }

    assertPreviewIsCurrent(input.preview, workspace.files, true);
    const nextFiles = workspace.files.map((file) => ({ ...file }));
    const positions = new Map<string, number>();
    for (let index = 0; index < nextFiles.length; index += 1) {
      const path = normalizeProjectPath(nextFiles[index]!.path);
      if (positions.has(path)) throw new ChangeApplicationError("Workspace contains duplicate paths.", "INVALID_PREVIEW");
      positions.set(path, index);
    }

    const changedPaths = new Set<string>();
    for (const change of input.preview.changes) {
      const path = normalizeProjectPath(change.path);
      if (path !== change.path || changedPaths.has(path)) {
        throw new ChangeApplicationError("Preview contains a non-canonical or duplicate path.", "INVALID_PREVIEW");
      }
      changedPaths.add(path);
      if (fingerprintContent(change.after) !== change.proposedHash) {
        throw new ChangeApplicationError(`Proposed content fingerprint does not match: ${path}`, "INVALID_PREVIEW");
      }

      const position = positions.get(path);
      if (change.kind === "create") {
        if (change.before !== null || change.baseHash !== null || position !== undefined) {
          throw new ChangeApplicationError(`Create operation conflicts with an existing file: ${path}`, "INVALID_PREVIEW");
        }
        positions.set(path, nextFiles.length);
        nextFiles.push({ path, content: change.after });
      } else {
        if (change.before === null || change.baseHash === null || position === undefined) {
          throw new ChangeApplicationError(`Update operation is missing its original file: ${path}`, "INVALID_PREVIEW");
        }
        const current = nextFiles[position]!;
        if (current.content !== change.before || fingerprintContent(change.before) !== change.baseHash) {
          throw new ChangeApplicationError(`Update baseline is inconsistent: ${path}`, "INVALID_PREVIEW");
        }
        nextFiles[position] = { path, content: change.after };
      }
    }

    const updatedWorkspace = await input.store.save({
      workspace: { ...workspace, files: nextFiles },
      expectedRevision: input.expectedRevision
    });

    return {
      projectId: workspace.id,
      taskId: input.preview.taskId,
      appliedRevision: updatedWorkspace.revision,
      previousFiles: workspace.files.map((file) => ({ ...file })),
      updatedWorkspace
    };
  } catch (error) {
    if (error instanceof ChangeApplicationError) throw error;
    if (error instanceof ChangeSetValidationError) {
      throw new ChangeApplicationError(error.message, "STALE_PREVIEW");
    }
    if (error instanceof WorkspaceStoreError) {
      const code = error.code === "REVISION_CONFLICT" ? "REVISION_CONFLICT" : "STORAGE_ERROR";
      throw new ChangeApplicationError(error.message, code);
    }
    throw new ChangeApplicationError(
      error instanceof Error ? error.message : "Unable to apply project changes.",
      "STORAGE_ERROR"
    );
  }
}

/** Restores the exact pre-apply file snapshot, but only if no later revision exists. */
export async function rollbackAppliedChangeSet(
  input: RollbackChangeSetInput
): Promise<ProjectWorkspace> {
  if (input.expectedCurrentRevision !== input.applied.appliedRevision) {
    throw new ChangeApplicationError("Rollback revision does not match the applied revision.", "ROLLBACK_CONFLICT");
  }

  try {
    const current = await input.store.get(input.applied.projectId);
    if (!current) throw new ChangeApplicationError("Project workspace was not found.", "PROJECT_MISMATCH");
    if (current.revision !== input.expectedCurrentRevision) {
      throw new ChangeApplicationError("Project has changed since the change set was applied; refusing rollback.", "ROLLBACK_CONFLICT");
    }
    return await input.store.save({
      workspace: { ...current, files: input.applied.previousFiles.map((file) => ({ ...file })) },
      expectedRevision: input.expectedCurrentRevision
    });
  } catch (error) {
    if (error instanceof ChangeApplicationError) throw error;
    if (error instanceof WorkspaceStoreError) {
      const code = error.code === "REVISION_CONFLICT" ? "ROLLBACK_CONFLICT" : "STORAGE_ERROR";
      throw new ChangeApplicationError(error.message, code);
    }
    throw new ChangeApplicationError(
      error instanceof Error ? error.message : "Unable to roll back project changes.",
      "STORAGE_ERROR"
    );
  }
}
