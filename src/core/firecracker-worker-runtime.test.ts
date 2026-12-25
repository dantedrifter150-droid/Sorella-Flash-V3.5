import { describe, expect, it, vi } from "vitest";
import { FirecrackerSandboxRuntime, type FirecrackerWorkerControlPlane } from "./firecracker-worker-runtime.js";
import type { SandboxRuntimePolicy } from "./sandbox-build-runner.js";

const policy: SandboxRuntimePolicy = {
  networkAccess: "disabled", secrets: [],
  limits: { timeoutMs: 120_000, memoryMb: 2048, cpuCount: 2, maxOutputBytes: 20_000 },
  workingDirectory: "/workspace", readOnlyRootFilesystem: true, nonRootUser: true, disposable: true
};

function makeControlPlane(overrides: Partial<FirecrackerWorkerControlPlane> = {}) {
  const control: FirecrackerWorkerControlPlane = {
    createMicroVm: vi.fn(async () => ({ sessionId: "vm-1", workerId: "worker-1" })),
    writeProjectFiles: vi.fn(async () => undefined), prepareDependencies: vi.fn(async () => undefined),
    execute: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 12 })),
    destroyMicroVm: vi.fn(async () => undefined), quarantineMicroVm: vi.fn(async () => undefined),
    ...overrides
  };
  return control;
}

describe("FirecrackerSandboxRuntime", () => {
  it("requests a locked-down disposable Firecracker microVM", async () => {
    const control = makeControlPlane();
    const session = await new FirecrackerSandboxRuntime(control).create(policy);
    expect(session.id).toBe("vm-1");
    expect(control.createMicroVm).toHaveBeenCalledWith(expect.objectContaining({
      isolation: "firecracker-microvm", jailer: "required", seccomp: "required", network: "none",
      metadataService: "disabled", hostMounts: [], rootFilesystem: "read-only", workspace: "ephemeral-tmpfs"
    }));
  });

  it("rejects malformed control-plane leases without throwing a raw type error", async () => {
    const nullLease = makeControlPlane({
      createMicroVm: vi.fn(async () => null as unknown as { sessionId: string; workerId: string })
    });
    await expect(new FirecrackerSandboxRuntime(nullLease).create(policy))
      .rejects.toThrow("incomplete microVM lease");
    expect(nullLease.quarantineMicroVm).not.toHaveBeenCalled();

    const invalidWorker = makeControlPlane({
      createMicroVm: vi.fn(async () => ({ sessionId: "vm-invalid", workerId: 42 } as unknown as { sessionId: string; workerId: string }))
    });
    await expect(new FirecrackerSandboxRuntime(invalidWorker).create(policy))
      .rejects.toThrow("incomplete microVM lease");
    expect(invalidWorker.quarantineMicroVm).not.toHaveBeenCalled();
  });

  it("rejects unsafe policy before provisioning", async () => {
    const control = makeControlPlane();
    await expect(new FirecrackerSandboxRuntime(control).create({ ...policy, networkAccess: "enabled" as unknown as "disabled" }))
      .rejects.toThrow("Sandbox policy");
    expect(control.createMicroVm).not.toHaveBeenCalled();
  });

  it("rejects unsafe paths and non-build commands", async () => {
    const control = makeControlPlane();
    const runtime = new FirecrackerSandboxRuntime(control);
    const session = await runtime.create(policy);
    await expect(runtime.writeFiles(session, [{ path: "../escape", content: "x" }])).rejects.toThrow("unsafe file path");
    await expect(runtime.execute(session, { executable: "npm", args: ["run", "test"] as unknown as ["run", "build"],
      workingDirectory: "/workspace", timeoutMs: 1000, maxOutputBytes: 1000 })).rejects.toThrow("command or limits");
    expect(control.writeProjectFiles).not.toHaveBeenCalled();
    expect(control.execute).not.toHaveBeenCalled();
  });

  it("uses offline dependency preparation and enforces lease lifecycle", async () => {
    const control = makeControlPlane();
    const runtime = new FirecrackerSandboxRuntime(control);
    const session = await runtime.create(policy);
    await runtime.prepareDependencies(session);
    expect(control.prepareDependencies).toHaveBeenCalledWith({ sessionId: "vm-1", workerId: "worker-1" }, { mode: "preloaded-cache-only", network: "none" });
    await runtime.destroy(session);
    await expect(runtime.prepareDependencies(session)).rejects.toThrow("Unknown, expired, or closing");
  });

  it("quarantines a microVM when destruction fails", async () => {
    const control = makeControlPlane({ destroyMicroVm: vi.fn(async () => { throw new Error("worker unreachable"); }) });
    const runtime = new FirecrackerSandboxRuntime(control);
    const session = await runtime.create(policy);
    await expect(runtime.destroy(session)).rejects.toThrow("session was quarantined");
    expect(control.quarantineMicroVm).toHaveBeenCalledOnce();
    await expect(runtime.prepareDependencies(session)).rejects.toThrow("Unknown, expired, or closing");
  });

  it("retains a closing lease if both destroy and quarantine fail", async () => {
    const control = makeControlPlane({
      destroyMicroVm: vi.fn(async () => { throw new Error("destroy failed"); }),
      quarantineMicroVm: vi.fn(async () => { throw new Error("quarantine failed"); })
    });
    const runtime = new FirecrackerSandboxRuntime(control);
    const session = await runtime.create(policy);
    await expect(runtime.destroy(session)).rejects.toThrow("lease retained");
    await expect(runtime.prepareDependencies(session)).rejects.toThrow("Unknown, expired, or closing");
  });
});