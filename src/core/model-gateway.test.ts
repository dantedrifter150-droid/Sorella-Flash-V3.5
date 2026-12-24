import { describe, expect, it } from "vitest";
import {
  ModelGateway,
  ModelResponseError,
  parseAgentPlan,
  parseAgentResult,
} from "./model-gateway.js";
import type { ModelMessage, ModelTransport } from "./model-gateway.js";

describe("model response validation", () => {
  it("parses a valid plan", () => {
    expect(
      parseAgentPlan(
        JSON.stringify({
          summary: "Build a landing page",
          steps: ["Create layout", "Add styles"],
          filesToChange: ["src/App.tsx"],
          risks: [],
        }),
      ).filesToChange,
    ).toEqual(["src/App.tsx"]);
  });

  it("rejects malformed JSON", () => {
    expect(() => parseAgentPlan("{not json}")).toThrow(ModelResponseError);
  });

  it("rejects unsafe and duplicate file paths", () => {
    const unsafe = {
      summary: "Update files",
      changes: [{ path: "../secret", content: "x", reason: "test" }],
      notes: [],
    };
    expect(() => parseAgentResult(JSON.stringify(unsafe))).toThrow(
      /Unsafe file path/,
    );

    const duplicate = {
      summary: "Update files",
      changes: [
        { path: "src/App.tsx", content: "a", reason: "one" },
        { path: "src/App.tsx", content: "b", reason: "two" },
      ],
      notes: [],
    };
    expect(() => parseAgentResult(JSON.stringify(duplicate))).toThrow(
      /Duplicate file change/,
    );
  });

  it("uses the injected transport and validates its output", async () => {
    const seen: ModelMessage[][] = [];
    const transport: ModelTransport = {
      async complete(messages) {
        seen.push(messages);
        return JSON.stringify({
          summary: "A safe plan",
          steps: ["Inspect the page"],
          filesToChange: ["src/App.tsx"],
          risks: [],
        });
      },
    };
    const gateway = new ModelGateway(transport);
    const plan = await gateway.createPlan({
      prompt: "Improve the home page",
      projectId: "project-1",
      currentFiles: [{ path: "src/App.tsx", content: "export default 1;" }],
    });

    expect(plan.summary).toBe("A safe plan");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]?.role).toBe("system");
  });
});
