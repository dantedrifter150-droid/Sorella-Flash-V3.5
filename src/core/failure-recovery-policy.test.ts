import { describe, expect, it } from "vitest";
import { classifyBuildFailure } from "./failure-recovery-policy.js";

describe("classifyBuildFailure", () => {
  it("marks invalid requests and authorization failures as permanent", () => {
    expect(classifyBuildFailure("Invalid input: missing projectId")).toMatchObject({
      category: "permanent", retryable: false
    });
    expect(classifyBuildFailure("permission denied")).toMatchObject({
      category: "permanent", retryable: false
    });
  });

  it("marks network, timeout, and throttling failures as transient", () => {
    for (const message of ["ETIMEDOUT while contacting registry", "ECONNRESET", "HTTP 503", "rate limit exceeded"]) {
      expect(classifyBuildFailure(message)).toMatchObject({ category: "transient", retryable: true });
    }
  });

  it("keeps unknown failures retryable only within the caller's attempt budget", () => {
    expect(classifyBuildFailure("compiler process exited unexpectedly")).toMatchObject({
      category: "unknown", retryable: true
    });
  });

  it("rejects empty failure messages", () => {
    expect(() => classifyBuildFailure("  ")).toThrow(/non-empty/);
  });
});
