import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentPlan, AgentRequest, AgentResult, SorellaModelAdapter, TaskSnapshot, TaskStore } from "./contracts.js";
import { SorellaBuildPipeline } from "./build-pipeline.js";
import { JsonFileProjectWorkspaceStore } from "./project-workspace-store.js";

const directories: string[] = [];
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "sorella-pipeline-"));
  directories.push(directory);
  const workspaces = new JsonFileProjectWorkspaceStore(directory);
  const workspace = await workspaces.create({
    id: "pipeline-demo",
    name: "Pipeline demo",
    files: [
      { path: "index.html", content: "<h1>Starter</h1>" },
      { path: "src/app.ts", content: "export const app = true;" }
    ]
  });
  const saved: TaskSnapshot[] = [];
  const tasks: TaskStore = { save: async (task) => { saved.push(structuredClone(task)); } };
  return { workspaces, workspace, saved, tasks };
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const plan: AgentPlan = {
  summary: "Update the homepage",
  steps: ["Replace the starter heading"],
  filesToChange: ["index.html"],
  risks: []
};
const result: AgentResult = {
  summary: "Homepage heading updated",
  changes: [{ path: "index.html", content: "<h1>Welcome</h1>", reason: "Use a welcoming heading" }],
  notes: []
};
class MockModel implements SorellaModelAdapter {
  received: AgentRequest | undefined;
  constructor(private readonly failAt?: "plan" | "generate") {}
  async createPlan(request: AgentRequest): Promise<AgentPlan> {
    this.received = request;
    if (this.failAt === "plan") throw new Error("Planning provider failed");
    return plan;
  }
  async generateChanges(): Promise<AgentResult> {
    if (this.failAt === "generate") throw new Error("Generation provider failed");
    return result;
  }
}

describe("Sorella build pipeline", () => {
  it("connects analysis, focused context, model generation, and preview without applying", async () => {
    const { workspaces, workspace, saved, tasks } = await setup();
    const model = new MockModel();
    const pipeline = new SorellaBuildPipeline(model, workspaces, tasks);
    const output = await pipeline.prepare({
      taskId: "task-pipeline-1",
      projectId: workspace.id,
      prompt: "Update the homepage heading in HTML"
    });

    expect(output.analysis.intent).toBe("modify_website");
    expect(model.received?.currentFiles.length).toBeGreaterThan(0);
    expect(output.preview.changes).toHaveLength(1);
    expect(output.preview.changes[0]?.path).toBe("index.html");
    expect(output.task.status).toBe("completed");
    expect(saved.map((task) => task.status)).toEqual(["planning", "generating", "completed"]);
    expect((await workspaces.get(workspace.id))?.files).toEqual(workspace.files);
  });

  it("persists a failed task when the model fails", async () => {
    const { workspaces, workspace, saved, tasks } = await setup();
    const pipeline = new SorellaBuildPipeline(new MockModel("plan"), workspaces, tasks);
    await expect(pipeline.prepare({
      taskId: "task-pipeline-fail",
      projectId: workspace.id,
      prompt: "Build a landing page"
    })).rejects.toMatchObject({ code: "MODEL_FAILURE" });
    expect(saved.at(-1)?.status).toBe("failed");
    expect(saved.at(-1)?.error).toContain("Planning provider failed");
  });

  it("rejects missing projects before invoking the model", async () => {
    const { workspaces, tasks } = await setup();
    const model = new MockModel();
    const pipeline = new SorellaBuildPipeline(model, workspaces, tasks);
    await expect(pipeline.prepare({
      taskId: "task-missing",
      projectId: "missing-project",
      prompt: "Build a site"
    })).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
    expect(model.received).toBeUndefined();
  });

  it("rejects empty prompts", async () => {
    const { workspaces, tasks } = await setup();
    const pipeline = new SorellaBuildPipeline(new MockModel(), workspaces, tasks);
    await expect(pipeline.prepare({
      taskId: "task-empty",
      projectId: "pipeline-demo",
      prompt: "  "
    })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("fails safely when the model proposes a file outside its plan", async () => {
    const { workspaces, workspace, saved, tasks } = await setup();
    const invalidModel: SorellaModelAdapter = {
      createPlan: async () => plan,
      generateChanges: async () => ({
        ...result,
        changes: [{ path: "secret.txt", content: "not allowed", reason: "outside plan" }]
      })
    };
    const pipeline = new SorellaBuildPipeline(invalidModel, workspaces, tasks);
    await expect(pipeline.prepare({
      taskId: "task-invalid-preview",
      projectId: workspace.id,
      prompt: "Update homepage"
    })).rejects.toMatchObject({ code: "PREVIEW_FAILURE" });
    expect(saved.at(-1)?.status).toBe("failed");
    expect((await workspaces.get(workspace.id))?.files).toEqual(workspace.files);
  });
});
