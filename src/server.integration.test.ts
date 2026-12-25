import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

let appProcess: ChildProcess | undefined;
let providerServer: Server | undefined;
let dataDirectory: string | undefined;

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to reserve a test port.");
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
  return address.port;
}

async function waitForHealth(url: string, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Sorella server exited early with code ${child.exitCode}.`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // The child process may still be starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error("Sorella server did not become healthy within six seconds.");
}

afterEach(async () => {
  if (appProcess && appProcess.exitCode === null) {
    const child = appProcess;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
      new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 2_000))
    ]);
  }
  appProcess = undefined;
  if (providerServer?.listening) {
    await new Promise<void>((resolveClose) => providerServer!.close(() => resolveClose()));
  }
  providerServer = undefined;
  if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
  dataDirectory = undefined;
});

describe("Sorella local application integration", () => {
  it("creates a project, generates a preview, applies approval, and persists the result", async () => {
    let completionCount = 0;
    providerServer = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ content?: string }>;
      };
      const userMessage = payload.messages?.[1]?.content ?? "{}";
      const requestData = JSON.parse(userMessage) as { task?: string };
      completionCount += 1;

      const content = requestData.task?.includes("implementation plan")
        ? JSON.stringify({
            summary: "Update the homepage",
            steps: ["Replace the homepage markup"],
            filesToChange: ["index.html"],
            risks: []
          })
        : JSON.stringify({
            summary: "A refreshed homepage",
            changes: [{
              path: "index.html",
              content: "<!doctype html><html><body><h1>Built by Sorella</h1></body></html>",
              reason: "Apply the requested homepage update"
            }],
            notes: []
          });

      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    const providerPort = await listen(providerServer);
    const appPort = await reservePort();
    const token = "integration-test-token-with-at-least-32-characters";
    dataDirectory = await mkdtemp(join(tmpdir(), "sorella-integration-"));

    appProcess = spawn(process.execPath, [resolve("dist/server.js")], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(appPort),
        SORELLA_API_TOKEN: token,
        MODEL_API_ENDPOINT: `http://127.0.0.1:${providerPort}/v1/chat/completions`,
        MODEL_API_KEY: "test-model-key",
        MODEL_NAME: "test-model",
        SORELLA_DATA_DIR: dataDirectory
      },
      stdio: "ignore"
    });

    const baseUrl = `http://127.0.0.1:${appPort}`;
    await waitForHealth(baseUrl, appProcess);

    const unauthorized = await fetch(`${baseUrl}/v1/projects`);
    expect(unauthorized.status).toBe(401);

    const created = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        name: "Integration project",
        files: [{ path: "index.html", content: "<h1>Original</h1>" }]
      })
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { project: { id: string; revision: number } };
    const projectId = createdBody.project.id;
    expect(createdBody.project.revision).toBe(1);

    const prepared = await fetch(`${baseUrl}/v1/builds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ projectId, prompt: "Refresh the homepage" })
    });
    expect(prepared.status).toBe(202);
    const preparedBody = await prepared.json() as {
      previewId: string;
      baseRevision: number;
      build: { preview: { changes: Array<{ path: string; after: string }> } };
    };
    expect(preparedBody.build.preview.changes).toHaveLength(1);
    expect(preparedBody.build.preview.changes[0]?.path).toBe("index.html");
    expect(preparedBody.build.preview.changes[0]?.after).toContain("Built by Sorella");

    const applied = await fetch(`${baseUrl}/v1/previews/${preparedBody.previewId}/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        explicitlyApproved: true,
        expectedRevision: preparedBody.baseRevision
      })
    });
    expect(applied.status).toBe(200);
    const appliedBody = await applied.json() as { applicationId: string };
    expect(appliedBody.applicationId).toBeTruthy();

    const project = await fetch(`${baseUrl}/v1/projects/${projectId}`, {
      headers: { authorization: `Bearer ${token}` }
    });
    expect(project.status).toBe(200);
    const projectBody = await project.json() as {
      project: { revision: number; files: Array<{ path: string; content: string }> };
    };
    expect(projectBody.project.revision).toBe(2);
    expect(projectBody.project.files[0]?.content).toContain("Built by Sorella");

    const rolledBack = await fetch(`${baseUrl}/v1/applications/${appliedBody.applicationId}/rollback`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ expectedCurrentRevision: 2 })
    });
    expect(rolledBack.status).toBe(200);
    const rollbackBody = await rolledBack.json() as {
      workspace: { revision: number; files: Array<{ path: string; content: string }> };
    };
    expect(rollbackBody.workspace.revision).toBe(3);
    expect(rollbackBody.workspace.files[0]?.content).toBe("<h1>Original</h1>");
    expect(completionCount).toBe(2);
  }, 15_000);
});
