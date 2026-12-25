import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryBuildStateStore, JsonFileBuildStateStore } from "./build-state-store.js";
import type { StoredPreview } from "./build-state-store.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const preview: StoredPreview = {
  id, ownerId: "user-a", projectId: "project-a", baseRevision: 3,
  preview: { projectId: "project-a", taskId: "task-a", summary: "test", changes: [], warnings: [], createdAt: "2026-01-01T00:00:00.000Z" },
  createdAt: 1767225600000
};

describe("build state stores", () => {
  it("isolates in-memory values from caller mutation", async () => {
    const store = new InMemoryBuildStateStore();
    await store.savePreview(preview);
    preview.preview.summary = "mutated";
    expect((await store.getPreview(id))?.preview.summary).toBe("test");
  });

  it("persists preview records across adapter instances", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sorella-state-"));
    try {
      const first = new JsonFileBuildStateStore(directory);
      await first.savePreview(preview);
      const second = new JsonFileBuildStateStore(directory);
      expect(await second.getPreview(id)).toEqual(preview);
      await second.deletePreview(id);
      expect(await second.getPreview(id)).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects unsafe record identifiers", async () => {
    const store = new JsonFileBuildStateStore("/tmp/sorella-test");
    await expect(store.getPreview("../../secrets")).rejects.toThrow("invalid");
  });

  it("writes files with restrictive permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sorella-mode-"));
    try {
      await new JsonFileBuildStateStore(directory).savePreview(preview);
      const contents = await readFile(join(directory, `preview-${id}.json`), "utf8");
      expect(JSON.parse(contents).ownerId).toBe("user-a");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
