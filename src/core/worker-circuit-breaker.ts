export type WorkerCircuitState = "closed" | "open" | "half-open";

export interface WorkerCircuitSnapshot {
  consecutiveFailures: number;
  openedUntil: number | null;
  probeActive: boolean;
}

export interface WorkerCircuitOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

export interface WorkerCircuitDecision {
  state: WorkerCircuitState;
  allowWork: boolean;
  reason: "closed" | "cooldown" | "probe-in-progress" | "half-open-probe";
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;

export function evaluateWorkerCircuit(
  snapshot: WorkerCircuitSnapshot,
  now: number,
  options: WorkerCircuitOptions = {}
): WorkerCircuitDecision {
  const threshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(snapshot.consecutiveFailures) || snapshot.consecutiveFailures < 0 ||
      (snapshot.openedUntil !== null && (!Number.isSafeInteger(snapshot.openedUntil) || snapshot.openedUntil < 0)) ||
      typeof snapshot.probeActive !== "boolean" ||
      !Number.isSafeInteger(threshold) || threshold < 1 ||
      !Number.isSafeInteger(cooldownMs) || cooldownMs < 1) {
    throw new Error("Worker circuit breaker state or configuration is invalid.");
  }

  if (snapshot.openedUntil === null && snapshot.consecutiveFailures < threshold) {
    return { state: "closed", allowWork: true, reason: "closed" };
  }
  if (snapshot.openedUntil !== null && now < snapshot.openedUntil) {
    return { state: "open", allowWork: false, reason: "cooldown" };
  }
  if (snapshot.probeActive) {
    return { state: "open", allowWork: false, reason: "probe-in-progress" };
  }
  return { state: "half-open", allowWork: true, reason: "half-open-probe" };
}

/** A successful probe closes the circuit; a failed probe reopens it for a full cooldown. */
export function recordWorkerCircuitOutcome(
  snapshot: WorkerCircuitSnapshot,
  outcome: "success" | "failure" | "ignored",
  now: number,
  options: WorkerCircuitOptions = {}
): WorkerCircuitSnapshot {
  const threshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(snapshot.consecutiveFailures) || snapshot.consecutiveFailures < 0 ||
      (snapshot.openedUntil !== null && (!Number.isSafeInteger(snapshot.openedUntil) || snapshot.openedUntil < 0)) ||
      typeof snapshot.probeActive !== "boolean" ||
      !Number.isSafeInteger(threshold) || threshold < 1 ||
      !Number.isSafeInteger(cooldownMs) || cooldownMs < 1) {
    throw new Error("Worker circuit breaker state or configuration is invalid.");
  }
  if (outcome === "ignored") return { ...snapshot, probeActive: false };
  if (outcome === "success") return { consecutiveFailures: 0, openedUntil: null, probeActive: false };
  const failures = snapshot.consecutiveFailures + 1;
  return {
    consecutiveFailures: failures,
    openedUntil: failures >= threshold ? now + cooldownMs : null,
    probeActive: false
  };
}
