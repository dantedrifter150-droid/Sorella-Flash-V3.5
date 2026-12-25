import { describe, expect, it, vi } from "vitest";
import { BuildVerificationService, type BuildRunnerRequest, type IsolatedBuildRunner } from "./build-verification.js";

const files = [
  { path: "package.json", content: JSON.stringify({ scripts: { build: "vite build" } }) },
  { path: "src/main.ts", content: "console.log('hello')" }
];

function runner(result = { exitCode: 0, stdout: "build ok", stderr: "", durationMs: 1250 }) {
  const run = vi.fn(async (_request: BuildRunnerRequest) => result);
  return { instance: { run } satisfies IsolatedBuildRunner, run };
}

describe("BuildVerificationService", () => {
  it("runs only the fixed build command through the injected isolated runner", async () => {
    const fake = runner();
    const service = new BuildVerificationService(fake.instance, { now: () => new Date("2026-01-01T00:00:00.000Z") });
    const result = await service.verify({ projectId: "demo", revision: 4, files });
    expect(result.status).toBe("passed");
    expect(fake.run).toHaveBeenCalledOnce();
    expect(fake.run.mock.calls[0]?.[0].command).toEqual(["npm", "run", "build"]);
    expect(fake.run.mock.calls[0]?.[0].networkAccess).toBe("disabled");
    expect(fake.run.mock.calls[0]?.[0].secrets).toEqual([]);
  });

  it("does not run projects without a build script", async () => {
    const fake = runner();
    const service = new BuildVerificationService(fake.instance);
    const result = await service.verify({
      projectId: "demo", revision: 1,
      files: [{ path: "package.json", content: JSON.stringify({ scripts: { test: "vitest" } }) }]
    });
    expect(result.status).toBe("not_run");
    expect(fake.run).not.toHaveBeenCalled();
  });

  it("rejects traversal paths before calling the runner", async () => {
    const fake = runner();
    const service = new BuildVerificationService(fake.instance);
    const result = await service.verify({
      projectId: "demo", revision: 1,
      files: [...files, { path: "../secret", content: "no" }]
    });
    expect(result.status).toBe("not_run");
    expect(fake.run).not.toHaveBeenCalled();
  });

  it("reports a non-zero build exit as failed", async () => {
    const fake = runner({ exitCode: 2, stdout: "", stderr: "type error", durationMs: 20 });
    const result = await new BuildVerificationService(fake.instance).verify({ projectId: "demo", revision: 1, files });
    expect(result.status).toBe("failed");
    expect(result.issues).toHaveLength(1);
  });

  it("bounds build output", async () => {
    const fake = runner({ exitCode: 0, stdout: "x".repeat(100), stderr: "", durationMs: 10 });
    const result = await new BuildVerificationService(fake.instance, { maxOutputBytes: 40 }).verify({ projectId: "demo", revision: 1, files });
    expect(new TextEncoder().encode(result.output).byteLength).toBeLessThanOrEqual(40);
    expect(result.output).toContain("output truncated");
  });

  it("rejects malformed manifests without executing", async () => {
    const fake = runner();
    const result = await new BuildVerificationService(fake.instance).verify({
      projectId: "demo", revision: 1,
      files: [{ path: "package.json", content: "not-json" }]
    });
    expect(result.status).toBe("not_run");
    expect(fake.run).not.toHaveBeenCalled();
  });
});
