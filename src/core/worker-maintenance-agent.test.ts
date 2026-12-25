import { describe, expect, it, vi } from "vitest";
import { WorkerMaintenanceAgent, type WorkerMaintenancePort } from "./worker-maintenance-agent.js";

function makeControlPlane(): WorkerMaintenancePort {
  return {
    expireLeases: vi.fn(async () => ({ requeued: 2, failed: 1, offlineWorkers: 1 })),
    queueStats: vi.fn(async () => ({ queued: 4, running: 3, onlineWorkers: 2 }))
  };
}

describe("WorkerMaintenanceAgent", () => {
  it("recovers expired leases and captures queue health in one cycle", async () => {
    const controlPlane = makeControlPlane();
    const onEvent = vi.fn();
    const agent = new WorkerMaintenanceAgent(controlPlane, { onEvent });
    await expect(agent.runOnce()).resolves.toEqual({
      recovery: { requeued: 2, failed: 1, offlineWorkers: 1 },
      queue: { queued: 4, running: 3, onlineWorkers: 2 }
    });
    expect(controlPlane.expireLeases).toHaveBeenCalledOnce();
    expect(controlPlane.queueStats).toHaveBeenCalledOnce();
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "cycle-completed" }));
  });

  it("does not read queue stats when recovery fails", async () => {
    const controlPlane = makeControlPlane();
    vi.mocked(controlPlane.expireLeases).mockRejectedValueOnce(new Error("database unavailable"));
    const agent = new WorkerMaintenanceAgent(controlPlane);
    await expect(agent.runOnce()).rejects.toThrow("database unavailable");
    expect(controlPlane.queueStats).not.toHaveBeenCalled();
  });

  it("rejects unsafe maintenance timing configuration", () => {
    const controlPlane = makeControlPlane();
    expect(() => new WorkerMaintenanceAgent(controlPlane, { intervalMs: 100 })).toThrow(/safe bounds/);
    expect(() => new WorkerMaintenanceAgent(controlPlane, { intervalMs: 15_000, maxBackoffMs: 1_000 })).toThrow(/safe bounds/);
  });

  it("starts immediately and stops promptly when aborted during its wait", async () => {
    vi.useFakeTimers();
    try {
      const controlPlane = makeControlPlane();
      const controller = new AbortController();
      const agent = new WorkerMaintenanceAgent(controlPlane, { intervalMs: 1_000 });
      const loop = agent.run(controller.signal);
      await vi.waitFor(() => expect(controlPlane.expireLeases).toHaveBeenCalledTimes(1));
      controller.abort();
      await loop;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(controlPlane.expireLeases).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off after a failed cycle and continues after recovery", async () => {
    vi.useFakeTimers();
    try {
      const controlPlane = makeControlPlane();
      vi.mocked(controlPlane.expireLeases)
        .mockRejectedValueOnce(new Error("temporary outage"))
        .mockResolvedValueOnce({ requeued: 0, failed: 0, offlineWorkers: 0 });
      const onEvent = vi.fn();
      const controller = new AbortController();
      const agent = new WorkerMaintenanceAgent(controlPlane, {
        intervalMs: 1_000, maxBackoffMs: 8_000, random: () => 1, onEvent
      });
      const loop = agent.run(controller.signal);
      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
        type: "cycle-failed", retryInMs: 1_000
      })));
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(controlPlane.expireLeases).toHaveBeenCalledTimes(2));
      controller.abort();
      await loop;
    } finally {
      vi.useRealTimers();
    }
  });
});
