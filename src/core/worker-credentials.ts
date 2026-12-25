import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WorkerIdentity } from "./worker-http-handler.js";

export interface WorkerCredentialOptions {
  now?: () => number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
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
  private readonly secret: Buffer;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;

  constructor(secret: string | Uint8Array, options: WorkerCredentialOptions = {}) {
    this.secret = Buffer.from(secret);
    if (this.secret.byteLength < 32) throw new Error("Worker signing secret must contain at least 32 bytes.");
    this.now = options.now ?? Date.now;
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60_000;
    this.maxTtlMs = options.maxTtlMs ?? 15 * 60_000;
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
    const signingInput = "s1." + payload;
    const signature = createHmac("sha256", this.secret).update(signingInput).digest("base64url");
    return signingInput + "." + signature;
  }

  verify(token: string): WorkerIdentity | null {
    if (typeof token !== "string" || token.length < 40 || token.length > 8_192) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "s1" || !/^[A-Za-z0-9_-]+$/.test(parts[1]!) ||
        !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) return null;

    const signingInput = parts[0] + "." + parts[1];
    const expected = createHmac("sha256", this.secret).update(signingInput).digest();
    let supplied: Buffer;
    try { supplied = Buffer.from(parts[2]!, "base64url"); } catch { return null; }
    if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(expected, supplied) ||
        supplied.toString("base64url") !== parts[2]) return null;

    let claims: unknown;
    try { claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")); } catch { return null; }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    const value = claims as Partial<WorkerCredentialClaims>;
    const now = this.now();
    if (value.v !== 1 || value.aud !== "sorella-worker" || typeof value.sub !== "string" || !value.sub.trim() || value.sub.length > 200 ||
        !Number.isSafeInteger(value.iat) || !Number.isSafeInteger(value.exp) ||
        typeof value.jti !== "string" || value.jti.length !== 36) return null;
    if (value.iat! > Math.floor(now / 1_000) + 30 || value.exp! <= Math.floor(now / 1_000) ||
        value.exp! <= value.iat! || value.exp! - value.iat! > Math.ceil(this.maxTtlMs / 1_000) + 1) return null;

    return { workerId: value.sub };
  }

  async authenticate(request: IncomingMessage): Promise<WorkerIdentity | null> {
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null;
    return this.verify(authorization.slice(7));
  }
}
