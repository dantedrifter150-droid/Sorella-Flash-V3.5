import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryAdaptiveCapacityStateStore,
  JsonFileAdaptiveCapacityStateStore,
  type StoredAdaptiveCapacityState
} from "./adaptive-capacity-state-store.js";

const record: StoredAdaptiveCapacityState = {
  scopeId: "production-us-east",
  revision: 3,
  updatedAt: 1_700_000_000_000,
  state: {
    scaleUp: { lastEvaluatedSampleAt: 1_699_999_999_000, consecutiveScaleUpSignals: 2, lastScaleUpAt: null },
    scaleDown: { lastEvaluatedSampleAt: 1_699_999_999_000, lowLoadSince: null, consecutiveLowLoadSignals: 0, lastScaleDownAt: null }
  }
};

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("adaptive capacity state stores", () => {
  it("isolates in-memory reads and writes by cloning records", async () => {
    const store = new InMemoryAdaptiveCapacityStateStore();
    await store.save(record, -1);
    const loaded = await store.get(record.scopeId);
    expect(loaded).toEqual(record);\n    await expect(store.save({ ...record, revision: 4 }, 0)).rejects.toThrow(/revision conflict/);\n    await store.save({ ...record, revision: 4 }, 3);
    loaded!.state.scaleUp.consecutiveScaleUpSignals = 99;
    expect((await store.get(record.scopeId))!.state.scaleUp.consecutiveScaleUpSignals).toBe(2);
  });

  it("persists state across JSON store instances", async () => {
    directory = await mkdtemp(join(tmpdir(), "sorella-capacity-"));
    await new JsonFileAdaptiveCapacityStateStore(directory).save(record, -1);
    const reopened = new JsonFileAdaptiveCapacityStateStore(directory);
    expect(await reopened.get(record.scopeId)).toEqual(record);
  });

  it("deletes a persisted scope without affecting another scope", async () => {
    directory = await mkdtemp(join(tmpdir(), "sorella-capacity-"));
    const store = new JsonFileAdaptiveCapacityStateStore(directory);
    await store.save(record);
    await store.save({ ...record, scopeId: "staging" });
    await store.delete(record.scopeId);
    expect(await store.get(record.scopeId)).toBeNull();
    expect(await store.get("staging")).not.toBeNull();
  });

  it("rejects unsafe scope IDs and malformed policy state", async () => {
    const store = new InMemoryAdaptiveCapacityStateStore();
    await expect(store.get("../outside")).rejects.toThrow(/scope ID/);
    await expect(store.save({
      ...record,
      state: { ...record.state, scaleDown: { ...record.state.scaleDown, consecutiveLowLoadSignals: -1 } }
    })).rejects.toThrow(/policy state/);
  });

  it("detects corrupted persisted records instead of silently resetting state", async () => {
    directory = await mkdtemp(join(tmpdir(), "sorella-capacity-"));
    const store = new JsonFileAdaptiveCapacityStateStore(directory);
    await store.save(record);
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(join(directory!, "adaptive-capacity-production-us-east.json"), "{broken", "utf8"));
    await expect(store.get(record.scopeId)).rejects.toThrow();
  });
});
