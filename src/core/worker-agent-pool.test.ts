import { describe, expect, it, vi } from "vitest";
import { WorkerAgentPool, type WorkerAgentRunner } from "./worker-agent-pool.js";

describe("WorkerAgentPool", () => {
  it("starts one independent runner per unique worker identity", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const stopped: string[] = [];
    const pool = new WorkerAgentPool({
      workerIds: ["worker-a", "worker-b", "worker-c"],
      createAgent(workerId): WorkerAgentRunner {
        return { async run(signal) {
          started.push(workerId);
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          stopped.push(workerId);
        } };
      }
    });
    const execution = pool.run(controller.signal);
    await vi.waitFor(() => expect(started).toHaveLength(3));
    controller.abort();
    await execution;
    expect(started).toEqual(["worker-a", "worker-b", "worker-c"]);
    expect(stopped).toHaveLength(3);
  });

  it("rejects empty, duplicate, oversized, or invalid worker identities", () => {
    expect(() => new WorkerAgentPool({ workerIds: [], createAgent: () => ({ run: async () => undefined }) })).toThrow(/1–32/);
    expect(() => new WorkerAgentPool({ workerIds: ["same", "same"], createAgent: () => ({ run: async () => undefined }) })).toThrow(/unique/);
    expect(() => new WorkerAgentPool({ workerIds: Array.from({ length: 33 }, (_, i) => `worker-${i}`), createAgent: () => ({ run: async () => undefined }) })).toThrow(/1–32/);
    expect(() => new WorkerAgentPool({ workerIds: [" "], createAgent: () => ({ run: async () => undefined }) })).toThrow(/valid worker IDs/);
  });

  it("does not start agents when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const createAgent = vi.fn(() => ({ run: async () => undefined }));
    await new WorkerAgentPool({ workerIds: ["worker-a"], createAgent }).run(controller.signal);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("aborts sibling workers when one runner fails", async () => {
    const controller = new AbortController();
    let siblingStopped = false;
    const pool = new WorkerAgentPool({
      workerIds: ["worker-a", "worker-b"],
      createAgent(workerId) {
        return { async run(signal) {
          if (workerId === "worker-a") throw new Error("agent crashed");
          if (signal.aborted) { siblingStopped = true; return; }
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => { siblingStopped = true; resolve(); }, { once: true }));
        } };
      }
    });
    await expect(pool.run(controller.signal)).rejects.toThrow("agent crashed");
    expect(siblingStopped).toBe(true);
  });
});

