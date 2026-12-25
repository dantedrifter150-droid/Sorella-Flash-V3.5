import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentPlan, AgentResult } from "./contracts.js";
import { createChangeSetPreview } from "./change-set.js";
import { applyApprovedChangeSet, rollbackAppliedChangeSet } from "./change-application.js";
import { JsonFileProjectWorkspaceStore } from "./project-workspace-store.js";

const directories: string[] = [];
async function makeStore() {
  const directory = await mkdtemp(join(tmpdir(), "sorella-apply-"));
  directories.push(directory);
  const store = new JsonFileProjectWorkspaceStore(directory);
  const workspace = await store.create({
    id: "site-demo",
    name: "Demo site",
    files: [{ path: "index.html", content: "<h1>Old</h1>" }]
  });
  return { store, workspace };
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function previewFor(projectId = "site-demo") {
  const plan: AgentPlan = {
    summary: "Update the site",
    steps: ["Update homepage", "Add stylesheet"],
    filesToChange: ["index.html", "styles.css"],
    risks: []
  };
  const result: AgentResult = {
    summary: "Homepage updated",
    changes: [
      { path: "index.html", content: "<h1>New</h1>", reason: "Improve heading" },
      { path: "styles.css", content: "body { margin: 0; }", reason: "Add base styles" }
    ],
    notes: []
  };
  return createChangeSetPreview({
    projectId, taskId: "task-1", plan, result,
    currentFiles: [{ path: "index.html", content: "<h1>Old</h1>" }]
  });
}

describe("approved change application", () => {
  it("applies updates and creates files in one revision", async () => {
    const { store, workspace } = await makeStore();
    const applied = await applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: true, expectedRevision: workspace.revision
    });
    expect(applied.appliedRevision).toBe(2);
    expect(applied.updatedWorkspace.files).toEqual([
      { path: "index.html", content: "<h1>New</h1>" },
      { path: "styles.css", content: "body { margin: 0; }" }
    ]);
    expect((await store.get("site-demo"))?.revision).toBe(2);
  });

  it("requires explicit approval", async () => {
    const { store, workspace } = await makeStore();
    await expect(applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: false, expectedRevision: workspace.revision
    })).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
  });

  it("rejects a preview for another project", async () => {
    const { store, workspace } = await makeStore();
    await expect(applyApprovedChangeSet({
      store, preview: previewFor("another-project"), explicitlyApproved: true,
      expectedRevision: workspace.revision
    })).rejects.toMatchObject({ code: "PROJECT_MISMATCH" });
  });

  it("rejects stale preview content and stale workspace revisions", async () => {
    const { store, workspace } = await makeStore();
    await store.save({
      workspace: { ...workspace, files: [{ path: "index.html", content: "<h1>Changed</h1>" }] },
      expectedRevision: workspace.revision
    });
    await expect(applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: true, expectedRevision: workspace.revision
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    const current = await store.get("site-demo");
    await expect(applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: true, expectedRevision: current!.revision
    })).rejects.toMatchObject({ code: "STALE_PREVIEW" });
  });

  it("rejects tampered proposed content", async () => {
    const { store, workspace } = await makeStore();
    const preview = previewFor();
    preview.changes[0]!.after = "<h1>Tampered</h1>";
    await expect(applyApprovedChangeSet({
      store, preview, explicitlyApproved: true, expectedRevision: workspace.revision
    })).rejects.toMatchObject({ code: "INVALID_PREVIEW" });
  });

  it("rolls back an applied change set to the exact prior files", async () => {
    const { store, workspace } = await makeStore();
    const applied = await applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: true, expectedRevision: workspace.revision
    });
    const restored = await rollbackAppliedChangeSet({
      store, applied, expectedCurrentRevision: applied.appliedRevision
    });
    expect(restored.revision).toBe(3);
    expect(restored.files).toEqual([{ path: "index.html", content: "<h1>Old</h1>" }]);
  });

  it("refuses rollback after another edit", async () => {
    const { store, workspace } = await makeStore();
    const applied = await applyApprovedChangeSet({
      store, preview: previewFor(), explicitlyApproved: true, expectedRevision: workspace.revision
    });
    const current = await store.get("site-demo");
    await store.save({ workspace: { ...current!, name: "Later edit" }, expectedRevision: current!.revision });
    await expect(rollbackAppliedChangeSet({
      store, applied, expectedCurrentRevision: applied.appliedRevision
    })).rejects.toMatchObject({ code: "ROLLBACK_CONFLICT" });
  });
});
