import { randomUUID } from "node:crypto";
import type { BuildStateStore, StoredApplication, StoredPreview } from "./build-state-store.js";
import { InMemoryBuildStateStore } from "./build-state-store.js";
import type { BuildPipelineResult, SorellaBuildPipeline } from "./build-pipeline.js";
import { applyApprovedChangeSet, ChangeApplicationError, rollbackAppliedChangeSet, type AppliedChangeSet } from "./change-application.js";
import type { ChangeSetPreview } from "./change-set.js";
import type { ProjectWorkspace, ProjectWorkspaceStore } from "./project-workspace-store.js";

export type ProjectPermission = "read" | "build" | "apply" | "rollback";

export interface ApiIdentity {
  userId: string;
}

export interface ProjectAccessPolicy {
  /** Must verify that identity owns or has the requested permission on this project. */
  canAccess(identity: ApiIdentity, projectId: string, permission: ProjectPermission): Promise<boolean>;
}

export interface PrepareBuildApiInput {
  projectId: string;
  prompt: string;
}

interface LegacyStoredPreview {
  id: string;
  ownerId: string;
  projectId: string;
  baseRevision: number;
  preview: ChangeSetPreview;
  createdAt: number;
}

interface LegacyStoredApplication {
  id: string;
  ownerId: string;
  applied: AppliedChangeSet;
}

/** Safe, framework-neutral application service for a WebForge HTTP adapter. */
export class BuildApiError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 401 | 403 | 404 | 409 | 500,
    public readonly code: string
  ) {
    super(message);
    this.name = "BuildApiError";
  }
}

export class SorellaBuildApi {
  constructor(
    private readonly pipeline: SorellaBuildPipeline,
    private readonly workspaces: ProjectWorkspaceStore,
    private readonly access: ProjectAccessPolicy,
    private readonly now: () => number = Date.now,
    private readonly state: BuildStateStore = new InMemoryBuildStateStore()
  ) {}

  async getProject(identity: ApiIdentity, projectId: string): Promise<ProjectWorkspace> {
    await this.requireAccess(identity, projectId, "read");
    const workspace = await this.workspaces.get(projectId);
    if (!workspace) throw new BuildApiError("Project not found.", 404, "PROJECT_NOT_FOUND");
    return workspace;
  }

  async prepareBuild(identity: ApiIdentity, input: PrepareBuildApiInput): Promise<{
    build: BuildPipelineResult;
    previewId: string;
    baseRevision: number;
  }> {
    if (!input.projectId?.trim() || !input.prompt?.trim()) {
      throw new BuildApiError("Project ID and prompt are required.", 400, "INVALID_REQUEST");
    }
    await this.requireAccess(identity, input.projectId, "build");
    const workspace = await this.workspaces.get(input.projectId);
    if (!workspace) throw new BuildApiError("Project not found.", 404, "PROJECT_NOT_FOUND");

    try {
      const build = await this.pipeline.prepare({
        taskId: randomUUID(),
        projectId: input.projectId,
        prompt: input.prompt
      });
      const previewId = randomUUID();
      await this.state.savePreview({
        id: previewId,
        ownerId: identity.userId,
        projectId: input.projectId,
        baseRevision: workspace.revision,
        preview: build.preview,
        createdAt: this.now()
      });
      return { build, previewId, baseRevision: workspace.revision };
    } catch (error) {
      throw new BuildApiError(
        error instanceof Error ? error.message : "Build preparation failed.",
        500,
        "BUILD_FAILED"
      );
    }
  }

  async applyPreview(
    identity: ApiIdentity,
    input: { previewId: string; explicitlyApproved: boolean; expectedRevision: number }
  ): Promise<{ applicationId: string; workspace: ProjectWorkspace }> {
    const stored = await this.state.getPreview(input.previewId);
    if (!stored) throw new BuildApiError("Preview not found or expired.", 404, "PREVIEW_NOT_FOUND");
    if (stored.ownerId !== identity.userId) {
      throw new BuildApiError("Preview does not belong to this user.", 404, "PREVIEW_NOT_FOUND");
    }
    await this.requireAccess(identity, stored.projectId, "apply");
    if (!input.explicitlyApproved) {
      throw new BuildApiError("Explicit approval is required.", 400, "APPROVAL_REQUIRED");
    }
    if (input.expectedRevision !== stored.baseRevision) {
      throw new BuildApiError("The reviewed project revision does not match this preview.", 409, "REVISION_CONFLICT");
    }

    try {
      const applied = await applyApprovedChangeSet({
        store: this.workspaces,
        preview: stored.preview,
        explicitlyApproved: true,
        expectedRevision: input.expectedRevision
      });
      const applicationId = randomUUID();
      await this.state.saveApplication({ id: applicationId, ownerId: identity.userId, applied });
      await this.state.deletePreview(input.previewId);
      return { applicationId, workspace: applied.updatedWorkspace };
    } catch (error) {
      if (error instanceof ChangeApplicationError) {
        throw new BuildApiError(error.message, error.code.includes("CONFLICT") || error.code === "REVISION_CONFLICT" || error.code === "STALE_PREVIEW" ? 409 : 400, error.code);
      }
      throw new BuildApiError("Unable to apply approved changes.", 500, "APPLY_FAILED");
    }
  }

  async rollback(
    identity: ApiIdentity,
    input: { applicationId: string; expectedCurrentRevision: number }
  ): Promise<ProjectWorkspace> {
    const stored = await this.state.getApplication(input.applicationId);
    if (!stored || stored.ownerId !== identity.userId) {
      throw new BuildApiError("Application not found.", 404, "APPLICATION_NOT_FOUND");
    }
    await this.requireAccess(identity, stored.applied.projectId, "rollback");
    try {
      const workspace = await rollbackAppliedChangeSet({
        store: this.workspaces,
        applied: stored.applied,
        expectedCurrentRevision: input.expectedCurrentRevision
      });
      await this.state.deleteApplication(input.applicationId);
      return workspace;
    } catch (error) {
      if (error instanceof ChangeApplicationError) {
        throw new BuildApiError(error.message, error.code.includes("CONFLICT") ? 409 : 500, error.code);
      }
      throw new BuildApiError("Unable to roll back the applied changes.", 500, "ROLLBACK_FAILED");
    }
  }

  private async requireAccess(identity: ApiIdentity, projectId: string, permission: ProjectPermission): Promise<void> {
    if (!identity?.userId?.trim()) throw new BuildApiError("Authentication is required.", 401, "UNAUTHENTICATED");
    if (!await this.access.canAccess(identity, projectId, permission)) {
      throw new BuildApiError("You do not have permission to access this project.", 403, "FORBIDDEN");
    }
  }
}
