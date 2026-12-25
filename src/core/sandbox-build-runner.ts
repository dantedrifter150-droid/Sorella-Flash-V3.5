import { normalizeProjectPath } from "./change-set.js";
import type {
  BuildRunnerRequest,
  BuildRunnerResult,
  IsolatedBuildRunner
} from "./build-verification.js";

export interface SandboxSession {
  id: string;
}

export interface SandboxRuntimePolicy {
  networkAccess: "disabled";
  secrets: readonly [];
  limits: BuildRunnerRequest["limits"];
  workingDirectory: "/workspace";
  readOnlyRootFilesystem: true;
  nonRootUser: true;
  disposable: true;
}

export interface SandboxCommand {
  executable: "npm";
  args: readonly ["run", "build"];
  workingDirectory: "/workspace";
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface SandboxRuntime {
  /**
   * Creates a disposable VM/container with the exact policy supplied.
   * Provider adapters must enforce these settings at the infrastructure boundary.
   */
  create(policy: SandboxRuntimePolicy): Promise<SandboxSession>;
  writeFiles(session: SandboxSession, files: BuildRunnerRequest["files"]): Promise<void>;
  /**
   * Dependency preparation must use an approved preloaded/cache strategy.
   * It must not enable unrestricted network access or import host credentials.
   */
  prepareDependencies(session: SandboxSession): Promise<void>;
  execute(session: SandboxSession, command: SandboxCommand): Promise<BuildRunnerResult>;
  destroy(session: SandboxSession): Promise<void>;
}

export class SandboxExecutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandboxExecutionError";
  }
}

/**
 * Converts the provider-neutral sandbox runtime into the isolated build runner
 * consumed by BuildVerificationService. It never runs commands on the API host.
 */
export class SandboxBuildRunner implements IsolatedBuildRunner {
  constructor(private readonly runtime: SandboxRuntime) {}

  async run(request: BuildRunnerRequest): Promise<BuildRunnerResult> {
    if (
      request.command.length !== 3 ||
      request.command[0] !== "npm" ||
      request.command[1] !== "run" ||
      request.command[2] !== "build"
    ) {
      throw new SandboxExecutionError("Only the fixed npm build command is permitted.");
    }
    if (request.networkAccess !== "disabled" || request.secrets.length !== 0) {
      throw new SandboxExecutionError("Build sandboxes must have networking disabled and receive no secrets.");
    }

    const seen = new Set<string>();
    for (const file of request.files) {
      let normalized: string;
      try {
        normalized = normalizeProjectPath(file.path);
      } catch {
        throw new SandboxExecutionError(`Unsafe project path: ${file.path}`);
      }
      if (normalized !== file.path || seen.has(normalized)) {
        throw new SandboxExecutionError(`Invalid or duplicate project path: ${file.path}`);
      }
      seen.add(normalized);
    }

    const session = await this.runtime.create({
      networkAccess: "disabled",
      secrets: [],
      limits: { ...request.limits },
      workingDirectory: "/workspace",
      readOnlyRootFilesystem: true,
      nonRootUser: true,
      disposable: true
    });

    let result: BuildRunnerResult | undefined;
    let executionError: unknown;
    try {
      await this.runtime.writeFiles(session, request.files.map((file) => ({ ...file })));
      await this.runtime.prepareDependencies(session);
      result = await this.runtime.execute(session, {
        executable: "npm",
        args: ["run", "build"],
        workingDirectory: "/workspace",
        timeoutMs: request.limits.timeoutMs,
        maxOutputBytes: request.limits.maxOutputBytes
      });
    } catch (error) {
      executionError = error;
    }

    try {
      await this.runtime.destroy(session);
    } catch (cleanupError) {
      throw new SandboxExecutionError(
        "Sandbox cleanup failed; the runtime must quarantine the session for infrastructure cleanup.",
        { cause: cleanupError }
      );
    }

    if (executionError !== undefined) {
      throw new SandboxExecutionError(
        "Sandbox build execution failed.",
        { cause: executionError }
      );
    }
    if (!result) throw new SandboxExecutionError("Sandbox returned no build result.");
    return result;
  }
}
