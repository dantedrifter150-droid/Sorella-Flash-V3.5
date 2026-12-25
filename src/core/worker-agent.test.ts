import { describe, expect, it, vi } from "vitest";
import { calculateWorkerErrorBackoffMs, SorellaWorkerAgent, type WorkerFetch } from "./worker-agent.js";
import type { BuildRunnerRequest, BuildRunnerResult, IsolatedBuildRunner } from "./build-verification.js";

const payload = {
  projectId: "project-1", revision: 7,
  files: [{ path: "package.json", content: '{"scripts":{"build":"vite build"}}' }],
  limits: { timeoutMs: 10_000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 20_000 }
};
const lease = { jobId: "job-1", leaseToken: "lease-secret", expiresAt: Date.now() + 60_000, attempt: 1, payload };
function response(value: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return value; } };
}
function makeRunner(result: BuildRunnerResult = { exitCode: 0, stdout: "built", stderr: "", durationMs: 25 }) {
  const run = vi.fn(async (_request: BuildRunnerRequest) => result);
  return { run, runner: { run } satisfies IsolatedBuildRunner };
}
function makeAgent(fetch: WorkerFetch, runner: IsolatedBuildRunner, onEvent = vi.fn()) {
  return new SorellaWorkerAgent({
    baseUrl: "https://workers.example.test", workerId: "worker-a",
    credential: () => "short-lived-secret", fetch, runner, onEvent,
    pollIntervalMs: 100, heartbeatIntervalMs: 10_000, requestTimeoutMs: 1_000
  });
}

describe("worker retry backoff", () => {
  it("uses bounded exponential delays with jitter", () => {
    expect(calculateWorkerErrorBackoffMs(1_000, 1, 10_000, 1)).toBe(1_000);
    expect(calculateWorkerErrorBackoffMs(1_000, 2, 10_000, 1)).toBe(2_000);
    expect(calculateWorkerErrorBackoffMs(1_000, 3, 10_000, 1)).toBe(4_000);
    expect(calculateWorkerErrorBackoffMs(1_000, 8, 10_000, 1)).toBe(10_000);
    expect(calculateWorkerErrorBackoffMs(1_000, 1, 10_000, 0)).toBe(500);
  });

  it("rejects invalid retry configuration", () => {
    expect(() => calculateWorkerErrorBackoffMs(10, 1, 10_000)).toThrow(/inputs are invalid/);
    expect(() => calculateWorkerErrorBackoffMs(1_000, 0, 10_000)).toThrow(/inputs are invalid/);
    expect(() => calculateWorkerErrorBackoffMs(1_000, 1, 10_000, Number.NaN)).toThrow(/inputs are invalid/);
  });
});

