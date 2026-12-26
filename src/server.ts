import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { TaskSnapshot, TaskStore, ProjectFile } from "./core/contracts.js";
import { ModelGateway } from "./core/model-gateway.js";
import { OpenAICompatibleTransport } from "./core/openai-compatible-transport.js";
import { SorellaBuildPipeline } from "./core/build-pipeline.js";
import { SorellaBuildApi } from "./core/build-api.js";
import { createSorellaHttpHandler } from "./core/http-handler.js";
import { JsonFileProjectWorkspaceStore, WorkspaceStoreError } from "./core/project-workspace-store.js";
import { JsonFileBuildStateStore } from "./core/build-state-store.js";
import { WorkerControlPlane } from "./core/worker-control-plane.js";
import { createSorellaWorkerHttpHandler } from "./core/worker-http-handler.js";

class JsonFileTaskStore implements TaskStore {
  constructor(private readonly directory: string) {}

  async save(task: TaskSnapshot): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(task.id)) throw new Error("Task ID is invalid.");
    await mkdir(this.directory, { recursive: true });
    const destination = join(this.directory, `${task.id}.json`);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(task), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

interface ServerConfig {
  host: string;
  port: number;
  dataDirectory: string;
  apiToken: string;
  modelEndpoint: string;
  modelApiKey: string;
  modelName: string;
  workerId?: string;
  workerToken?: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function loadConfig(): ServerConfig {
  const port = Number(process.env.PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }
  const apiToken = requiredEnv("SORELLA_API_TOKEN");
  if (apiToken.length < 32) throw new Error("SORELLA_API_TOKEN must contain at least 32 characters.");
  const workerId = process.env.SORELLA_WORKER_ID?.trim();
  const workerToken = process.env.SORELLA_WORKER_TOKEN?.trim();
  if (Boolean(workerId) !== Boolean(workerToken)) throw new Error("SORELLA_WORKER_ID and SORELLA_WORKER_TOKEN must be configured together.");
  if (workerToken && workerToken.length < 32) throw new Error("SORELLA_WORKER_TOKEN must contain at least 32 characters.");
  return {
    host: process.env.HOST?.trim() || "127.0.0.1",
    port,
    dataDirectory: resolve(process.env.SORELLA_DATA_DIR?.trim() || "./.sorella-data"),
    apiToken,
    modelEndpoint: requiredEnv("MODEL_API_ENDPOINT"),
    modelApiKey: requiredEnv("MODEL_API_KEY"),
    modelName: requiredEnv("MODEL_NAME"),
    ...(workerId && workerToken ? { workerId, workerToken } : {})
  };
}

function authenticateToken(request: IncomingMessage, expectedToken: string): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body)
  });
  response.end(body);
}

async function readProjectBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new Error("Content-Type must be application/json.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += part.byteLength;
    if (bytes > 1_000_000) throw new Error("Request body exceeds 1 MB.");
    chunks.push(part);
  }
  if (bytes === 0) throw new Error("A JSON request body is required.");
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function parseProjectFiles(value: unknown): ProjectFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2_000) throw new Error("files must be an array with at most 2,000 entries.");
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`files[${index}] must be an object.`);
    }
    const file = entry as Record<string, unknown>;
    if (typeof file.path !== "string" || typeof file.content !== "string") {
      throw new Error(`files[${index}] requires string path and content fields.`);
    }
    return { path: file.path, content: file.content };
  });
}

