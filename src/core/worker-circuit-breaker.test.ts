import { describe, expect, it } from "vitest";
import { evaluateWorkerCircuit, recordWorkerCircuitOutcome } from "./worker-circuit-breaker.js";

describe("worker circuit breaker", () => {
  it("allows work while closed and opens after the failure threshold", () => {
    const initial = { consecutiveFailures: 0, openedUntil: null, probeActive: false };
    expect(evaluateWorkerCircuit(initial, 100).state).toBe("closed");
    const opened = recordWorkerCircuitOutcome(
      { consecutiveFailures: 2, openedUntil: null, probeActive: false }, "failure", 100
    );
    expect(opened).toEqual({ consecutiveFailures: 3, openedUntil: 30_100, probeActive: false });
    expect(evaluateWorkerCircuit(opened, 101)).toMatchObject({ state: "open", allowWork: false, reason: "cooldown" });
  });

  it("allows exactly one half-open probe after cooldown", () => {
    const ready = { consecutiveFailures: 3, openedUntil: 30_100, probeActive: false };
    expect(evaluateWorkerCircuit(ready, 30_100)).toMatchObject({ state: "half-open", allowWork: true });
    expect(evaluateWorkerCircuit({ ...ready, probeActive: true }, 30_101))
      .toMatchObject({ state: "open", allowWork: false, reason: "probe-in-progress" });
  });

  it("closes after success and restarts cooldown after a failed probe", () => {
    const opened = { consecutiveFailures: 3, openedUntil: 30_100, probeActive: true };
    expect(recordWorkerCircuitOutcome(opened, "success", 30_101))
      .toEqual({ consecutiveFailures: 0, openedUntil: null, probeActive: false });
    expect(recordWorkerCircuitOutcome(opened, "failure", 30_101))
      .toEqual({ consecutiveFailures: 4, openedUntil: 60_101, probeActive: false });
  });

  it("does not count permanent request failures against worker health", () => {
    const state = { consecutiveFailures: 2, openedUntil: null, probeActive: false };
    expect(recordWorkerCircuitOutcome(state, "ignored", 100)).toEqual(state);
  });

  it("validates circuit state and options", () => {
    expect(() => evaluateWorkerCircuit({ consecutiveFailures: -1, openedUntil: null, probeActive: false }, 1)).toThrow();
    expect(() => evaluateWorkerCircuit({ consecutiveFailures: 0, openedUntil: null, probeActive: false }, 1, { cooldownMs: 0 })).toThrow();
  });
});
