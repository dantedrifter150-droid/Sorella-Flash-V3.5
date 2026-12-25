import { normalizeProjectPath } from "./change-set.js";
import type { BuildRunnerRequest, BuildRunnerResult } from "./build-verification.js";
import type { SandboxCommand, SandboxRuntime, SandboxRuntimePolicy, SandboxSession } from "./sandbox-build-runner.js";

export interface FirecrackerWorkerSpec {
  isolation: "firecracker-microvm";
  jailer: "required";
  seccomp: "required";
  kernelProfile: "sorella-build-locked";
  rootFilesystem: "read-only";
  workspace: "ephemeral-tmpfs";
  network: "none";
  metadataService: "disabled";
  hostMounts: readonly [];
  hostEnvironment: "none";
  uid: 1000;
  diskLimitMb: number;
  processLimit: number;
  limits: SandboxRuntimePolicy["limits"];
}

export interface FirecrackerWorkerLease { sessionId: string; workerId: string; }

/** Trusted control plane: implement these operations on dedicated Linux/KVM workers. */
export interface FirecrackerWorkerControlPlane {
  createMicroVm(spec: FirecrackerWorkerSpec): Promise<FirecrackerWorkerLease>;
  writeProjectFiles(lease: FirecrackerWorkerLease, files: BuildRunnerRequest["files"]): Promise<void>;
  prepareDependencies(lease: FirecrackerWorkerLease, policy: { mode: "preloaded-cache-only"; network: "none" }): Promise<void>;
  execute(lease: FirecrackerWorkerLease, command: SandboxCommand): Promise<BuildRunnerResult>;
  destroyMicroVm(lease: FirecrackerWorkerLease): Promise<void>;
  quarantineMicroVm(lease: FirecrackerWorkerLease, reason: string): Promise<void>;
}

interface ActiveLease { workerId: string; state: "active" | "closing"; }

export class FirecrackerRuntimeError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "FirecrackerRuntimeError"; }
}

const MAX_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_MEMORY_MB = 8192;
const MAX_CPU_COUNT = 8;
const MAX_OUTPUT_BYTES = 1_000_000;
const DISK_LIMIT_MB = 2048;
const PROCESS_LIMIT = 256;

function validPositiveInteger(value: number): boolean { return Number.isSafeInteger(value) && value > 0; }

/** Firecracker-backed SandboxRuntime adapter; infrastructure enforcement belongs to the worker. */
export class FirecrackerSandboxRuntime implements SandboxRuntime {
  private readonly leases = new Map<string, ActiveLease>();
  constructor(private readonly controlPlane: FirecrackerWorkerControlPlane) {}

  async create(policy: SandboxRuntimePolicy): Promise<SandboxSession> {
    this.assertPolicy(policy);
    const lease = await this.controlPlane.createMicroVm({
      isolation: "firecracker-microvm", jailer: "required", seccomp: "required",
      kernelProfile: "sorella-build-locked", rootFilesystem: "read-only",
      workspace: "ephemeral-tmpfs", network: "none", metadataService: "disabled",
      hostMounts: [], hostEnvironment: "none", uid: 1000,
      diskLimitMb: DISK_LIMIT_MB, processLimit: PROCESS_LIMIT, limits: { ...policy.limits }
    });
    // Treat the control-plane response as untrusted runtime data despite its TypeScript type.
    const leaseObject = typeof lease === "object" && lease !== null;
    const sessionId = leaseObject && typeof lease.sessionId === "string" ? lease.sessionId.trim() : "";
    const workerId = leaseObject && typeof lease.workerId === "string" ? lease.workerId.trim() : "";
    if (!sessionId || !workerId) {
      // Quarantine only when both identifiers have the expected shape; never pass malformed
      // identifiers back into the control plane and risk targeting an unrelated worker.
      if (sessionId && leaseObject && typeof lease.workerId === "string") {
        try {
          await this.controlPlane.quarantineMicroVm(
            { sessionId, workerId: lease.workerId },
            "Worker returned an incomplete microVM lease."
          );
        } catch (error) {
          throw new FirecrackerRuntimeError("Invalid lease quarantine failed.", { cause: error });
        }
      }
      throw new FirecrackerRuntimeError("Worker returned an incomplete microVM lease.");
    }
    // A duplicate ID may belong to an existing active session; never quarantine it here.
    if (this.leases.has(sessionId)) throw new FirecrackerRuntimeError("Worker returned a duplicate microVM session ID.");
    this.leases.set(sessionId, { workerId, state: "active" });
    return { id: sessionId };
  }

