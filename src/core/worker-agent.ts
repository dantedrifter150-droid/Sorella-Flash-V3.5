import type { BuildRunnerRequest, BuildRunnerResult, IsolatedBuildRunner } from "./build-verification.js";
import type { BuildJobPayload, WorkerLease } from "./worker-control-plane.js";
import type { WorkerLoadSnapshot } from "./worker-load-protection.js";

export interface WorkerFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type WorkerFetch = (url: string, init: {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<WorkerFetchResponse>;

export interface WorkerAgentOptions {
  baseUrl: string;
  workerId: string;
  credential: () => Promise<string> | string;
  fetch: WorkerFetch;
  runner: IsolatedBuildRunner;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
  errorBackoffMaxMs?: number;
  random?: () => number;
  onEvent?: (event: WorkerAgentEvent) => void;
  /** Optional trusted host telemetry sampled at heartbeat time. */
  getLoad?: () => WorkerLoadSnapshot;
}
export type WorkerAgentEvent =
  | { type: "idle" }
  | { type: "claimed"; jobId: string; attempt: number }
  | { type: "completed"; jobId: string; exitCode: number }
  | { type: "failed"; jobId: string; reason: string }
  | { type: "error"; message: string };

export class WorkerAgentError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "WorkerAgentError"; }
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function calculateWorkerErrorBackoffMs(
  pollIntervalMs: number,
  consecutiveFailures: number,
  maxBackoffMs: number,
  randomValue = 0.5
): number {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 ||
      !Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 1 ||
      !Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < 100 ||
      !Number.isFinite(randomValue)) {
    throw new WorkerAgentError("Worker retry backoff inputs are invalid.");
  }
  const exponent = Math.min(consecutiveFailures - 1, 30);
  const base = Math.min(maxBackoffMs, pollIntervalMs * (2 ** exponent));
  const jitter = 0.5 + Math.min(1, Math.max(0, randomValue)) * 0.5;
  return Math.max(100, Math.round(base * jitter));
}
function validatePayload(value: unknown): BuildJobPayload {
  if (!isObject(value) || typeof value.projectId !== "string" || !value.projectId.trim() ||
      !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 ||
      !Array.isArray(value.files) || value.files.length > 2_000 || !isObject(value.limits)) {
    throw new WorkerAgentError("Claimed job payload is malformed.");
  }
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  let totalBytes = 0;
  for (const file of value.files) {
    if (!isObject(file) || typeof file.path !== "string" || typeof file.content !== "string" ||
        file.path.startsWith("/") || file.path.includes("\\") ||
        file.path.split("/").some((part) => !part || part === "." || part === "..") ||
        /[\u0000-\u001f\u007f]/.test(file.path) || seen.has(file.path)) {
      throw new WorkerAgentError("Claimed job contains an unsafe or duplicate project file.");
    }
    seen.add(file.path);
    const bytes = encoder.encode(file.content).byteLength;
    if (bytes > 2 * 1024 * 1024) throw new WorkerAgentError("Claimed job contains an oversized project file.");
    totalBytes += bytes;
  }
  if (totalBytes > 20 * 1024 * 1024) throw new WorkerAgentError("Claimed job exceeds the workspace size limit.");
  const limits = value.limits;
  if (!Number.isSafeInteger(limits.timeoutMs) || (limits.timeoutMs as number) < 1 || (limits.timeoutMs as number) > 900_000 ||
      !Number.isSafeInteger(limits.memoryMb) || (limits.memoryMb as number) < 1 || (limits.memoryMb as number) > 8_192 ||
      !Number.isSafeInteger(limits.cpuCount) || (limits.cpuCount as number) < 1 || (limits.cpuCount as number) > 8 ||
      !Number.isSafeInteger(limits.maxOutputBytes) || (limits.maxOutputBytes as number) < 1 || (limits.maxOutputBytes as number) > 1_000_000) {
    throw new WorkerAgentError("Claimed job limits are malformed.");
  }
  return value as unknown as BuildJobPayload;
}
function validateLease(value: unknown): WorkerLease | null {
  if (!isObject(value) || value.lease === null) return null;
  if (!isObject(value.lease) || typeof value.lease.jobId !== "string" ||
      typeof value.lease.leaseToken !== "string" || !value.lease.leaseToken ||
      !Number.isFinite(value.lease.expiresAt) || !Number.isSafeInteger(value.lease.attempt)) {
    throw new WorkerAgentError("Worker API returned a malformed lease.");
  }
  return {
    jobId: value.lease.jobId,
    leaseToken: value.lease.leaseToken,
    expiresAt: value.lease.expiresAt as number,
    attempt: value.lease.attempt as number,
    payload: validatePayload(value.lease.payload)
  };
}

/**
 * One-job-at-a-time worker process. The host supplies an isolated runner and trusted
 * credential source; this class never executes project code on the worker host itself.
 */
export class SorellaWorkerAgent {
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly errorBackoffMaxMs: number;
  private activeJobId: string | null = null;

