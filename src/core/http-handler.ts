import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiIdentity } from "./build-api.js";
import { BuildApiError, SorellaBuildApi } from "./build-api.js";

export interface SorellaHttpOptions {
  /** Resolve identity from a verified cookie/session/token. Never trust a body-supplied user ID. */
  authenticate(request: IncomingMessage): Promise<ApiIdentity | null>;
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

async function readJson(request: IncomingMessage, maxBytes: number): Promise<JsonObject> {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new BuildApiError("Content-Type must be application/json.", 400, "INVALID_CONTENT_TYPE");
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) {
      throw new BuildApiError("Request body exceeds the configured limit.", 400, "BODY_TOO_LARGE");
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new BuildApiError("A JSON request body is required.", 400, "EMPTY_BODY");

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BuildApiError("Request body contains invalid JSON.", 400, "INVALID_JSON");
  }
  if (!isObject(parsed)) throw new BuildApiError("Request body must be a JSON object.", 400, "INVALID_BODY");
  return parsed;
}

function requiredString(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new BuildApiError(`Field '${key}' must be a non-empty string.`, 400, "INVALID_REQUEST");
  }
  return value;
}

function requiredInteger(body: JsonObject, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new BuildApiError(`Field '${key}' must be a non-negative integer.`, 400, "INVALID_REQUEST");
  }
  return value;
}

/**
 * Creates a Node.js HTTP request handler. Mount it on a server/framework adapter;
 * this function deliberately does not open a network port itself.
 */
export function createSorellaHttpHandler(
  api: SorellaBuildApi,
  options: SorellaHttpOptions
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 10_000_000) {
    throw new Error("maxBodyBytes must be an integer between 1 and 10,000,000.");
  }

  return async (request, response) => {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://sorella.internal");
      const path = url.pathname;

      if (method === "GET" && path === "/health") {
        send(response, 200, { status: "ok", service: "sorella-build-api" });
        return;
      }

      const projectMatch = method === "GET" ? path.match(/^\/v1\/projects\/([^/]+)$/) : null;
      const buildRoute = method === "POST" && path === "/v1/builds";
      const applyMatch = method === "POST" ? path.match(/^\/v1\/previews\/([^/]+)\/apply$/) : null;
      const rollbackMatch = method === "POST" ? path.match(/^\/v1\/applications\/([^/]+)\/rollback$/) : null;

      if (!projectMatch && !buildRoute && !applyMatch && !rollbackMatch) {
        send(response, 404, { error: { code: "ROUTE_NOT_FOUND", message: "Route not found." } });
        return;
      }

      const identity = await options.authenticate(request);
      if (!identity?.userId?.trim()) {
        send(response, 401, { error: { code: "UNAUTHENTICATED", message: "Authentication is required." } });
        return;
      }

      if (projectMatch) {
        const projectId = decodeURIComponent(projectMatch[1]!);
        const project = await api.getProject(identity, projectId);
        send(response, 200, { project });
        return;
      }

      if (buildRoute) {
        const body = await readJson(request, maxBodyBytes);
        const result = await api.prepareBuild(identity, {
          projectId: requiredString(body, "projectId"),
          prompt: requiredString(body, "prompt")
        });
        send(response, 202, result);
        return;
      }

      if (applyMatch) {
        const body = await readJson(request, maxBodyBytes);
        if (typeof body.explicitlyApproved !== "boolean") {
          throw new BuildApiError("Field 'explicitlyApproved' must be a boolean.", 400, "INVALID_REQUEST");
        }
        const result = await api.applyPreview(identity, {
          previewId: decodeURIComponent(applyMatch[1]!),
          explicitlyApproved: body.explicitlyApproved,
          expectedRevision: requiredInteger(body, "expectedRevision")
        });
        send(response, 200, result);
        return;
      }

      if (rollbackMatch) {
        const body = await readJson(request, maxBodyBytes);
        const workspace = await api.rollback(identity, {
          applicationId: decodeURIComponent(rollbackMatch[1]!),
          expectedCurrentRevision: requiredInteger(body, "expectedCurrentRevision")
        });
        send(response, 200, { workspace });
      }
    } catch (error) {
      if (error instanceof BuildApiError) {
        send(response, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (error instanceof URIError) {
        send(response, 400, { error: { code: "INVALID_PATH", message: "Route contains invalid URL encoding." } });
        return;
      }
      // Do not leak provider, storage, or implementation details to callers.
      send(response, 500, { error: { code: "INTERNAL_ERROR", message: "An internal server error occurred." } });
    }
  };
}
