import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSorellaWorkerHttpHandler, type WorkerControlPlanePort } from "./worker-http-handler.js";

const servers: Server[] = [];
const lease = {
  jobId: "job-1", leaseToken: "secret-lease-token", expiresAt: 1_800_000_000_000, attempt: 1,
  payload: { projectId: "project-1", revision: 2, files: [], limits: { timeoutMs: 1000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 1000 } }
};
function makeControlPlane() {
  return {
    heartbeat: vi.fn(async (workerId: string, activeJobIds: string[]) => ({
      workerId, maxConcurrentJobs: 1, availability: "online" as const, activeJobs: activeJobIds.length,
      lastHeartbeatAt: 1, registeredAt: 1
    })),
    setWorkerAvailability: vi.fn(async (workerId: string, availability: "draining" | "offline") => ({
      workerId, maxConcurrentJobs: 1, availability, activeJobs: 0, lastHeartbeatAt: 1, registeredAt: 1
    })),
    claimNext: vi.fn(async (workerId: string) => workerId === "worker-a" ? lease : null),
    complete: vi.fn(async (workerId: string, jobId: string, token: string, result: unknown) => ({ workerId, jobId, token, result })),
    fail: vi.fn(async (workerId: string, jobId: string, token: string, error: string) => ({ workerId, jobId, token, error }))
  } satisfies WorkerControlPlanePort;
}
async function startServer(controlPlane: WorkerControlPlanePort, authenticated = true): Promise<string> {
  const handler = createSorellaWorkerHttpHandler(controlPlane, {
    async authenticateWorker(request) {
      if (!authenticated || request.headers.authorization !== "Bearer worker-a-secret") return null;
      return { workerId: "worker-a" };
    }
  });
  const server = createServer((request, response) => { void handler(request, response); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  return `http://127.0.0.1:${address.port}`;
}
const auth = { authorization: "Bearer worker-a-secret", "content-type": "application/json" };

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }));
});

describe("authenticated worker HTTP handler", () => {
  it("rejects unauthenticated worker requests before touching the control plane", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp, false);
    const response = await fetch(base + "/v1/worker/claim", { method: "POST", headers: auth, body: "{}" });
    expect(response.status).toBe(401);
    expect(cp.claimNext).not.toHaveBeenCalled();
  });

  it("derives worker identity from authentication, not request JSON", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/claim", {
      method: "POST", headers: auth, body: JSON.stringify({ workerId: "victim-worker" })
    });
    expect(response.status).toBe(400);
    expect(cp.claimNext).not.toHaveBeenCalled();
  });

  it("returns a lease only to the authenticated worker that claimed it", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/claim", { method: "POST", headers: auth, body: "{}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ lease: { jobId: "job-1", leaseToken: "secret-lease-token" } });
    expect(cp.claimNext).toHaveBeenCalledWith("worker-a");
  });

  it("uses authenticated identity when renewing a heartbeat", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/heartbeat", {
      method: "POST", headers: auth, body: JSON.stringify({ activeJobIds: ["job-1"] })
    });
    expect(response.status).toBe(200);
    expect(cp.heartbeat).toHaveBeenCalledWith("worker-a", ["job-1"], undefined);
  });

  it("validates and forwards worker load telemetry on heartbeat", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/heartbeat", {
      method: "POST", headers: auth,
      body: JSON.stringify({ activeJobIds: [], load: { cpuPercent: 94, memoryPercent: 60 } })
    });
    expect(response.status).toBe(200);
    expect(cp.heartbeat).toHaveBeenCalledWith("worker-a", [], { cpuPercent: 94, memoryPercent: 60 });
    const invalid = await fetch(base + "/v1/worker/heartbeat", {
      method: "POST", headers: auth,
      body: JSON.stringify({ activeJobIds: [], load: { cpuPercent: 101, memoryPercent: 60 } })
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_LOAD" } });
  });

  it("allows authenticated workers to drain or go offline, but not self-register online", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const draining = await fetch(base + "/v1/worker/availability", {
      method: "POST", headers: auth, body: JSON.stringify({ availability: "draining" })
    });
    expect(draining.status).toBe(200);
    expect(cp.setWorkerAvailability).toHaveBeenCalledWith("worker-a", "draining");
    const offline = await fetch(base + "/v1/worker/availability", {
      method: "POST", headers: auth, body: JSON.stringify({ availability: "offline" })
    });
    expect(offline.status).toBe(200);
    expect(cp.setWorkerAvailability).toHaveBeenCalledWith("worker-a", "offline");
    const online = await fetch(base + "/v1/worker/availability", {
      method: "POST", headers: auth, body: JSON.stringify({ availability: "online" })
    });
    expect(online.status).toBe(400);
    expect(cp.setWorkerAvailability).toHaveBeenCalledTimes(2);
  });

  it("settles results using the authenticated worker and lease token", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/jobs/job-1/complete", {
      method: "POST", headers: auth,
      body: JSON.stringify({ leaseToken: "secret-lease-token", result: { exitCode: 0, stdout: "ok", stderr: "", durationMs: 20 } })
    });
    expect(response.status).toBe(200);
    expect(cp.complete).toHaveBeenCalledWith("worker-a", "job-1", "secret-lease-token", {
      exitCode: 0, stdout: "ok", stderr: "", durationMs: 20
    });
  });

  it("rejects oversized results and invalid heartbeat job lists", async () => {
    const cp = makeControlPlane();
    const base = await startServer(cp);
    const badResult = await fetch(base + "/v1/worker/jobs/job-1/complete", {
      method: "POST", headers: auth,
      body: JSON.stringify({ leaseToken: "token", result: { exitCode: 0, stdout: "x".repeat(1_000_001), stderr: "", durationMs: 1 } })
    });
    expect(badResult.status).toBe(400);
    expect(await badResult.json()).toMatchObject({ error: { code: "INVALID_RESULT" } });
    const badHeartbeat = await fetch(base + "/v1/worker/heartbeat", {
      method: "POST", headers: auth, body: JSON.stringify({ activeJobIds: ["job-1", "job-1"] })
    });
    expect(badHeartbeat.status).toBe(400);
    expect(cp.heartbeat).not.toHaveBeenCalled();
  });

  it("does not reveal internal control-plane errors", async () => {
    const cp = makeControlPlane();
    cp.claimNext.mockRejectedValueOnce(new Error("database password=secret"));
    const base = await startServer(cp);
    const response = await fetch(base + "/v1/worker/claim", { method: "POST", headers: auth, body: "{}" });
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("database password");
  });
});


