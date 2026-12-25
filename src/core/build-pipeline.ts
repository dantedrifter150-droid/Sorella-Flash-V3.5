import type {
  AgentPlan,
  AgentResult,
  SorellaModelAdapter,
  TaskSnapshot,
  TaskStore
} from "./contracts.js";
import { createChangeSetPreview, type ChangeSetPreview } from "./change-set.js";
import { buildProjectContext, type ProjectContext } from "./context-builder.js";
import { analyzeRequest, type RequestAnalysis } from "./request-analyzer.js";
import type { ProjectWorkspaceStore } from "./project-workspace-store.js";

export interface BuildProjectInput {
  taskId: string;
  projectId: string;
  prompt: string;
}

export interface BuildPipelineResult {
  task: TaskSnapshot;
  analysis: RequestAnalysis;
  context: ProjectContext;
  preview: ChangeSetPreview;
}

export class BuildPipelineError extends Error {
  constructor(
    message: string,
    public readonly code: "INVALID_REQUEST" | "PROJECT_NOT_FOUND" | "MODEL_FAILURE" | "PREVIEW_FAILURE" | "STORAGE_FAILURE"
  ) {
    super(message);
    this.name = "BuildPipelineError";
  }
}

/**
 * Runs the website-building preparation pipeline and stops at a reviewable preview.
 * It deliberately does not apply changes; approval and application are separate actions.
 */
export class SorellaBuildPipeline {
  constructor(
    private readonly model: SorellaModelAdapter,
    private readonly workspaces: ProjectWorkspaceStore,
    private readonly tasks: TaskStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async prepare(input: BuildProjectInput): Promise<BuildPipelineResult> {
    if (!input.taskId.trim() || !input.projectId.trim() || !input.prompt.trim()) {
      throw new BuildPipelineError("Task ID, project ID, and prompt are required.", "INVALID_REQUEST");
    }

    let workspace;
    try {
      workspace = await this.workspaces.get(input.projectId);
    } catch (error) {
      throw new BuildPipelineError(
        error instanceof Error ? error.message : "Unable to load project workspace.",
        "STORAGE_FAILURE"
      );
    }
    if (!workspace) {
      throw new BuildPipelineError("Project workspace was not found.", "PROJECT_NOT_FOUND");
    }

    const createdAt = this.now().toISOString();
    const task: TaskSnapshot = {
      id: input.taskId,
      projectId: input.projectId,
      prompt: input.prompt,
      status: "planning",
      createdAt,
      updatedAt: createdAt
    };
    await this.saveTask(task);

    let analysis: RequestAnalysis | undefined;
    let context: ProjectContext | undefined;
    let plan: AgentPlan | undefined;
    let result: AgentResult | undefined;

    try {
      const request = {
        prompt: input.prompt,
        projectId: input.projectId,
        currentFiles: workspace.files
      };
      analysis = analyzeRequest(request);
      context = buildProjectContext(workspace.files, analysis);
      const modelRequest = { ...request, currentFiles: context.files };

      plan = await this.model.createPlan(modelRequest);
      task.plan = plan;
      task.status = "generating";
      task.updatedAt = this.now().toISOString();
      await this.saveTask(task);

      result = await this.model.generateChanges(modelRequest, plan);
      const preview = createChangeSetPreview({
        projectId: workspace.id,
        taskId: input.taskId,
        plan,
        result,
        currentFiles: workspace.files,
        createdAt: this.now().toISOString()
      });

      task.result = result;
      task.status = "completed";
      task.updatedAt = this.now().toISOString();
      await this.saveTask(task);

      return { task, analysis, context, preview };
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : "Unknown build pipeline failure.";
      task.updatedAt = this.now().toISOString();
      await this.saveTask(task);
      const code = plan && result ? "PREVIEW_FAILURE" : "MODEL_FAILURE";
      throw new BuildPipelineError(task.error, code);
    }
  }

  private async saveTask(task: TaskSnapshot): Promise<void> {
    try {
      await this.tasks.save({ ...task });
    } catch (error) {
      throw new BuildPipelineError(
        error instanceof Error ? error.message : "Unable to save task state.",
        "STORAGE_FAILURE"
      );
    }
  }
}
