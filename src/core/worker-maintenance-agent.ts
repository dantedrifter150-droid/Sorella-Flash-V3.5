export interface WorkerMaintenancePort {
  expireLeases(): Promise<{ requeued: number; failed: number; offlineWorkers: number }>;
  queueStats(): Promise<unknown>;
}

export type WorkerMaintenanceEvent =
  | { type: "cycle-completed"; recovery: { requeued: number; failed: number; offlineWorkers: number }; queue: unknown }
  | { type: "cycle-failed"; message: string; retryInMs: number };

/** Runs durable queue recovery and emits a fresh operational snapshot on one API-independent loop. */
export class WorkerMaintenanceAgent {
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  constructor(
    private readonly controlPlane: WorkerMaintenancePort,
    options: {
      intervalMs?: number;
      maxBackoffMs?: number;
      random?: () => number;
      onEvent?: (event: WorkerMaintenanceEvent) => void;
    } = {}
  ) {
    this.intervalMs = options.intervalMs ?? 15_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 120_000;
    this.random = options.random ?? Math.random;
    this.onEvent = options.onEvent;
    if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1_000 || this.intervalMs > 300_000 ||
        !Number.isSafeInteger(this.maxBackoffMs) || this.maxBackoffMs < this.intervalMs || this.maxBackoffMs > 900_000) {
      throw new Error("Worker maintenance timing options are outside safe bounds.");
    }
  }

  private readonly onEvent: ((event: WorkerMaintenanceEvent) => void) | undefined;

  async runOnce(): Promise<{ recovery: { requeued: number; failed: number; offlineWorkers: number }; queue: unknown }> {
    const recovery = await this.controlPlane.expireLeases();
    const queue = await this.controlPlane.queueStats();
    const result = { recovery, queue };
    this.onEvent?.({ type: "cycle-completed", ...result });
    return result;
  }

  /** Runs immediately, then serially. A failed cycle backs off; overlapping recovery cycles are impossible. */
  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let waitMs = this.intervalMs;
      try {
        await this.runOnce();
        failures = 0;
      } catch (error) {
        failures = Math.min(failures + 1, 30);
        const base = Math.min(this.maxBackoffMs, this.intervalMs * (2 ** (failures - 1)));
        const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
        waitMs = Math.max(1_000, Math.round(base * jitter));
        this.onEvent?.({
          type: "cycle-failed",
          message: error instanceof Error ? error.message : "Worker maintenance cycle failed.",
          retryInMs: waitMs
        });
      }
      if (!signal.aborted) await waitFor(waitMs, signal);
    }
  }
}

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, milliseconds);
    function done() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      done();
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
