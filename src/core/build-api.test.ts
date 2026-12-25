import { describe, expect, it } from "vitest";
import { SorellaBuildApi, BuildApiError, type ProjectAccessPolicy } from "./build-api.js";
import type { SorellaBuildPipeline } from "./build-pipeline.js";
import type { ProjectWorkspace, ProjectWorkspaceStore } from "./project-workspace-store.js";

function setup(allowed = true) {
  let workspace: ProjectWorkspace = {
    id: "project_1",
    name: "Demo",
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "index.html", content: "<h1>Old</h1>" }]
  };
  const store: ProjectWorkspaceStore = {
    async create() { return workspace; },
    async get(id) { return id === workspace.id ? structuredClone(workspace) : null; },
    async list() { return [structuredClone(workspace)]; },
    async save(input) {
      if (input.expectedRevision !== workspace.revision) throw new Error("revision conflict");
      workspace = { ...input.workspace, revision: workspace.revision + 1 };
      return structuredClone(workspace);
    },
    async delete() { workspace = { ...workspace, files: [] }; }
  };
  const preview = {
    projectId: "project_1",
    taskId: "task_1",
    summary: "Update heading",
    changes: [{
      path: "index.html",
      kind: "update" as const,
      reason: "Update title",
      before: "<h1>Old</h1>",
      after: "<h1>New</h1>",
      baseHash: "d6c3a1a5",
      proposedHash: "00000000"
    }],
    warnings: [],
    createdAt: "2026-01-01T00:00:00.000Z"
  };
  // Use the real content fingerprints so the application layer can verify the preview.
  const { fingerprintContent } = requireChangeSet();
  preview.changes[0]!.baseHash = fingerprintContent("<h1>Old</h1>");
  preview.changes[0]!.proposedHash = fingerprintContent("<h1>New</h1>");
  const pipeline = {
    async prepare() {
      return {
        task: { id: "task_1", projectId: "project_1", prompt: "Update heading", status: "completed", createdAt: "", updatedAt: "" },
        analysis: {} as never,
        context: {} as never,
        preview
      };
    }
  } as unknown as SorellaBuildPipeline;
  const policy: ProjectAccessPolicy = {
    async canAccess() { return allowed; }
  };
  return { api: new SorellaBuildApi(pipeline, store, policy), store };
}

function requireChangeSet() {
  return { fingerprintContent: (content: string) => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < content.length; i += 1) {
      hash ^= content.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }};
}

describe("SorellaBuildApi", () => {
  it("rejects project access when the policy denies permission", async () => {
    const { api } = setup(false);
    await expect(api.getProject({ userId: "user-a" }, "project_1"))
      .rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("requires an authenticated identity", async () => {
    const { api } = setup();
    await expect(api.getProject({ userId: "" }, "project_1"))
      .rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  it("binds a preview to its creating user and requires explicit approval", async () => {
    const { api } = setup();
    const prepared = await api.prepareBuild({ userId: "user-a" }, {
      projectId: "project_1",
      prompt: "Update heading"
    });
    await expect(api.applyPreview({ userId: "user-b" }, {
      previewId: prepared.previewId,
      explicitlyApproved: true,
      expectedRevision: prepared.baseRevision
    })).rejects.toMatchObject({ status: 404, code: "PREVIEW_NOT_FOUND" });
    await expect(api.applyPreview({ userId: "user-a" }, {
      previewId: prepared.previewId,
      explicitlyApproved: false,
      expectedRevision: prepared.baseRevision
    })).rejects.toMatchObject({ status: 400, code: "APPROVAL_REQUIRED" });
  });
});