describe("worker credential authority through the HTTP boundary", () => {
  const signingSecret = "integration-test-secret-material-at-least-32-bytes";

  async function startCredentialServer(
    controlPlane: WorkerControlPlanePort,
    isCredentialRevoked: (credentialId: string) => Promise<boolean>
  ): Promise<{ base: string; token: string }> {
    const { WorkerCredentialAuthority } = await import("./worker-credentials.js");
    const authority = new WorkerCredentialAuthority(signingSecret, { isCredentialRevoked });
    const token = authority.issue("worker-a");
    const handler = createSorellaWorkerHttpHandler(controlPlane, {
      authenticateWorker: (request) => authority.authenticate(request)
    });
    const server = createServer((request, response) => { void handler(request, response); });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    return { base: `http://127.0.0.1:${address.port}`, token };
  }

  it("accepts a valid signed credential and uses its subject as the worker identity", async () => {
    const cp = makeControlPlane();
    const revocationLookup = vi.fn(async () => false);
    const { base, token } = await startCredentialServer(cp, revocationLookup);
    const response = await fetch(base + "/v1/worker/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}"
    });

    expect(response.status).toBe(200);
    expect(cp.claimNext).toHaveBeenCalledWith("worker-a");
    expect(revocationLookup).toHaveBeenCalledOnce();
  });

  it("rejects a revoked signed credential before the control plane is reached", async () => {
    const cp = makeControlPlane();
    const revokedIds = new Set<string>();
    const { base, token } = await startCredentialServer(cp, async (credentialId) => revokedIds.has(credentialId));
    const { WorkerCredentialAuthority } = await import("./worker-credentials.js");
    const authority = new WorkerCredentialAuthority(signingSecret);
    const claims = authority.verify(token);
    expect(claims).toEqual({ workerId: "worker-a" });

    // Extract the credential ID only inside this test so the revocation callback
    // can model the durable store's lookup result.
    const payload = JSON.parse(Buffer.from(token.split(".")[2]!, "base64url").toString("utf8")) as { jti: string };
    revokedIds.add(payload.jti);
    const response = await fetch(base + "/v1/worker/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}"
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "WORKER_UNAUTHENTICATED" } });
    expect(cp.claimNext).not.toHaveBeenCalled();
  });

  it("fails closed at the HTTP boundary when the revocation store is unavailable", async () => {
    const cp = makeControlPlane();
    const { base, token } = await startCredentialServer(cp, async () => {
      throw new Error("database connection details must remain private");
    });
    const response = await fetch(base + "/v1/worker/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}"
    });

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("database connection details");
    expect(cp.claimNext).not.toHaveBeenCalled();
  });

  it("rejects a credential presented for a different worker without accepting caller-supplied identity", async () => {
    const cp = makeControlPlane();
    const { base, token } = await startCredentialServer(cp, async () => false);
    const response = await fetch(base + "/v1/worker/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workerId: "worker-victim" })
    });

    expect(response.status).toBe(400);
    expect(cp.claimNext).not.toHaveBeenCalled();
  });
});
