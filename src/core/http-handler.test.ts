import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { SorellaBuildApi, type ProjectAccessPolicy } from "./build-api.js";
import { createSorellaHttpHandler } from "./http-handler.js";
import type { SorellaBuildPipeline } from "./build-pipeline.js";
import type { ProjectWorkspace, ProjectWorkspaceStore } from "./project-workspace-store.js";

const servers: Server[] = [];

async function startServer(api: SorellaBuildApi): Promise<string> {
  const server = createServer((request, response) => {
    void createSorellaHttpHandler(api, {
      async authenticate(req) {
        return req.headers.authorization === "Bearer test-token" ? { userId: "user-1" } : null;
      }
    })(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return `http://127.0.0.1:${address.port}`;
}

function makeApi() {
  const workspace: ProjectWorkspace = {
    id: "project_1",
    name: "Demo",
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    files: [{ path: "index.html", content: "<h1>Hello</h1>" }]
  };
  const store: ProjectWorkspaceStore = {
    async create() { return workspace; },
    async get(id) { return id === workspace.id ? structuredClone(workspace) : null; },
    async list() { return [workspace]; },
    async save() { return workspace; },
    async delete() {}
  };
  const pipeline = { async prepare() { throw new Error("not used in route smoke tests"); } } as unknown as SorellaBuildPipeline;
  const policy: ProjectAccessPolicy = { async canAccess() { return true; } };
  return new SorellaBuildApi(pipeline, store, policy);
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
});

describe("Sorella Node HTTP handler", () => {
  it("serves a health check without requiring authentication", async () => {
    const base = await startServer(makeApi());
    const response = await fetch(base + "/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", service: "sorella-build-api" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("requires a verified identity for project routes", async () => {
    const base = await startServer(makeApi());
    const response = await fetch(base + "/v1/projects/project_1");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  });

  it("returns a project after authentication", async () => {
    const base = await startServer(makeApi());
    const response = await fetch(base + "/v1/projects/project_1", {
      headers: { authorization: "Bearer test-token" }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ project: { id: "project_1", revision: 1 } });
  });

  it("rejects invalid JSON and unknown routes with stable errors", async () => {
    const base = await startServer(makeApi());
    const badJson = await fetch(base + "/v1/builds", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: "{"
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ error: { code: "INVALID_JSON" } });

    const missing = await fetch(base + "/v1/unknown", { headers: { authorization: "Bearer test-token" } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "ROUTE_NOT_FOUND" } });
  });
});
