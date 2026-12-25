import { describe, expect, it } from "vitest";
import { evaluateQueueHealth, type QueueHealthSnapshot } from "./queue-health-monitor.js";

const healthy: QueueHealthSnapshot = {
  queued: 2, running: 3, completed: 20, failed: 1,
  onlineWorkers: 4, drainingWorkers: 0, offlineWorkers: 1, staleWorkers: 0,
  expiredLeases: 0, oldestQueuedAt: 9_000, oldestQueuedAgeMs: 1_000
};

describe("evaluateQueueHealth", () => {
  it("returns a healthy report for a normal queue snapshot", () => {
    const report = evaluateQueueHealth(healthy, { evaluatedAt: 10_000 });
    expect(report.status).toBe("healthy");
    expect(report.alerts).toEqual([]);
    expect(report.evaluatedAt).toBe(10_000);
  });

  it("raises a critical alert when queued work has no online workers", () => {
    const report = evaluateQueueHealth({ ...healthy, queued: 5, onlineWorkers: 0 });
    expect(report.status).toBe("critical");
    expect(report.alerts.map((alert) => alert.code)).toContain("NO_AVAILABLE_WORKERS");
  });

  it("detects backlog, excessive wait, expired leases, and stale workers", () => {
    const report = evaluateQueueHealth({ ...healthy, queued: 30, oldestQueuedAgeMs: 50_000,
      expiredLeases: 2, staleWorkers: 3 }, { thresholds: {
        maxQueuedJobs: 20, maxQueueWaitMs: 10_000, maxExpiredLeases: 0, maxStaleWorkers: 1
      }});
    expect(report.status).toBe("critical");
    expect(report.alerts.map((alert) => alert.code)).toEqual([
      "QUEUE_BACKLOG", "QUEUE_WAIT_TOO_LONG", "EXPIRED_LEASES", "STALE_WORKERS"
    ]);
  });

  it("detects elevated failure rates only after the minimum sample size", () => {
    const small = evaluateQueueHealth({ ...healthy, completed: 2, failed: 8 });
    expect(small.alerts.map((alert) => alert.code)).not.toContain("HIGH_FAILURE_RATE");
    const large = evaluateQueueHealth({ ...healthy, completed: 5, failed: 15 });
    expect(large.alerts.map((alert) => alert.code)).toContain("HIGH_FAILURE_RATE");
  });

  it("does not mutate the supplied snapshot", () => {
    const snapshot = { ...healthy };
    evaluateQueueHealth(snapshot);
    expect(snapshot).toEqual(healthy);
  });

  it("rejects malformed metrics and unsafe thresholds", () => {
    expect(() => evaluateQueueHealth({ ...healthy, queued: -1 })).toThrow(/non-negative/);
    expect(() => evaluateQueueHealth(healthy, { thresholds: { maxFailureRate: 2 } })).toThrow(/between zero and one/);
    expect(() => evaluateQueueHealth({ ...healthy, queued: 0, oldestQueuedAt: 9_000 })).toThrow(/empty queue/);
  });
});
