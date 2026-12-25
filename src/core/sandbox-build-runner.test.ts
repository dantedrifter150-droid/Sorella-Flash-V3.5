import { describe, expect, it, vi } from "vitest";
import { SandboxBuildRunner, type SandboxRuntime } from "./sandbox-build-runner.js";
import type { BuildRunnerRequest } from "./build-verification.js";

const request: BuildRunnerRequest = {
  projectId: "demo",
  revision: 2,
  files: [{ path: "package.json", content: '{"scripts":{"build":"vite build"}}' }],
  command: ["npm", "run", "build"],
  networkAccess: "disabled",
  secrets: [],
  limits: { timeoutMs: 1000, memoryMb: 512, cpuCount: 1, maxOutputBytes: 1000 }
};

function makeRuntime(overrides: Partial<SandboxRuntime> = {}) {
  const runtime: SandboxRuntime = {
    create: vi.fn(async () => ({ id: "sandbox-1" })),
    writeFiles: vi.fn(async () => undefined),
    prepareDependencies: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 10 })),
    destroy: vi.fn(async () => undefined),
    ...overrides
  };
  return runtime;
}

describe("SandboxBuildRunner", () => {
  it("creates a restricted sandbox and runs only npm run build", async () => {
    const runtime = makeRuntime();
    const result = await new SandboxBuildRunner(runtime).run(request);
    expect(result.exitCode).toBe(0);
    expect(runtime.create).toHaveBeenCalledWith(expect.objectContaining({
      networkAccess: "disabled", secrets: [], readOnlyRootFilesystem: true,
      nonRootUser: true, disposable: true
    }));
    expect(runtime.prepareDependencies).toHaveBeenCalledOnce();
    expect(runtime.execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      executable: "npm", args: ["run", "build"], timeoutMs: 1000
    }));
    expect(runtime.destroy).toHaveBeenCalledOnce();
  });

  it("destroys the sandbox after a build execution failure", async () => {
    const runtime = makeRuntime({ execute: vi.fn(async () => { throw new Error("runner crashed"); }) });
    await expect(new SandboxBuildRunner(runtime).run(request)).rejects.toThrow("Sandbox build execution failed");
    expect(runtime.destroy).toHaveBeenCalledOnce();
  });

  it("destroys the sandbox after dependency preparation failure", async () => {
    const runtime = makeRuntime({ prepareDependencies: vi.fn(async () => { throw new Error("cache miss"); }) });
    await expect(new SandboxBuildRunner(runtime).run(request)).rejects.toThrow("Sandbox build execution failed");
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(runtime.destroy).toHaveBeenCalledOnce();
  });

  it("rejects unsafe file paths before creating a sandbox", async () => {
    const runtime = makeRuntime();
    await expect(new SandboxBuildRunner(runtime).run({
      ...request, files: [{ path: "../outside", content: "x" }]
    })).rejects.toThrow("Unsafe project path");
    expect(runtime.create).not.toHaveBeenCalled();
  });

  it("fails closed when cleanup fails", async () => {
    const runtime = makeRuntime({ destroy: vi.fn(async () => { throw new Error("cleanup unavailable"); }) });
    await expect(new SandboxBuildRunner(runtime).run(request)).rejects.toThrow("Sandbox cleanup failed");
  });
});
