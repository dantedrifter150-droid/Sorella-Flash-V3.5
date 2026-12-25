import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WorkerIdentity } from "./worker-http-handler.js";

export interface WorkerCredentialKey {
  keyId: string;
  secret: string | Uint8Array;
}

export interface WorkerCredentialOptions {
  now?: () => number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  keyId?: string;
  previousKeys?: WorkerCredentialKey[];
  isCredentialRevoked?: (credentialId: string) => Promise<boolean>;
}

interface WorkerCredentialClaims {
  v: 1;
  aud: "sorella-worker";
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

/**
 * Issues and verifies short-lived HMAC-signed worker bearer credentials.
 * Keep the signing secret only in the trusted control-plane environment.
 */
export class WorkerCredentialAuthority {
  private readonly keys = new Map<string, Buffer>();
  private readonly activeKeyId: string;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly isCredentialRevoked: ((credentialId: string) => Promise<boolean>) | undefined;

  constructor(secret: string | Uint8Array, options: WorkerCredentialOptions = {}) {
    this.activeKeyId = options.keyId ?? "primary";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(this.activeKeyId)) throw new Error("Worker signing key ID is invalid.");
    this.addKey(this.activeKeyId, secret);
    for (const previous of options.previousKeys ?? []) this.addKey(previous.keyId, previous.secret);
    this.now = options.now ?? Date.now;
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60_000;
    this.maxTtlMs = options.maxTtlMs ?? 15 * 60_000;
    this.isCredentialRevoked = options.isCredentialRevoked;
    if (!Number.isSafeInteger(this.maxTtlMs) || this.maxTtlMs < 1_000 || this.maxTtlMs > 60 * 60_000 ||
        !Number.isSafeInteger(this.defaultTtlMs) || this.defaultTtlMs < 1_000 || this.defaultTtlMs > this.maxTtlMs) {
      throw new Error("Worker credential lifetime configuration is invalid.");
    }
  }

  issue(workerIdInput: string, ttlMs = this.defaultTtlMs): string {
    if (typeof workerIdInput !== "string" || !workerIdInput.trim() || workerIdInput.length > 200) {
      throw new Error("Worker ID is invalid.");
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > this.maxTtlMs) {
      throw new Error("Worker credential lifetime is outside the allowed range.");
    }
    const now = this.now();
    const issuedAt = Math.floor(now / 1_000);
    const claims: WorkerCredentialClaims = {
      v: 1,
      aud: "sorella-worker",
      sub: workerIdInput.trim(),
      iat: issuedAt,
      exp: Math.floor((now + ttlMs) / 1_000),
      jti: randomUUID()
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signingInput = "s1." + this.activeKeyId + "." + payload;
    const signature = createHmac("sha256", this.keys.get(this.activeKeyId)!).update(signingInput).digest("base64url");
    return signingInput + "." + signature;
  }

  verify(token: string): WorkerIdentity | null {
    const claims = this.verifyClaims(token);
    return claims ? { workerId: claims.sub } : null;
  }

  private verifyClaims(token: string): WorkerCredentialClaims | null {
    if (typeof token !== "string" || token.length < 40 || token.length > 8_192) return null;
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "s1" || !/^[A-Za-z0-9_-]{1,64}$/.test(parts[1]!) ||
        !/^[A-Za-z0-9_-]+$/.test(parts[2]!) || !/^[A-Za-z0-9_-]+$/.test(parts[3]!)) return null;
    const secret = this.keys.get(parts[1]!);
    if (!secret) return null;

    const signingInput = parts.slice(0, 3).join(".");
    const expected = createHmac("sha256", secret).update(signingInput).digest();
    let supplied: Buffer;
    try { supplied = Buffer.from(parts[3]!, "base64url"); } catch { return null; }
    if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(expected, supplied) ||
        supplied.toString("base64url") !== parts[3]) return null;

    let claims: unknown;
    try { claims = JSON.parse(Buffer.from(parts[2]!, "base64url").toString("utf8")); } catch { return null; }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    const value = claims as Partial<WorkerCredentialClaims>;
    const now = this.now();
    if (value.v !== 1 || value.aud !== "sorella-worker" || typeof value.sub !== "string" || !value.sub.trim() || value.sub.length > 200 ||
        !Number.isSafeInteger(value.iat) || !Number.isSafeInteger(value.exp) ||
        typeof value.jti !== "string" || value.jti.length !== 36) return null;
    if (value.iat! > Math.floor(now / 1_000) + 30 || value.exp! <= Math.floor(now / 1_000) ||
        value.exp! <= value.iat! || value.exp! - value.iat! > Math.ceil(this.maxTtlMs / 1_000) + 1) return null;

    return value as WorkerCredentialClaims;
  }

  private addKey(keyId: string, secret: string | Uint8Array): void {
    if (typeof keyId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(keyId) || this.keys.has(keyId)) {
      throw new Error("Worker signing key IDs must be unique and valid.");
    }
    const material = Buffer.from(secret);
    if (material.byteLength < 32) throw new Error("Worker signing secret must contain at least 32 bytes.");
    this.keys.set(keyId, material);
  }

  async authenticate(request: IncomingMessage): Promise<WorkerIdentity | null> {
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null;
    const claims = this.verifyClaims(authorization.slice(7));
    if (!claims) return null;
    if (this.isCredentialRevoked) {
      try {
        if (await this.isCredentialRevoked(claims.jti)) return null;
      } catch {
        // Fail closed: revocation-store outages must never authenticate a token.
        return null;
      }
    }
    return { workerId: claims.sub };
  }
}