async function start(): Promise<void> {
  const config = loadConfig();
  const workspaces = new JsonFileProjectWorkspaceStore(join(config.dataDirectory, "projects"));
  const buildState = new JsonFileBuildStateStore(join(config.dataDirectory, "build-state"));
  const tasks = new JsonFileTaskStore(join(config.dataDirectory, "tasks"));
  const model = new ModelGateway(new OpenAICompatibleTransport({
    endpoint: config.modelEndpoint,
    apiKey: config.modelApiKey,
    model: config.modelName
  }));
  const pipeline = new SorellaBuildPipeline(model, workspaces, tasks);
  // This first runnable server is intentionally single-owner and single-process.
  // It is bound to localhost by default; do not expose it as a multi-tenant service.
  const api = new SorellaBuildApi(pipeline, workspaces, {
    async canAccess(identity, _projectId, _permission) {
      return identity.userId === "local-owner";
    }
  }, Date.now, buildState);

  const workerControlPlane = config.workerId ? new WorkerControlPlane() : null;
  if (workerControlPlane && config.workerId) {
    await workerControlPlane.registerWorker({ workerId: config.workerId, maxConcurrentJobs: 1, labels: ["local-development"] });
  }
  const workerHandler = workerControlPlane && config.workerToken
    ? createSorellaWorkerHttpHandler(workerControlPlane, {
        async authenticateWorker(request) {
          return authenticateToken(request, config.workerToken!) ? { workerId: config.workerId! } : null;
        }
      })
    : null;

  const apiHandler = createSorellaHttpHandler(api, {
    async authenticate(request) {
      return authenticateToken(request, config.apiToken) ? { userId: "local-owner" } : null;
    }
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://sorella.local");
    if (url.pathname === "/health" && request.method === "GET") {
      sendJson(response, 200, { status: "ok", service: "sorella-build-api", mode: "single-owner-local" });
      return;
    }
    if (url.pathname.startsWith("/v1/worker/")) {
      if (!workerHandler) {
        sendJson(response, 503, { error: { code: "WORKER_NOT_CONFIGURED", message: "Worker execution is not configured on this server." } });
        return;
      }
      await workerHandler(request, response);
      return;
    }
    if (url.pathname === "/v1/build-queue/stats" && request.method === "GET") {
      if (!authenticateToken(request, config.apiToken)) {
        sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Authentication is required." } });
        return;
      }
      if (!workerControlPlane) {
        sendJson(response, 503, { error: { code: "WORKER_NOT_CONFIGURED", message: "Worker queue is not configured." } });
        return;
      }
      sendJson(response, 200, { queue: await workerControlPlane.queueStats() });
      return;
    }
    const buildJobMatch = request.method === "GET" ? url.pathname.match(/^\\/v1\\/build-jobs\\/([^/]+)$/) : null;
    if (buildJobMatch) {
      if (!authenticateToken(request, config.apiToken)) {
        sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Authentication is required." } });
        return;
      }
      if (!workerControlPlane) {
        sendJson(response, 503, { error: { code: "WORKER_NOT_CONFIGURED", message: "Worker queue is not configured." } });
        return;
      }
      let jobId: string;
      try { jobId = decodeURIComponent(buildJobMatch[1]!); }
      catch { sendJson(response, 400, { error: { code: "INVALID_JOB_ID", message: "Job ID is invalid." } }); return; }
      const job = await workerControlPlane.getJob(jobId);
      if (!job) {
        sendJson(response, 404, { error: { code: "JOB_NOT_FOUND", message: "Build job was not found." } });
        return;
      }
      sendJson(response, 200, { job: {
        id: job.id, status: job.status, projectId: job.payload.projectId, revision: job.payload.revision,
        attempts: job.attempts, maxAttempts: job.maxAttempts, createdAt: job.createdAt, updatedAt: job.updatedAt,
        ...(job.workerId ? { workerId: job.workerId } : {}),
        ...(job.result ? { result: job.result } : {}),
        ...(job.error ? { error: job.error } : {})
      } });
      return;
    }
    if (url.pathname === "/v1/build-jobs" && request.method === "POST") {
      if (!authenticateToken(request, config.apiToken)) {
        sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Authentication is required." } });
        return;
      }
      if (!workerControlPlane) {
        sendJson(response, 503, { error: { code: "WORKER_NOT_CONFIGURED", message: "Configure a worker before queueing isolated builds." } });
        return;
      }
      try {
        const body = await readProjectBody(request);
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        if (!projectId) throw new Error("projectId is required.");
        const workspace = await workspaces.get(projectId);
        if (!workspace) { sendJson(response, 404, { error: { code: "PROJECT_NOT_FOUND", message: "Project was not found." } }); return; }
        const job = await workerControlPlane.enqueue({
          projectId: workspace.id, revision: workspace.revision,
          files: workspace.files.map((file) => ({ ...file })),
          limits: { timeoutMs: 120_000, memoryMb: 2048, cpuCount: 2, maxOutputBytes: 20_000 }
        }, typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim() : `project:${workspace.id}:revision:${workspace.revision}`);
        sendJson(response, 202, { job: { id: job.id, status: job.status, projectId: job.payload.projectId, revision: job.payload.revision } });
      } catch (error) {
        sendJson(response, 400, { error: { code: "INVALID_BUILD_JOB", message: error instanceof Error ? error.message : "Build job could not be queued." } });
      }
      return;
    }
    if (url.pathname === "/v1/projects" && (request.method === "GET" || request.method === "POST")) {
      if (!authenticateToken(request, config.apiToken)) {
        sendJson(response, 401, { error: { code: "UNAUTHENTICATED", message: "Authentication is required." } });
        return;
      }
      try {
        if (request.method === "GET") {
          const projects = await workspaces.list();
          sendJson(response, 200, { projects: projects.map(({ id, name, revision, createdAt, updatedAt, files }) => ({
            id, name, revision, createdAt, updatedAt, fileCount: files.length
          })) });
          return;
        }
        const body = await readProjectBody(request);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 160) throw new Error("name must contain 1–160 characters.");
        const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : randomUUID();
        const workspace = await workspaces.create({ id, name, files: parseProjectFiles(body.files) });
        sendJson(response, 201, { project: workspace });
      } catch (error) {
        const status = error instanceof WorkspaceStoreError && error.code === "ALREADY_EXISTS" ? 409 : 400;
        sendJson(response, status, { error: { code: status === 409 ? "PROJECT_EXISTS" : "INVALID_PROJECT", message: error instanceof Error ? error.message : "Project request failed." } });
      }
      return;
    }
    await apiHandler(request, response);
  });

  const maintenanceTimer = workerControlPlane
    ? setInterval(() => {
        void workerControlPlane.expireLeases().catch((error: unknown) => {
          console.error("Worker lease maintenance failed:", error instanceof Error ? error.message : "unknown error");
        });
      }, 10_000)
    : null;
  maintenanceTimer?.unref();

  server.listen(config.port, config.host, () => {
    console.log(`Sorella API listening on http://${config.host}:${config.port}`);
    console.log(`Data directory: ${config.dataDirectory}`);
    console.log(`Mode: single-owner local development; filesystem persistence; ${workerControlPlane ? "in-memory worker queue enabled" : "worker execution disabled"}.`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}; closing Sorella API.`);
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    server.close((error) => {
      if (error) {
        console.error("Server shutdown failed.");
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  start().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Sorella startup failed.");
    process.exitCode = 1;
  });
}
