import { describe, expect, it } from "vitest";
import { WorkerControlPlane } from "./worker-control-plane.js";

const payload = {
  projectId: "project-1", revision: 3,
  files: [{ path: "package.json", content: JSON.stringify({ scripts: { build: "vite build" } }) }],
  limits: { timeoutMs: 60_000, memoryMb: 1024, cpuCount: 1, maxOutputBytes: 10_000 }
};

describe("WorkerControlPlane", () => {
  it("queues idempotently and assigns jobs only to fresh online workers within capacity", async () => {
    let now = 1_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 5_000, leaseDurationMs: 10_000 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const first = await plane.enqueue(payload, "request-1");
    const duplicate = await plane.enqueue(payload, "request-1");
    expect(duplicate.id).toBe(first.id);
    const lease = await plane.claimNext("worker-a");
    expect(lease?.jobId).toBe(first.id);
    expect(await plane.claimNext("worker-a")).toBeNull();
    now += 1;
    await plane.heartbeat("worker-a", [first.id]);
    expect((await plane.listWorkers())[0]?.activeJobs).toBe(1);
  });

  it("sheds new work at high CPU or memory and resumes after a healthy heartbeat", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-load", maxConcurrentJobs: 2 });
    await plane.enqueue(payload, "load-first");
    await plane.enqueue(payload, "load-second");
    await plane.heartbeat("worker-load", [], { cpuPercent: 95, memoryPercent: 40 });
    expect(await plane.claimNext("worker-load")).toBeNull();
    expect((await plane.listWorkers())[0]).toMatchObject({ overloaded: true, load: { cpuPercent: 95, memoryPercent: 40 } });
    await plane.heartbeat("worker-load", [], { cpuPercent: 35, memoryPercent: 50 });
    expect((await plane.claimNext("worker-load"))?.jobId).toBeDefined();
  });

  it("rejects invalid resource telemetry without changing worker state", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-load-invalid", maxConcurrentJobs: 1 });
    await expect(plane.heartbeat("worker-load-invalid", [], { cpuPercent: 101, memoryPercent: 10 })).rejects.toThrow();
    expect((await plane.listWorkers())[0]?.overloaded).toBeUndefined();
  });

  it("rejects a worker reporting jobs it does not own", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    await expect(plane.heartbeat("worker-a", ["forged-job"])).rejects.toThrow("does not match");
  });

  it("rejects stale lease tokens and allows the owning worker to complete", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-2");
    const lease = await plane.claimNext("worker-a");
    expect(lease).not.toBeNull();
    await expect(plane.complete("worker-a", job.id, "wrong-token", { exitCode: 0, stdout: "", stderr: "", durationMs: 1 }))
      .rejects.toThrow("lease is invalid");
    const completed = await plane.complete("worker-a", job.id, lease!.leaseToken, { exitCode: 0, stdout: "ok", stderr: "", durationMs: 12 });
    expect(completed.status).toBe("completed");
    expect((await plane.queueStats()).completed).toBe(1);
  });

  it("retries failures within the attempt budget and then marks the job failed", async () => {
    const plane = new WorkerControlPlane({ maxAttempts: 2 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-3");
    const first = await plane.claimNext("worker-a");
    const retry = await plane.fail("worker-a", job.id, first!.leaseToken, "build crashed");
    expect(retry.status).toBe("queued");
    const second = await plane.claimNext("worker-a");
    const failed = await plane.fail("worker-a", job.id, second!.leaseToken, "build crashed again");
    expect(failed.status).toBe("failed");
  });

  it("expires leases, marks stale workers offline, and rejects late completion", async () => {
    let now = 10_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 100, leaseDurationMs: 50, maxAttempts: 2 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-4");
    const lease = await plane.claimNext("worker-a");
    now += 60;
    expect(await plane.expireLeases()).toEqual({ requeued: 1, failed: 0, offlineWorkers: 0 });
    await expect(plane.complete("worker-a", job.id, lease!.leaseToken, { exitCode: 0, stdout: "", stderr: "", durationMs: 1 }))
      .rejects.toThrow("lease is invalid");
    now += 50;
    expect(await plane.expireLeases()).toEqual({ requeued: 0, failed: 0, offlineWorkers: 1 });
    expect((await plane.queueStats()).onlineWorkers).toBe(0);
  });

  it("reports queue age, expired leases, and worker lifecycle counts", async () => {
    let now = 1_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 100, leaseDurationMs: 50 });
    await plane.registerWorker({ workerId: "worker-online", maxConcurrentJobs: 1 });
    await plane.registerWorker({ workerId: "worker-draining", maxConcurrentJobs: 1 });
    await plane.setWorkerAvailability("worker-draining", "draining");
    await plane.enqueue(payload, "metrics-running");
    await plane.claimNext("worker-online");
    await plane.enqueue(payload, "metrics-queued");
    now += 110;
    const stats = await plane.queueStats();
    expect(stats).toMatchObject({
      queued: 1, running: 1, onlineWorkers: 0, drainingWorkers: 1,
      offlineWorkers: 0, staleWorkers: 1, expiredLeases: 1,
      oldestQueuedAt: 1_000, oldestQueuedAgeMs: 110
    });
  });

  it("rejects control characters in project file paths", async () => {
    const plane = new WorkerControlPlane();
    const unsafePayload = structuredClone(payload);
    unsafePayload.files[0]!.path = "src/invalid\u0000name.ts";
    await expect(plane.enqueue(unsafePayload, "request-control-char"))
      .rejects.toThrow("unsafe or duplicate project path");
  });

  it("enforces worker concurrency and queue capacity", async () => {
    const plane = new WorkerControlPlane({ maxQueueDepth: 1 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    await plane.enqueue(payload, "request-5");
    await expect(plane.enqueue(payload, "request-6")).rejects.toThrow("queue is full");
    await plane.claimNext("worker-a");
    expect(await plane.claimNext("worker-a")).toBeNull();
  });

  it("drains without new claims and refuses offline until active work settles", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-7");
    const lease = await plane.claimNext("worker-a");
    expect(lease?.jobId).toBe(job.id);
    await plane.setWorkerAvailability("worker-a", "draining");
    expect(await plane.claimNext("worker-a")).toBeNull();
    await expect(plane.setWorkerAvailability("worker-a", "offline"))
      .rejects.toMatchObject({ code: "WORKER_HAS_ACTIVE_JOBS" });
    await plane.complete("worker-a", job.id, lease!.leaseToken, {
      exitCode: 0, stdout: "ok", stderr: "", durationMs: 15
    });
    const offline = await plane.setWorkerAvailability("worker-a", "offline");
    expect(offline.availability).toBe("offline");
    expect(offline.activeJobs).toBe(0);
  });

  it("does not retry permanent failures even when attempts remain", async () => {
    const plane = new WorkerControlPlane({ maxAttempts: 4 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-permanent");
    const lease = await plane.claimNext("worker-a");
    const failed = await plane.fail("worker-a", job.id, lease!.leaseToken, "Invalid input: malformed project manifest");
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(1);
    expect(await plane.claimNext("worker-a")).toBeNull();
  });

  it("retries transient failures while attempts remain", async () => {
    const plane = new WorkerControlPlane({ maxAttempts: 2 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "request-transient");
    const lease = await plane.claimNext("worker-a");
    const retried = await plane.fail("worker-a", job.id, lease!.leaseToken, "ETIMEDOUT contacting package registry");
    expect(retried.status).toBe("queued");
    expect(retried.attempts).toBe(1);
  });

  it("opens a worker circuit after repeated infrastructure failures and probes after cooldown", async () => {
    let now = 1_000;
    const plane = new WorkerControlPlane({ now: () => now, maxAttempts: 10 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "circuit-repeated-failures");
    for (let index = 0; index < 3; index++) {
      const lease = await plane.claimNext("worker-a");
      expect(lease?.jobId).toBe(job.id);
      const failed = await plane.fail("worker-a", job.id, lease!.leaseToken, "ETIMEDOUT contacting build registry");
      expect(failed.status).toBe("queued");
    }
    const worker = (await plane.listWorkers())[0]!;
    expect(worker.consecutiveFailures).toBe(3);
    expect(worker.circuitOpenedUntil).toBe(now + 30_000);
    await plane.enqueue(payload, "circuit-blocked");
    expect(await plane.claimNext("worker-a")).toBeNull();
    now += 30_000;
    const probe = await plane.claimNext("worker-a");
    expect(probe).not.toBeNull();
    expect(await plane.claimNext("worker-a")).toBeNull();
    await plane.complete("worker-a", probe!.jobId, probe!.leaseToken, {
      exitCode: 0, stdout: "recovered", stderr: "", durationMs: 10
    });
    const recovered = (await plane.listWorkers())[0]!;
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.circuitOpenedUntil).toBeNull();
    expect(recovered.circuitProbeActive).toBe(false);
  });

  it("automatically restores a stale offline worker after a valid recovery heartbeat", async () => {
    let now = 1_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 100, leaseDurationMs: 500 });
    await plane.registerWorker({ workerId: "worker-recover", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "recover-valid");
    const lease = await plane.claimNext("worker-recover");
    expect(lease?.jobId).toBe(job.id);
    now += 101;
    expect(await plane.expireLeases()).toMatchObject({ offlineWorkers: 1, requeued: 0 });
    const recovered = await plane.heartbeat("worker-recover", [job.id]);
    expect(recovered.availability).toBe("online");
    expect(recovered.activeJobs).toBe(1);
    expect(await plane.claimNext("worker-recover")).toBeNull();
    const completed = await plane.complete("worker-recover", job.id, lease!.leaseToken, {
      exitCode: 0, stdout: "recovered", stderr: "", durationMs: 5
    });
    expect(completed.status).toBe("completed");
  });

  it("does not auto-recover a manually disabled worker", async () => {
    const plane = new WorkerControlPlane();
    await plane.registerWorker({ workerId: "worker-manual", maxConcurrentJobs: 1 });
    await plane.setWorkerAvailability("worker-manual", "offline");
    await expect(plane.heartbeat("worker-manual", [])).rejects.toMatchObject({ code: "WORKER_MANUALLY_OFFLINE" });
  });

  it("keeps an operator-disabled worker offline even after the heartbeat timeout", async () => {
    let now = 1_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 100 });
    await plane.registerWorker({ workerId: "worker-operator", maxConcurrentJobs: 1 });
    await plane.setWorkerAvailability("worker-operator", "offline");
    now += 10_000;
    await expect(plane.heartbeat("worker-operator", [])).rejects.toMatchObject({ code: "WORKER_MANUALLY_OFFLINE" });
    expect((await plane.listWorkers())[0]?.availability).toBe("offline");
  });

  it("requires lease recovery before restoring a worker with expired active work", async () => {
    let now = 2_000;
    const plane = new WorkerControlPlane({ now: () => now, heartbeatTimeoutMs: 50, leaseDurationMs: 40 });
    await plane.registerWorker({ workerId: "worker-expired", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "recover-expired");
    await plane.claimNext("worker-expired");
    now += 60;
    await expect(plane.heartbeat("worker-expired", [job.id])).rejects.toMatchObject({ code: "WORKER_RECOVERY_BLOCKED" });
  });

  it("does not count permanent request errors against worker health", async () => {
    const plane = new WorkerControlPlane({ maxAttempts: 4 });
    await plane.registerWorker({ workerId: "worker-a", maxConcurrentJobs: 1 });
    const job = await plane.enqueue(payload, "circuit-permanent");
    const lease = await plane.claimNext("worker-a");
    await plane.fail("worker-a", job.id, lease!.leaseToken, "Invalid input: malformed request");
    expect((await plane.listWorkers())[0]!.consecutiveFailures).toBe(0);
  });
});