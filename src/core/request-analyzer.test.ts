import { describe, expect, it } from "vitest";
import { buildProjectContext } from "./context-builder.js";
import { analyzeRequest } from "./request-analyzer.js";

const files = [
  { path: "src/components/Header.tsx", content: "export function Header() {}" },
  { path: "src/pages/Home.tsx", content: "export default function Home() {}" },
  { path: "src/styles/global.css", content: "body { margin: 0; }" }
];

describe("analyzeRequest", () => {
  it("recognizes a website creation request", () => {
    const result = analyzeRequest({
      prompt: "Build a React website with a dashboard",
      projectId: "project-1",
      currentFiles: []
    });
    expect(result.intent).toBe("create_website");
    expect(result.mentionedTechnologies).toContain("react");
  });

  it("recognizes debugging requests", () => {
    const result = analyzeRequest({
      prompt: "Debug the broken header component",
      projectId: "project-1",
      currentFiles: files
    });
    expect(result.intent).toBe("debug_project");
    expect(result.relevantFiles).toContain("src/components/Header.tsx");
  });

  it("recognizes project modification requests", () => {
    const result = analyzeRequest({
      prompt: "Redesign the home page",
      projectId: "project-1",
      currentFiles: files
    });
    expect(result.intent).toBe("modify_website");
  });
});

describe("buildProjectContext", () => {
  it("prioritizes relevant files and respects file limits", () => {
    const analysis = analyzeRequest({
      prompt: "Fix the header component",
      projectId: "project-1",
      currentFiles: files
    });
    const context = buildProjectContext(files, analysis, { maxFiles: 1 });
    expect(context.files).toHaveLength(1);
    expect(context.includedPaths[0]).toBe("src/components/Header.tsx");
    expect(context.omittedPaths).toHaveLength(2);
  });
});
