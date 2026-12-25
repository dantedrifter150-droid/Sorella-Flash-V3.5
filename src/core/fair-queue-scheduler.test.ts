import { describe, expect, it } from "vitest";
import { selectFairQueuedJob } from "./fair-queue-scheduler.js";
import type { BuildJobRecord } from "./worker-control-plane.js";

function job(
  id: string,
  projectId: string,
  status: BuildJobRecord["status"],
  createdAt: number,
  overrides: Partial<BuildJobRecord> = {}
): BuildJobRecord {
  return {
    id,
    idempotencyKey: `key-${id}`,
    payload: {
      projectId, revision: 1, files: [],
      limits: { timeoutMs: 60_000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 10_000 }
    },
    status, attempts: 0, maxAttempts: 2,
    createdAt, updatedAt: createdAt,
    ...overrides
  };
}

describe("selectFairQueuedJob", () => {
  it("prefers a project with fewer active builds over a busy project", () => {
    const jobs = [
      job("busy-next", "busy", "queued", 100),
      job("busy-running-1", "busy", "running", 10),
      job("busy-running-2", "busy", "running", 20),
      job("quiet-next", "quiet", "queued", 200)
    ];
    const decision = selectFairQueuedJob({ jobs });
    expect(decision?.job.id).toBe("quiet-next");
    expect(decision?.projectRunningJobs).toBe(0);
  });

  it("preserves FIFO ordering when projects have equal active load", () => {
    const decision = selectFairQueuedJob({ jobs: [
      job("newer", "project-a", "queued", 200),
      job("older", "project-b", "queued", 100)
    ] });
    expect(decision?.job.id).toBe("older");
  });

  it("uses job ID as a deterministic final tie breaker", () => {
    const decision = selectFairQueuedJob({ jobs: [
      job("z-job", "project-a", "queued", 100),
      job("a-job", "project-b", "queued", 100)
    ] });
    expect(decision?.job.id).toBe("a-job");
  });

  it("ignores completed, failed, and exhausted queued jobs", () => {
    const decision = selectFairQueuedJob({ jobs: [
      job("done", "project-a", "completed", 1),
      job("failed", "project-b", "failed", 2),
      job("exhausted", "project-c", "queued", 3, { attempts: 2, maxAttempts: 2 })
    ] });
    expect(decision).toBeNull();
  });

  it("does not mutate the supplied snapshot", () => {
    const jobs = [job("first", "project-a", "queued", 100)];
    const before = structuredClone(jobs);
    selectFairQueuedJob({ jobs });
    expect(jobs).toEqual(before);
  });

  it("rejects duplicate or malformed job identities", () => {
    expect(() => selectFairQueuedJob({ jobs: [
      job("duplicate", "project-a", "queued", 1),
      job("duplicate", "project-b", "queued", 2)
    ] })).toThrow(/invalid or duplicate/);
    expect(() => selectFairQueuedJob({ jobs: null as unknown as BuildJobRecord[] }))
      .toThrow(/jobs array/);
  });
});
