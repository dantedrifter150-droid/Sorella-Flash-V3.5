import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JsonFileProjectWorkspaceStore,
  WorkspaceStoreError
} from "./project-workspace-store.js";

const directories: string[] = [];
async function makeStore() {
  const directory = await mkdtemp(join(tmpdir(), "sorella-workspaces-"));
  directories.push(directory);
  return new JsonFileProjectWorkspaceStore(directory);
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("JSON project workspace store", () => {
  it("creates, reads and lists persisted workspaces", async () => {
    const store = await makeStore();
    const created = await store.create({
      id: "demo-project",
      name: "Demo project",
      files: [{ path: "src/index.ts", content: "export {};" }]
    });
    expect(created.revision).toBe(1);
    expect(await store.get("demo-project")).toEqual(created);
    const reopenedStore = new JsonFileProjectWorkspaceStore(directories[0]!);
    expect(await reopenedStore.get("demo-project")).toEqual(created);
    expect((await store.list()).map((item) => item.id)).toEqual(["demo-project"]);
  });

  it("persists updates and increments revisions", async () => {
    const store = await makeStore();
    const created = await store.create({ id: "demo", name: "Demo" });
    const updated = await store.save({
      workspace: { ...created, name: "Updated", files: [{ path: "index.html", content: "<h1>Hello</h1>" }] },
      expectedRevision: 1
    });
    expect(updated.revision).toBe(2);
    expect((await store.get("demo"))?.name).toBe("Updated");
  });

  it("rejects stale writes and stale deletes", async () => {
    const store = await makeStore();
    const created = await store.create({ id: "demo", name: "Demo" });
    await store.save({ workspace: created, expectedRevision: 1 });
    await expect(store.save({ workspace: created, expectedRevision: 1 }))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(store.delete("demo", 1))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("serializes concurrent writes in one store instance", async () => {
    const store = await makeStore();
    const created = await store.create({ id: "demo", name: "Demo" });
    const results = await Promise.allSettled([
      store.save({ workspace: { ...created, name: "A" }, expectedRevision: 1 }),
      store.save({ workspace: { ...created, name: "B" }, expectedRevision: 1 })
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("rejects unsafe paths, duplicate files and oversized file content", async () => {
    const store = await makeStore();
    await expect(store.create({
      id: "bad-path", name: "Bad", files: [{ path: "../secret", content: "no" }]
    })).rejects.toBeInstanceOf(WorkspaceStoreError);
    await expect(store.create({
      id: "duplicates", name: "Bad", files: [
        { path: "src\\\\app.ts", content: "one" },
        { path: "src/app.ts", content: "two" }
      ]
    })).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    await expect(store.create({
      id: "too-large", name: "Bad", files: [{ path: "large.txt", content: "x".repeat(2_000_001) }]
    })).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
  });

  it("rejects path-like project IDs and detects malformed persisted JSON", async () => {
    const store = await makeStore();
    await expect(store.create({ id: "../outside", name: "Bad" }))
      .rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    await store.create({ id: "corrupt", name: "Corrupt" });
    const file = join(directories[directories.length - 1]!, "corrupt.json");
    await writeFile(file, "{broken", "utf8");
    await expect(store.get("corrupt")).rejects.toMatchObject({ code: "IO_ERROR" });
  });
});
