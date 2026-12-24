export type TaskStatus = "queued" | "planning" | "generating" | "completed" | "failed";

export interface ProjectFile {
  path: string;
  content: string;
}

export interface FileChange {
  path: string;
  content: string;
  reason: string;
}

export interface AgentPlan {
  summary: string;
  steps: string[];
  filesToChange: string[];
  risks: string[];
}

export interface AgentRequest {
  prompt: string;
  projectId: string;
  currentFiles: ProjectFile[];
}

export interface AgentResult {
  summary: string;
  changes: FileChange[];
  notes: string[];
}

export interface SorellaModelAdapter {
  createPlan(request: AgentRequest): Promise<AgentPlan>;
  generateChanges(request: AgentRequest, plan: AgentPlan): Promise<AgentResult>;
}

export interface TaskSnapshot {
  id: string;
  projectId: string;
  prompt: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  plan?: AgentPlan;
  result?: AgentResult;
  error?: string;
}

export interface TaskStore {
  save(task: TaskSnapshot): Promise<void>;
}
