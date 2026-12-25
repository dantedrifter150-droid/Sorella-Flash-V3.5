import { describe, expect, it } from "vitest";
import { evaluateWorkerLoad, validateWorkerLoad } from "./worker-load-protection.js";

describe("worker load protection", () => {
  it("allows healthy and unreported workers", () => {
    expect(evaluateWorkerLoad(null)).toEqual({ overloaded: false, reasons: [] });
    expect(evaluateWorkerLoad({ cpuPercent: 89.9, memoryPercent: 89.9 }).overloaded).toBe(false);
  });
  it("sheds load when CPU or memory reaches its threshold", () => {
    expect(evaluateWorkerLoad({ cpuPercent: 90, memoryPercent: 20 })).toMatchObject({ overloaded: true, reasons: ["cpu"] });
    expect(evaluateWorkerLoad({ cpuPercent: 20, memoryPercent: 95 })).toMatchObject({ overloaded: true, reasons: ["memory"] });
    expect(evaluateWorkerLoad({ cpuPercent: 99, memoryPercent: 99 }).reasons).toEqual(["cpu", "memory"]);
  });
  it("validates telemetry and custom thresholds", () => {
    expect(() => validateWorkerLoad({ cpuPercent: 101, memoryPercent: 10 })).toThrow();
    expect(() => validateWorkerLoad({ cpuPercent: Number.NaN, memoryPercent: 10 })).toThrow();
    expect(() => evaluateWorkerLoad(null, { maxCpuPercent: 0, maxMemoryPercent: 90 })).toThrow();
  });
});
