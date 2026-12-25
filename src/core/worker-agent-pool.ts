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
      new Set(ids).size !== ids.length || typeof options.createAgent !== "function") {
      throw new Error("Worker pool requires 1–32 unique, valid worker IDs and an agent factory.");
    }
    this.workerIds = [...ids];
  }

  /** Starts every configured worker; first failure aborts siblings and waits for all to drain. */
  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const emit = (event: WorkerAgentPoolEvent) => {
      try { this.options.onEvent?.(event); }
      catch { /* Observability callbacks must never compromise worker lifecycle control. */ }
    };
    signal.addEventListener("abort", abort, { once: true });
    emit({ type: "pool-started", workerIds: [...this.workerIds] });
    try {
      const results = await Promise.allSettled(this.workerIds.map(async (workerId) => {
        try {
          const agent = this.options.createAgent(workerId);
          if (!agent || typeof agent.run !== "function") {
            throw new Error(`Worker factory returned an invalid runner for '${workerId}'.`);
          }
          await agent.run(controller.signal);
        } catch (error) {
          // Fail fast: signal every sibling immediately, then await their graceful drain below.
          if (!controller.signal.aborted) controller.abort();
          throw error;
        } finally {
          emit({ type: "worker-stopped", workerId });
        }
      }));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      signal.removeEventListener("abort", abort);
      emit({ type: "pool-stopped" });
    }
  }
}