  async writeFiles(session: SandboxSession, files: BuildRunnerRequest["files"]): Promise<void> {
    const lease = this.requireActiveLease(session);
    const seen = new Set<string>();
    for (const file of files) {
      let normalized: string;
      try { normalized = normalizeProjectPath(file.path); }
      catch (error) { throw new FirecrackerRuntimeError("Project contains an unsafe file path.", { cause: error }); }
      if (normalized !== file.path || seen.has(normalized)) throw new FirecrackerRuntimeError("Project contains a non-canonical or duplicate file path.");
      seen.add(normalized);
    }
    await this.controlPlane.writeProjectFiles(this.toWorkerLease(session), files.map((file) => ({ ...file })));
  }

  async prepareDependencies(session: SandboxSession): Promise<void> {
    this.requireActiveLease(session);
    await this.controlPlane.prepareDependencies(this.toWorkerLease(session), { mode: "preloaded-cache-only", network: "none" });
  }

  async execute(session: SandboxSession, command: SandboxCommand): Promise<BuildRunnerResult> {
    this.requireActiveLease(session);
    if (command.executable !== "npm" || command.args.length !== 2 || command.args[0] !== "run" || command.args[1] !== "build" ||
      command.workingDirectory !== "/workspace" || !validPositiveInteger(command.timeoutMs) || command.timeoutMs > MAX_TIMEOUT_MS ||
      !validPositiveInteger(command.maxOutputBytes) || command.maxOutputBytes > MAX_OUTPUT_BYTES) {
      throw new FirecrackerRuntimeError("The requested command or limits violate the worker policy.");
    }
    return this.controlPlane.execute(this.toWorkerLease(session), { ...command, args: ["run", "build"] });
  }

  async destroy(session: SandboxSession): Promise<void> {
    const lease = this.requireActiveLease(session);
    const workerLease = { sessionId: session.id, workerId: lease.workerId };
    lease.state = "closing";
    try { await this.controlPlane.destroyMicroVm(workerLease); this.leases.delete(session.id); }
    catch (destroyError) {
      try {
        await this.controlPlane.quarantineMicroVm(workerLease, "MicroVM destruction failed; isolate worker for operator cleanup.");
        this.leases.delete(session.id);
      } catch (quarantineError) {
        throw new FirecrackerRuntimeError("MicroVM destruction and quarantine failed; lease retained for operator intervention.",
          { cause: new AggregateError([destroyError, quarantineError]) });
      }
      throw new FirecrackerRuntimeError("MicroVM destruction failed; the session was quarantined.", { cause: destroyError });
    }
  }

  private requireActiveLease(session: SandboxSession): ActiveLease {
    const lease = this.leases.get(session.id);
    if (!lease || lease.state !== "active") throw new FirecrackerRuntimeError("Unknown, expired, or closing microVM session.");
    return lease;
  }

  private toWorkerLease(session: SandboxSession): FirecrackerWorkerLease {
    const lease = this.requireActiveLease(session);
    return { sessionId: session.id, workerId: lease.workerId };
  }

  private assertPolicy(policy: SandboxRuntimePolicy): void {
    const limits = policy.limits;
    if (policy.networkAccess !== "disabled" || policy.secrets.length !== 0 || policy.workingDirectory !== "/workspace" ||
      policy.readOnlyRootFilesystem !== true || policy.nonRootUser !== true || policy.disposable !== true ||
      !validPositiveInteger(limits.timeoutMs) || limits.timeoutMs > MAX_TIMEOUT_MS ||
      !validPositiveInteger(limits.memoryMb) || limits.memoryMb > MAX_MEMORY_MB ||
      !validPositiveInteger(limits.cpuCount) || limits.cpuCount > MAX_CPU_COUNT ||
      !validPositiveInteger(limits.maxOutputBytes) || limits.maxOutputBytes > MAX_OUTPUT_BYTES) {
      throw new FirecrackerRuntimeError("Sandbox policy is missing a required isolation control or exceeds worker limits.");
    }
  }
}