  constructor(private readonly options: WorkerAgentOptions) {
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
      throw new WorkerAgentError("Worker API must use HTTPS outside localhost.");
    }
    this.baseUrl = parsed.toString().replace(/\/$/, "");
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.errorBackoffMaxMs = options.errorBackoffMaxMs ?? 30_000;
    for (const value of [this.pollIntervalMs, this.heartbeatIntervalMs, this.requestTimeoutMs, this.errorBackoffMaxMs]) {
      if (!Number.isSafeInteger(value) || value < 100 || value > 300_000) throw new WorkerAgentError("Worker agent timing options are outside safe bounds.");
    }
    if (!options.workerId.trim() || options.workerId.length > 200) throw new WorkerAgentError("Worker ID is invalid.");
  }

  async runOnce(): Promise<boolean> {
    // Refresh liveness and host pressure before asking for more work. This keeps
    // idle agents visible and prevents an overloaded host from claiming a job.
    await this.request("/v1/worker/heartbeat", {
      activeJobIds: [], ...(this.options.getLoad ? { load: this.options.getLoad() } : {})
    });
    const response = await this.request("/v1/worker/claim", {});
    const lease = validateLease(response);
    if (!lease) {
      this.options.onEvent?.({ type: "idle" });
      return false;
    }
    this.activeJobId = lease.jobId;
    this.options.onEvent?.({ type: "claimed", jobId: lease.jobId, attempt: lease.attempt });
    let heartbeatFailure: Error | null = null;
    let heartbeatInFlight: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = this.request("/v1/worker/heartbeat", {
        activeJobIds: [lease.jobId], ...(this.options.getLoad ? { load: this.options.getLoad() } : {})
      })
        .then(() => undefined)
        .catch((error: unknown) => {
          heartbeatFailure = error instanceof Error ? error : new Error("Worker heartbeat failed.");
        })
        .finally(() => { heartbeatInFlight = null; });
    }, this.heartbeatIntervalMs);
    try {
      const request: BuildRunnerRequest = {
        projectId: lease.payload.projectId,
        revision: lease.payload.revision,
        files: lease.payload.files.map((file) => ({ ...file })),
        command: ["npm", "run", "build"],
        networkAccess: "disabled",
        secrets: [],
        limits: { ...lease.payload.limits }
      };
      const result = await this.options.runner.run(request);
      clearInterval(heartbeat);
      if (heartbeatInFlight) await heartbeatInFlight;
      if (heartbeatFailure) throw new WorkerAgentError("Worker lost its heartbeat while executing the build.", { cause: heartbeatFailure });
      await this.request(`/v1/worker/jobs/${encodeURIComponent(lease.jobId)}/complete`, {
        leaseToken: lease.leaseToken, result
      });
      this.options.onEvent?.({ type: "completed", jobId: lease.jobId, exitCode: result.exitCode });
      return true;
    } catch (error) {
      clearInterval(heartbeat);
      if (heartbeatInFlight) await heartbeatInFlight;
      const reason = error instanceof Error ? error.message : "Build execution failed.";
      try {
        await this.request(`/v1/worker/jobs/${encodeURIComponent(lease.jobId)}/fail`, {
          leaseToken: lease.leaseToken, error: reason.slice(0, 2_000)
        });
      } catch {
        // Lease expiry recovery on the control plane is the fallback if reporting fails.
      }
      this.options.onEvent?.({ type: "failed", jobId: lease.jobId, reason });
      return true;
    } finally {
      clearInterval(heartbeat);
      this.activeJobId = null;
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    let drainRequest: Promise<void> | null = null;
    const report = (error: unknown) => {
      this.options.onEvent?.({
        type: "error",
        message: error instanceof Error ? error.message : "Worker lifecycle request failed."
      });
    };
    const requestDrain = (): Promise<void> => {
      if (!drainRequest) {
        drainRequest = this.request("/v1/worker/availability", { availability: "draining" })
          .then(() => undefined);
      }
      return drainRequest;
    };
    const onAbort = () => { void requestDrain().catch(report); };

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    try {
      let consecutiveFailures = 0;
      while (!signal.aborted) {
        try {
          const worked = await this.runOnce();
          consecutiveFailures = 0;
          if (!worked && !signal.aborted) await delay(this.pollIntervalMs, signal);
        } catch (error) {
          consecutiveFailures = Math.min(consecutiveFailures + 1, 31);
          this.options.onEvent?.({ type: "error", message: error instanceof Error ? error.message : "Worker loop failed." });
          if (!signal.aborted) {
            const randomValue = this.options.random?.() ?? Math.random();
            const backoff = calculateWorkerErrorBackoffMs(
              this.pollIntervalMs, consecutiveFailures, this.errorBackoffMaxMs, randomValue
            );
            await delay(backoff, signal);
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        // Drain immediately on shutdown, finish any in-flight runOnce, then mark offline.
        try { await requestDrain(); } catch (error) { report(error); }
        try {
          await this.request("/v1/worker/availability", { availability: "offline" });
        } catch (error) { report(error); }
      }
    }
  }

  private async request(path: string, body: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const token = await this.options.credential();
      if (!token.trim() || token.length > 8_192) throw new WorkerAgentError("Worker credential is missing or invalid.");
      const response = await this.options.fetch(this.baseUrl + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!response.ok) throw new WorkerAgentError(`Worker API request failed with status ${response.status}.`);
      if (response.status === 204) return { lease: null };
      return await response.json();
    } catch (error) {
      if (error instanceof WorkerAgentError) throw error;
      throw new WorkerAgentError("Worker API communication failed.", { cause: error });
    } finally { clearTimeout(timeout); }
  }
}
function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    function done() { signal.removeEventListener("abort", abort); resolve(); }
    function abort() { clearTimeout(timer); done(); }
    signal.addEventListener("abort", abort, { once: true });
  });
}
