export interface WorkerAgentRunner {
  run(signal: AbortSignal): Promise<void>;
}

export interface WorkerAgentPoolOptions {
  workerIds: string[];
  createAgent(workerId: string): WorkerAgentRunner;
  onEvent?: (event: WorkerAgentPoolEvent) => void;
}

export type WorkerAgentPoolEvent =
  | { type: "pool-started"; workerIds: string[] }
  | { type: "worker-stopped"; workerId: string }
  | { type: "pool-stopped" };

/** Runs independent single-job agents under distinct worker identities for safe bounded concurrency. */
export class WorkerAgentPool {
  private readonly workerIds: string[];

  constructor(private readonly options: WorkerAgentPoolOptions) {
    const ids = options.workerIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 32 ||
      ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 200) ||
      new Set(ids).size !== ids.length) {
      throw new Error("Worker pool requires 1–32 unique, valid worker IDs.");
    }
    this.workerIds = [...ids];
  }

  /** Starts one independent agent per identity and resolves only after every agent drains. */
  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.options.onEvent?.({ type: "pool-started", workerIds: [...this.workerIds] });
    try {
      const results = await Promise.allSettled(this.workerIds.map(async (workerId) => {
        const agent = this.options.createAgent(workerId);
        try {
          await agent.run(controller.signal);
        } finally {
          this.options.onEvent?.({ type: "worker-stopped", workerId });
        }
      }));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) throw failed.reason;
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      this.options.onEvent?.({ type: "pool-stopped" });
    }
  }
}
