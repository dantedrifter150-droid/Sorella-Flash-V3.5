export interface WorkerLoadSnapshot {
  /** Host CPU utilization from 0 to 100. */
  cpuPercent: number;
  /** Host memory utilization from 0 to 100. */
  memoryPercent: number;
}
export interface WorkerLoadDecision {
  overloaded: boolean;
  reasons: Array<"cpu" | "memory">;
}
export interface WorkerLoadThresholds {
  maxCpuPercent: number;
  maxMemoryPercent: number;
}
export const DEFAULT_WORKER_LOAD_THRESHOLDS: Readonly<WorkerLoadThresholds> = Object.freeze({
  maxCpuPercent: 90,
  maxMemoryPercent: 90
});
export function validateWorkerLoad(load: WorkerLoadSnapshot): void {
  if (!load || !Number.isFinite(load.cpuPercent) || load.cpuPercent < 0 || load.cpuPercent > 100 ||
      !Number.isFinite(load.memoryPercent) || load.memoryPercent < 0 || load.memoryPercent > 100) {
    throw new Error("Worker load metrics must be finite percentages between 0 and 100.");
  }
}
export function evaluateWorkerLoad(
  load: WorkerLoadSnapshot | null | undefined,
  thresholds: WorkerLoadThresholds = DEFAULT_WORKER_LOAD_THRESHOLDS
): WorkerLoadDecision {
  if (!Number.isFinite(thresholds.maxCpuPercent) || thresholds.maxCpuPercent <= 0 || thresholds.maxCpuPercent > 100 ||
      !Number.isFinite(thresholds.maxMemoryPercent) || thresholds.maxMemoryPercent <= 0 || thresholds.maxMemoryPercent > 100) {
    throw new Error("Worker load thresholds must be percentages greater than 0 and at most 100.");
  }
  if (load == null) return { overloaded: false, reasons: [] };
  validateWorkerLoad(load);
  const reasons: WorkerLoadDecision["reasons"] = [];
  if (load.cpuPercent >= thresholds.maxCpuPercent) reasons.push("cpu");
  if (load.memoryPercent >= thresholds.maxMemoryPercent) reasons.push("memory");
  return { overloaded: reasons.length > 0, reasons };
}
