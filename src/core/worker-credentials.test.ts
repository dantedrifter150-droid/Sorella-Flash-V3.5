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
    const signature = parts[3]!;
    parts[3] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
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

  it("supports overlapping signing keys during credential rotation", () => {
    const oldSecret = "o".repeat(48);
    const newSecret = "n".repeat(48);
    const oldAuthority = new WorkerCredentialAuthority(oldSecret, {
      keyId: "worker-key-old", now: () => 100_000
    });
    const oldToken = oldAuthority.issue("worker-east");
    const rotatedAuthority = new WorkerCredentialAuthority(newSecret, {
      keyId: "worker-key-new",
      previousKeys: [{ keyId: "worker-key-old", secret: oldSecret }],
      now: () => 100_000
    });
    const newToken = rotatedAuthority.issue("worker-east");
    expect(newToken.split(".")[1]).toBe("worker-key-new");
    expect(rotatedAuthority.verify(oldToken)).toEqual({ workerId: "worker-east" });
    expect(rotatedAuthority.verify(newToken)).toEqual({ workerId: "worker-east" });
    expect(oldAuthority.verify(newToken)).toBeNull();

    const retiredAuthority = new WorkerCredentialAuthority(newSecret, {
      keyId: "worker-key-new", now: () => 100_000
    });
    expect(retiredAuthority.verify(oldToken)).toBeNull();
    expect(retiredAuthority.verify(newToken)).toEqual({ workerId: "worker-east" });
  });

  it("rejects duplicate or weak previous signing keys", () => {
    expect(() => new WorkerCredentialAuthority("n".repeat(48), {
      keyId: "same", previousKeys: [{ keyId: "same", secret: "o".repeat(48) }]
    })).toThrow(/unique and valid/);
    expect(() => new WorkerCredentialAuthority("n".repeat(48), {
      previousKeys: [{ keyId: "old", secret: "short" }]
    })).toThrow(/at least 32 bytes/);
  });

  it("rejects credentials marked revoked by the configured revocation store", async () => {
    const revokedIds = new Set<string>();
    const authority = new WorkerCredentialAuthority("r".repeat(48), {
      isCredentialRevoked: async (credentialId) => revokedIds.has(credentialId)
    });
    const token = authority.issue("worker-east");
    const claims = JSON.parse(Buffer.from(token.split(".")[2]!, "base64url").toString("utf8")) as { jti: string };
    const request = { headers: { authorization: "Bearer " + token } } as IncomingMessage;
    await expect(authority.authenticate(request)).resolves.toEqual({ workerId: "worker-east" });
    revokedIds.add(claims.jti);
    await expect(authority.authenticate(request)).resolves.toBeNull();
    // Synchronous cryptographic verification remains separate from revocation I/O.
    expect(authority.verify(token)).toEqual({ workerId: "worker-east" });
  });

  it("fails closed when the credential revocation store is unavailable", async () => {
    const authority = new WorkerCredentialAuthority("r".repeat(48), {
      isCredentialRevoked: async () => { throw new Error("revocation database unavailable"); }
    });
    const token = authority.issue("worker-east");
    const request = { headers: { authorization: "Bearer " + token } } as IncomingMessage;
    await expect(authority.authenticate(request)).resolves.toBeNull();
  });

  it("rejects non-Bearer authorization headers", async () => {
    const authority = new WorkerCredentialAuthority("s".repeat(48));
    const request = { headers: { authorization: "Basic abc" } } as IncomingMessage;
    await expect(authority.authenticate(request)).resolves.toBeNull();
  });
});
