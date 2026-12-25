import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { WorkerCredentialAuthority } from "./worker-credentials.js";

describe("WorkerCredentialAuthority", () => {
  it("issues credentials that authenticate only the signed worker identity", async () => {
    const authority = new WorkerCredentialAuthority("s".repeat(48), { now: () => 100_000 });
    const token = authority.issue("worker-east");
    expect(authority.verify(token)).toEqual({ workerId: "worker-east" });
    const request = { headers: { authorization: "Bearer " + token } } as IncomingMessage;
    await expect(authority.authenticate(request)).resolves.toEqual({ workerId: "worker-east" });
  });

  it("rejects modified signatures and malformed tokens", () => {
    const authority = new WorkerCredentialAuthority("s".repeat(48), { now: () => 100_000 });
    const token = authority.issue("worker-east");
    const parts = token.split(".");
    const signature = parts[2]!;
    parts[2] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    expect(authority.verify(parts.join("."))).toBeNull();
    expect(authority.verify("not-a-worker-token")).toBeNull();
    expect(authority.verify(token + ".extra")).toBeNull();
  });

  it("rejects expired credentials", () => {
    let now = 100_000;
    const authority = new WorkerCredentialAuthority("s".repeat(48), { now: () => now });
    const token = authority.issue("worker-east", 1_000);
    now += 2_000;
    expect(authority.verify(token)).toBeNull();
  });

  it("enforces strong signing secrets and bounded credential lifetimes", () => {
    expect(() => new WorkerCredentialAuthority("too-short")).toThrow(/at least 32 bytes/);
    const authority = new WorkerCredentialAuthority("s".repeat(48));
    expect(() => authority.issue("worker-east", 999)).toThrow(/outside the allowed range/);
    expect(() => authority.issue("")).toThrow(/Worker ID is invalid/);
    expect(() => new WorkerCredentialAuthority("s".repeat(48), {
      defaultTtlMs: 60 * 60_000, maxTtlMs: 30 * 60_000
    })).toThrow(/lifetime configuration is invalid/);
  });

  it("rejects non-Bearer authorization headers", async () => {
    const authority = new WorkerCredentialAuthority("s".repeat(48));
    const request = { headers: { authorization: "Basic abc" } } as IncomingMessage;
    await expect(authority.authenticate(request)).resolves.toBeNull();
  });
});
