import { describe, expect, it } from "vitest";
import type { AgentPlan, AgentResult, ProjectFile } from "./contracts.js";
import {
  assertPreviewIsCurrent,
  ChangeSetValidationError,
  createChangeSetPreview,
  fingerprintContent,
  normalizeProjectPath
} from "./change-set.js";

const plan: AgentPlan = {
  summary: "Update the landing page",
  steps: ["Improve hero section"],
  filesToChange: ["src/App.tsx", "src/styles.css"],
  risks: []
};
const result: AgentResult = {
  summary: "Updated the hero section",
  changes: [{ path: "src/App.tsx", content: "export default function App() {}", reason: "Replace hero layout" }],
  notes: []
};
const files: ProjectFile[] = [{ path: "src/App.tsx", content: "old app" }];

describe("project change sets", () => {
  it("creates a reviewable update preview with a baseline fingerprint", () => {
    const preview = createChangeSetPreview({
      projectId: "project-1", taskId: "task-1", plan, result, currentFiles: files,
      createdAt: "2026-12-24T00:00:00.000Z"
    });
    expect(preview.changes[0]).toMatchObject({
      path: "src/App.tsx", kind: "update", before: "old app",
      after: "export default function App() {}",
      baseHash: fingerprintContent("old app")
    });
    expect(preview.warnings).toEqual(["Planned file was not generated: src/styles.css"]);
  });

  it("rejects changes outside the approved plan", () => {
    expect(() => createChangeSetPreview({
      projectId: "p", taskId: "t", plan,
      result: { ...result, changes: [{ ...result.changes[0]!, path: "secrets.txt" }] },
      currentFiles: files
    })).toThrow(ChangeSetValidationError);
  });

  it("rejects duplicate paths after normalization", () => {
    expect(() => createChangeSetPreview({
      projectId: "p", taskId: "t", plan,
      result: { ...result, changes: [
        result.changes[0]!,
        { ...result.changes[0]!, path: "src\\App.tsx" }
      ] },
      currentFiles: files
    })).toThrow("Duplicate generated change");
  });

  it("rejects traversal, absolute and ambiguous paths", () => {
    for (const path of ["../outside.txt", "/etc/passwd", "C:\\temp\\file", "src//file.ts", "bad\\0path"]) {
      expect(() => normalizeProjectPath(path)).toThrow(ChangeSetValidationError);
    }
  });

  it("requires explicit approval and rejects stale project snapshots", () => {
    const preview = createChangeSetPreview({
      projectId: "p", taskId: "t", plan, result, currentFiles: files
    });
    expect(() => assertPreviewIsCurrent(preview, files, false)).toThrow("explicitly approved");
    expect(() => assertPreviewIsCurrent(preview, [{ path: "src/App.tsx", content: "changed" }], true))
      .toThrow("Preview is stale");
    expect(() => assertPreviewIsCurrent(preview, files, true)).not.toThrow();
  });

  it("detects a newly-created path appearing after preview", () => {
    const createPlan = { ...plan, filesToChange: ["new.ts"] };
    const createResult = { ...result, changes: [{ path: "new.ts", content: "hello", reason: "Add file" }] };
    const preview = createChangeSetPreview({
      projectId: "p", taskId: "t", plan: createPlan, result: createResult, currentFiles: []
    });
    expect(() => assertPreviewIsCurrent(preview, [{ path: "new.ts", content: "other" }], true))
      .toThrow("file now exists");
  });
});
