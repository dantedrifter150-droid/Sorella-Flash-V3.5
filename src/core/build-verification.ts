import type { ProjectFile } from "./contracts.js";
import { normalizeProjectPath } from "./change-set.js";

export type BuildVerificationStatus = "passed" | "failed" | "not_run";

export interface BuildResourceLimits {
  timeoutMs: number;
  memoryMb: number;
  cpuCount: number;
  maxOutputBytes: number;
}

export interface BuildRunnerRequest {
  projectId: string;
  revision: number;
  files: ProjectFile[];
  command: readonly ["npm", "run", "build"];
  networkAccess: "disabled";
  secrets: readonly [];
  limits: BuildResourceLimits;
}

export interface BuildRunnerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface IsolatedBuildRunner {
  /**
   * Implementations MUST execute in a disposable isolated environment.
   * Never implement this by spawning project commands in the Sorella API process.
   */
  run(request: BuildRunnerRequest): Promise<BuildRunnerResult>;
}

export interface BuildVerificationResult {
  status: BuildVerificationStatus;
  projectId: string;
  revision: number;
  checkedAt: string;
  command?: string;
  durationMs?: number;
  exitCode?: number;
  output: string;
  issues: string[];
}

export interface BuildVerificationInput {
  projectId: string;
  revision: number;
  files: ProjectFile[];
}

export interface BuildVerificationOptions {
  now?: () => Date;
  limits?: Partial<BuildResourceLimits>;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxOutputBytes?: number;
}

const DEFAULT_LIMITS: BuildResourceLimits = {
  timeoutMs: 120_000,
  memoryMb: 2048,
  cpuCount: 2,
  maxOutputBytes: 20_000
};

const encoder = new TextEncoder();

function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

function cleanOutput(value: string, maxBytes: number): string {
  const withoutAnsi = value.replace(/\\u001b\\[[0-?]*[ -/]*[@-~]/g, "");
  const bytes = encoder.encode(withoutAnsi);
  if (bytes.byteLength <= maxBytes) return withoutAnsi;

  const marker = "\\n[output truncated]";
  const markerBytes = encoder.encode(marker);
  if (maxBytes <= markerBytes.byteLength) {
    return new TextDecoder().decode(markerBytes.slice(0, maxBytes));
  }
  const contentBudget = maxBytes - markerBytes.byteLength;
  return new TextDecoder().decode(bytes.slice(0, contentBudget)) + marker;
}

/**
 * Performs bounded preflight checks and delegates build execution to an injected
 * isolated runner. This module intentionally contains no shell/process execution.
 */
export class BuildVerificationService {
  private readonly now: () => Date;
  private readonly limits: BuildResourceLimits;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;

  constructor(
    private readonly runner: IsolatedBuildRunner,
    options: BuildVerificationOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.limits = { ...DEFAULT_LIMITS, ...options.limits, ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }) };
    this.maxFiles = options.maxFiles ?? 2_000;
    this.maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? 20 * 1024 * 1024;
    this.validateLimits();
  }

  async verify(input: BuildVerificationInput): Promise<BuildVerificationResult> {
    const checkedAt = this.now().toISOString();
    const issues = this.preflight(input);
    if (issues.length > 0) {
      return {
        status: "not_run",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        output: "",
        issues
      };
    }

    const manifest = input.files.find((file) => file.path === "package.json");
    if (!manifest) {
      return {
        status: "not_run",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        output: "",
        issues: ["No package.json was found; this verifier currently supports npm build scripts."]
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest.content);
    } catch {
      return {
        status: "not_run",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        output: "",
        issues: ["package.json is not valid JSON."]
      };
    }

    const scripts = parsed && typeof parsed === "object" && "scripts" in parsed
      ? (parsed as { scripts?: unknown }).scripts
      : undefined;
    const buildScript = scripts && typeof scripts === "object" && "build" in scripts
      ? (scripts as { build?: unknown }).build
      : undefined;

    if (typeof buildScript !== "string" || !buildScript.trim()) {
      return {
        status: "not_run",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        output: "",
        issues: ["package.json does not define a non-empty scripts.build command."]
      };
    }

    try {
      const run = await this.runner.run({
        projectId: input.projectId,
        revision: input.revision,
        files: input.files.map((file) => ({ ...file })),
        command: ["npm", "run", "build"],
        networkAccess: "disabled",
        secrets: [],
        limits: { ...this.limits }
      });
      const output = cleanOutput(
        [run.stdout, run.stderr].filter(Boolean).join("\n"),
        this.limits.maxOutputBytes
      );
      return {
        status: run.exitCode === 0 ? "passed" : "failed",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        command: "npm run build",
        durationMs: Math.max(0, run.durationMs),
        exitCode: run.exitCode,
        output,
        issues: run.exitCode === 0 ? [] : ["The isolated build command exited with a non-zero status."]
      };
    } catch (error) {
      return {
        status: "failed",
        projectId: input.projectId,
        revision: input.revision,
        checkedAt,
        command: "npm run build",
        output: "",
        issues: [error instanceof Error ? error.message : "The isolated build runner failed."]
      };
    }
  }

  private preflight(input: BuildVerificationInput): string[] {
    const issues: string[] = [];
    if (!input.projectId.trim()) issues.push("Project ID is required.");
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) issues.push("Revision must be a non-negative safe integer.");
    if (!Array.isArray(input.files)) return [...issues, "Project files must be an array."];
    if (input.files.length > this.maxFiles) issues.push(`Project exceeds the ${this.maxFiles}-file verification limit.`);

    const seen = new Set<string>();
    let totalBytes = 0;
    for (const file of input.files) {
      if (!file || typeof file.path !== "string" || typeof file.content !== "string") {
        issues.push("Every project file must contain a string path and content.");
        continue;
      }
      try {
        normalizeProjectPath(file.path);
      } catch {
        issues.push(`Unsafe project path: ${file.path}`);
      }
      if (seen.has(file.path)) issues.push(`Duplicate project path: ${file.path}`);
      seen.add(file.path);
      const size = byteLength(file.content);
      totalBytes += size;
      if (size > this.maxFileBytes) issues.push(`File exceeds the per-file limit: ${file.path}`);
    }
    if (totalBytes > this.maxTotalBytes) issues.push("Project exceeds the total verification input limit.");
    return [...new Set(issues)];
  }

  private validateLimits(): void {
    const values = Object.values(this.limits);
    if (values.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
      throw new Error("Build resource limits must be positive safe integers.");
    }
  }
}
