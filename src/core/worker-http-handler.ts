import type { IncomingMessage, ServerResponse } from "node:http";
import type { BuildRunnerResult } from "./build-verification.js";
import type { WorkerAvailability, WorkerLease, WorkerRecord } from "./worker-control-plane.js";
import { validateWorkerLoad, type WorkerLoadSnapshot } from "./worker-load-protection.js";

export interface WorkerIdentity { workerId: string; }
export interface WorkerControlPlanePort {
  heartbeat(workerId: string, activeJobIds: string[], load?: WorkerLoadSnapshot): Promise<WorkerRecord>;
  setWorkerAvailability(workerId: string, availability: WorkerAvailability): Promise<WorkerRecord>;
  claimNext(workerId: string): Promise<WorkerLease | null>;
  complete(workerId: string, jobId: string, leaseToken: string, result: BuildRunnerResult): Promise<unknown>;
  fail(workerId: string, jobId: string, leaseToken: string, error: string): Promise<unknown>;
}
export interface WorkerHttpOptions {
  /** Must verify a short-lived worker credential or mTLS identity. Derive workerId from verified credentials. */
  authenticateWorker(request: IncomingMessage): Promise<WorkerIdentity | null>;
  maxBodyBytes?: number;
}
type JsonObject = Record<string, unknown>;

function send(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("content-length", Buffer.byteLength(body));
  response.end(body);
}
function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function readBody(request: IncomingMessage, maxBytes: number): Promise<JsonObject> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "INVALID_CONTENT_TYPE", "Content-Type must be application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.byteLength;
    if (size > maxBytes) throw new HttpError(413, "BODY_TOO_LARGE", "Request body exceeds the configured limit.");
    chunks.push(part);
  }
  if (!size) throw new HttpError(400, "EMPTY_BODY", "A JSON request body is required.");
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "INVALID_JSON", "Request body contains invalid JSON."); }
  if (!isObject(parsed)) throw new HttpError(400, "INVALID_BODY", "Request body must be a JSON object.");
  return parsed;
}
function requiredString(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim() || value.length > 2_000) {
    throw new HttpError(400, "INVALID_REQUEST", `Field '${key}' must be a non-empty string within the length limit.`);
  }
  return value;
}
class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
function validResult(value: unknown): value is BuildRunnerResult {
  if (!isObject(value) || !Number.isSafeInteger(value.exitCode) || (value.exitCode as number) < 0 ||
      typeof value.stdout !== "string" || typeof value.stderr !== "string" ||
      typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0) return false;
  const bytes = new TextEncoder().encode(value.stdout).byteLength + new TextEncoder().encode(value.stderr).byteLength;
  return bytes <= 1_000_000;
}

/** Separate worker-only API: worker credentials never share the end-user authentication path. */
export function createSorellaWorkerHttpHandler(
  controlPlane: WorkerControlPlanePort,
  options: WorkerHttpOptions
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? 1_100_000;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 2_000_000) {
    throw new Error("maxBodyBytes must be between 1 and 2,000,000.");
  }
  return async (request, response) => {
    try {
      const method = request.method ?? "GET";
      const path = new URL(request.url ?? "/", "http://sorella-worker.internal").pathname;
      const heartbeat = method === "POST" && path === "/v1/worker/heartbeat";
      const availability = method === "POST" && path === "/v1/worker/availability";
      const claim = method === "POST" && path === "/v1/worker/claim";
      const complete = method === "POST" ? path.match(/^\/v1\/worker\/jobs\/([^/]+)\/complete$/) : null;
      const fail = method === "POST" ? path.match(/^\/v1\/worker\/jobs\/([^/]+)\/fail$/) : null;
      if (!heartbeat && !availability && !claim && !complete && !fail) {
        send(response, 404, { error: { code: "ROUTE_NOT_FOUND", message: "Route not found." } });
        return;
      }
      const identity = await options.authenticateWorker(request);
      if (!identity || typeof identity.workerId !== "string" || !identity.workerId.trim() || identity.workerId.length > 200) {
        send(response, 401, { error: { code: "WORKER_UNAUTHENTICATED", message: "Valid worker authentication is required." } });
        return;
      }
      const body = await readBody(request, maxBodyBytes);
      if (heartbeat) {
        if (!Array.isArray(body.activeJobIds) || body.activeJobIds.length > 8 ||
            body.activeJobIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 200) ||
            new Set(body.activeJobIds).size !== body.activeJobIds.length) {
          throw new HttpError(400, "INVALID_REQUEST", "activeJobIds must be a unique array of at most eight job IDs.");
        }
        let load: WorkerLoadSnapshot | undefined;
        if (body.load !== undefined) {
          if (!isObject(body.load) || typeof body.load.cpuPercent !== "number" || typeof body.load.memoryPercent !== "number") {
            throw new HttpError(400, "INVALID_LOAD", "load must include numeric cpuPercent and memoryPercent values.");
          }
          load = { cpuPercent: body.load.cpuPercent, memoryPercent: body.load.memoryPercent };
          try { validateWorkerLoad(load); } catch { throw new HttpError(400, "INVALID_LOAD", "Worker load percentages must be between 0 and 100."); }
        }
        const worker = await controlPlane.heartbeat(identity.workerId, body.activeJobIds as string[], load);
        send(response, 200, { worker: {
          workerId: worker.workerId, availability: worker.availability, activeJobs: worker.activeJobs,
          lastHeartbeatAt: worker.lastHeartbeatAt, load: worker.load ?? null, overloaded: worker.overloaded ?? false
        } });
        return;
      }
      if (availability) {
        if (Object.keys(body).length !== 1 || (body.availability !== "draining" && body.availability !== "offline")) {
          throw new HttpError(400, "INVALID_REQUEST", "Workers may set their availability to draining or offline only.");
        }
        const worker = await controlPlane.setWorkerAvailability(identity.workerId, body.availability);
        send(response, 200, { worker: { workerId: worker.workerId, availability: worker.availability, activeJobs: worker.activeJobs } });
        return;
      }
      if (claim) {
        if (Object.keys(body).length !== 0) throw new HttpError(400, "INVALID_REQUEST", "Claim requests do not accept worker IDs or other fields.");
        const lease = await controlPlane.claimNext(identity.workerId);
        send(response, 200, { lease });
        return;
      }
      const jobId = decodeURIComponent((complete ?? fail)![1]!);
      if (!jobId.trim() || jobId.length > 200) throw new HttpError(400, "INVALID_PATH", "Job ID is invalid.");
      const leaseToken = requiredString(body, "leaseToken");
      if (complete) {
        if (!validResult(body.result)) throw new HttpError(400, "INVALID_RESULT", "Build result is malformed or exceeds the output limit.");
        const result = await controlPlane.complete(identity.workerId, jobId, leaseToken, body.result);
        send(response, 200, { job: result });
        return;
      }
      const error = requiredString(body, "error");
      const result = await controlPlane.fail(identity.workerId, jobId, leaseToken, error);
      send(response, 200, { job: result });
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, { error: { code: error.code, message: error.message } });
      } else if (error instanceof URIError) {
        send(response, 400, { error: { code: "INVALID_PATH", message: "Route contains invalid URL encoding." } });
      } else {
        // Do not disclose database errors, lease tokens, or internal control-plane details.
        send(response, 409, { error: { code: "WORKER_OPERATION_REJECTED", message: "The worker operation could not be completed." } });
      }
    }
  };
}