describe("SorellaWorkerAgent", () => {
  it("reports optional host load telemetry with active-job heartbeats", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetch: WorkerFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      if (url.endsWith("/claim")) return response({ lease });
      if (url.endsWith("/complete")) return response({ job: {} });
      return response({ worker: {} });
    };
    const { runner } = makeRunner();
    const agent = new SorellaWorkerAgent({
      baseUrl: "https://workers.example.test", workerId: "worker-load",
      credential: () => "short-lived-secret", fetch, runner,
      getLoad: () => ({ cpuPercent: 72, memoryPercent: 81 })
    });
    await agent.runOnce();
    expect(calls.some((call) => call.url.endsWith("/heartbeat") &&
      call.body.load && (call.body.load as { cpuPercent: number }).cpuPercent === 72)).toBe(true);
  });

  it("claims, executes in the injected isolated runner, and reports completion", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; authorization?: string }> = [];
    const fetch: WorkerFetch = async (url, init) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      calls.push({ url, body, authorization: init.headers.authorization ?? "" });
      if (url.endsWith("/claim")) return response({ lease });
      if (url.endsWith("/complete")) return response({ job: { status: "completed" } });
      return response({ worker: {} });
    };
    const { runner } = makeRunner();
    const agent = makeAgent(fetch, runner);
    await expect(agent.runOnce()).resolves.toBe(true);
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "project-1", revision: 7, command: ["npm", "run", "build"],
      networkAccess: "disabled", secrets: []
    }));
    expect(calls[0]?.authorization).toBe("Bearer short-lived-secret");
    const completion = calls.find((call) => call.url.includes("/jobs/job-1/complete"));
    expect(completion?.body).toMatchObject({ leaseToken: "lease-secret", result: { exitCode: 0 } });
  });

  it("does not invoke the runner when the queue is empty", async () => {
    const fetch: WorkerFetch = async () => response({ lease: null });
    const { runner } = makeRunner();
    await expect(makeAgent(fetch, runner).runOnce()).resolves.toBe(false);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("reports isolated build failures with the claimed lease", async () => {
    const calls: string[] = [];
    const fetch: WorkerFetch = async (url) => {
      calls.push(url);
      if (url.endsWith("/claim")) return response({ lease });
      return response({ job: { status: "queued" } });
    };
    const runner: IsolatedBuildRunner = { async run() { throw new Error("Sandbox unavailable"); } };
    await makeAgent(fetch, runner).runOnce();
    expect(calls.some((url) => url.endsWith("/fail"))).toBe(true);
  });

  it("waits for an in-flight heartbeat and refuses success settlement when it fails", async () => {
    let resolveHeartbeat!: (value: ReturnType<typeof response>) => void;
    const heartbeatPending = new Promise<ReturnType<typeof response>>((resolve) => { resolveHeartbeat = resolve; });
    let finishRunner!: (value: BuildRunnerResult) => void;
    let heartbeatCalls = 0;
    let completeCalled = false;
    let failCalled = false;
    const fetch: WorkerFetch = async (url) => {
      if (url.endsWith("/claim")) return response({ lease });
      if (url.endsWith("/heartbeat")) {
        heartbeatCalls += 1;
        return heartbeatCalls === 1 ? response({ worker: {} }) : heartbeatPending;
      }
      if (url.endsWith("/complete")) completeCalled = true;
      if (url.endsWith("/fail")) failCalled = true;
      return response({ job: {} });
    };
    const runner: IsolatedBuildRunner = {
      run: () => new Promise<BuildRunnerResult>((resolve) => { finishRunner = resolve; })
    };
    const agent = new SorellaWorkerAgent({
      baseUrl: "https://workers.example.test", workerId: "worker-a",
      credential: () => "short-lived-secret", fetch, runner,
      pollIntervalMs: 100, heartbeatIntervalMs: 100, requestTimeoutMs: 1_000
    });
    const execution = agent.runOnce();
    await vi.waitFor(() => expect(heartbeatCalls).toBe(2));
    finishRunner({ exitCode: 0, stdout: "built", stderr: "", durationMs: 25 });
    await Promise.resolve();
    expect(completeCalled).toBe(false);
    resolveHeartbeat(response({ error: "temporarily unavailable" }, 503));
    await expect(execution).resolves.toBe(true);
    expect(completeCalled).toBe(false);
    expect(failCalled).toBe(true);
  });

  it("drains immediately on shutdown, finishes its active job, then marks offline", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    let finishRunner!: (result: BuildRunnerResult) => void;
    const fetch: WorkerFetch = async (url, init) => {
      if (url.endsWith("/claim")) return response({ lease });
      if (url.endsWith("/availability")) {
        const body = JSON.parse(init.body) as { availability: string };
        calls.push(body.availability);
        return response({ worker: { availability: body.availability } });
      }
      if (url.endsWith("/complete")) calls.push("complete");
      return response({ job: {} });
    };
    const runner: IsolatedBuildRunner = {
      run: () => new Promise<BuildRunnerResult>((resolve) => { finishRunner = resolve; })
    };
    const agent = makeAgent(fetch, runner);
    const execution = agent.run(controller.signal);
    await vi.waitFor(() => expect(finishRunner).toBeTypeOf("function"));
    controller.abort();
    await vi.waitFor(() => expect(calls).toContain("draining"));
    expect(calls).not.toContain("offline");
    finishRunner({ exitCode: 0, stdout: "built", stderr: "", durationMs: 30 });
    await execution;
    expect(calls).toEqual(["draining", "complete", "offline"]);
  });

  it("rejects non-HTTPS remote API endpoints", () => {
    const { runner } = makeRunner();
    expect(() => new SorellaWorkerAgent({
      baseUrl: "http://workers.example.test", workerId: "worker-a",
      credential: () => "token", fetch: async () => response({}), runner
    })).toThrow(/HTTPS/);
  });

  it("rejects malformed claimed leases before executing code", async () => {
    const fetch: WorkerFetch = async () => response({ lease: { ...lease, payload: { ...payload, limits: {} } } });
    const { runner } = makeRunner();
    await expect(makeAgent(fetch, runner).runOnce()).rejects.toThrow(/limits are malformed/);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("rejects unsafe project paths and resource limits before invoking the runner", async () => {
    const unsafeLease = {
      ...lease,
      payload: { ...payload, files: [{ path: "../outside/package.json", content: "{}" }] }
    };
    const fetch: WorkerFetch = async () => response({ lease: unsafeLease });
    const { runner } = makeRunner();
    await expect(makeAgent(fetch, runner).runOnce()).rejects.toThrow(/unsafe or duplicate project file/);
    expect(runner.run).not.toHaveBeenCalled();

    const oversizedLimits = {
      ...lease,
      payload: { ...payload, limits: { ...payload.limits, memoryMb: 16_384 } }
    };
    const badLimitsFetch: WorkerFetch = async () => response({ lease: oversizedLimits });
    await expect(makeAgent(badLimitsFetch, runner).runOnce()).rejects.toThrow(/limits are malformed/);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("requires a valid worker credential before making an API request", async () => {
    const fetch = vi.fn(async () => response({ lease: null })) as unknown as WorkerFetch;
    const { runner } = makeRunner();
    const agent = new SorellaWorkerAgent({
      baseUrl: "https://workers.example.test", workerId: "worker-a",
      credential: () => "", fetch, runner
    });
    await expect(agent.runOnce()).rejects.toThrow(/credential is missing/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
