import type {
  AgentRequest,
  AgentResult,
  SorellaModelAdapter,
  TaskSnapshot,
  TaskStore,
} from "./contracts.js";

export interface RunTaskInput extends AgentRequest {
  taskId: string;
}

export class SorellaOrchestrator {
  constructor(
    private readonly model: SorellaModelAdapter,
    private readonly store: TaskStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(input: RunTaskInput): Promise<TaskSnapshot> {
    const timestamp = this.now().toISOString();
    const task: TaskSnapshot = {
      id: input.taskId,
      projectId: input.projectId,
      prompt: input.prompt,
      status: "planning",
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    await this.store.save(task);

    try {
      this.assertRequest(input);
      const plan = await this.model.createPlan(input);
      task.plan = plan;
      task.status = "generating";
      task.updatedAt = this.now().toISOString();
      await this.store.save(task);

      const result = await this.model.generateChanges(input, plan);
      this.assertSafeChanges(result);
      task.result = result;
      task.status = "completed";
      task.updatedAt = this.now().toISOString();
      await this.store.save(task);
      return task;
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : "Unknown agent failure";
      task.updatedAt = this.now().toISOString();
      await this.store.save(task);
      return task;
    }
  }

  private assertRequest(input: RunTaskInput): void {
    if (!input.prompt.trim()) throw new Error("A non-empty prompt is required.");
    if (!input.projectId.trim()) throw new Error("A project ID is required.");
    if (!input.taskId.trim()) throw new Error("A task ID is required.");
  }

  private assertSafeChanges(result: AgentResult): void {
    const seen = new Set<string>();
    for (const change of result.changes) {
      const normalized = change.path.replaceAll("\\", "/");
      if (
        normalized.startsWith("/") ||
        normalized.split("/").some((part) => part === "..") ||
        normalized.includes("\0")
      ) {
        throw new Error(`Unsafe generated file path: ${change.path}`);
      }
      if (seen.has(normalized)) {
        throw new Error(`The model returned duplicate changes for: ${normalized}`);
      }
      seen.add(normalized);
    }
  }
}
