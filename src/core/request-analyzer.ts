import type { AgentRequest, ProjectFile } from "./contracts.js";

export type RequestIntent =
  | "create_website"
  | "modify_website"
  | "debug_project"
  | "explain_project"
  | "general";

export interface RequestAnalysis {
  intent: RequestIntent;
  confidence: "high" | "medium" | "low";
  keywords: string[];
  mentionedTechnologies: string[];
  relevantFiles: string[];
  requiresExistingProject: boolean;
}

const TECHNOLOGIES = [
  "react", "next.js", "nextjs", "vite", "vue", "svelte",
  "typescript", "javascript", "tailwind", "html", "css",
  "node.js", "express", "supabase", "firebase"
];

const INTENT_PATTERNS: Array<{ intent: RequestIntent; patterns: RegExp[] }> = [
  {
    intent: "debug_project",
    patterns: [/\b(debug|bug|error|broken|crash|fix the issue|not working|failing)\b/i]
  },
  {
    intent: "explain_project",
    patterns: [/\b(explain|describe|how does|what does|walk me through)\b/i]
  },
  {
    intent: "modify_website",
    patterns: [/\b(change|modify|update|redesign|improve|add|remove|replace|edit|fix)\b/i]
  },
  {
    intent: "create_website",
    patterns: [/\b(build|create|make|generate|develop|design)\b/i]
  }
];

export function analyzeRequest(request: AgentRequest): RequestAnalysis {
  const prompt = request.prompt.trim();
  const matches = INTENT_PATTERNS
    .filter(({ patterns }) => patterns.some((pattern) => pattern.test(prompt)))
    .map(({ intent }) => intent);

  const intent = matches[0] ?? "general";
  const mentionedTechnologies = TECHNOLOGIES.filter((technology) =>
    new RegExp(technology.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(prompt)
  );

  const keywords = prompt
    .toLowerCase()
    .match(/[a-z][a-z0-9_-]{2,}/g) ?? [];

  const relevantFiles = rankRelevantFiles(request.currentFiles, keywords)
    .slice(0, 12)
    .map((file) => file.path);

  return {
    intent,
    confidence: matches.length > 1 ? "medium" : matches.length === 1 ? "high" : "low",
    keywords: [...new Set(keywords)].slice(0, 40),
    mentionedTechnologies,
    relevantFiles,
    requiresExistingProject: intent === "modify_website" ||
      intent === "debug_project" || intent === "explain_project"
  };
}

function rankRelevantFiles(
  files: ProjectFile[],
  keywords: string[]
): Array<ProjectFile & { score: number }> {
  return files
    .map((file) => {
      const searchable = (file.path + "\n" + file.content).toLowerCase();
      const score = keywords.reduce((total, keyword) => {
        const pathMatch = file.path.toLowerCase().includes(keyword) ? 4 : 0;
        const contentMatch = searchable.includes(keyword) ? 1 : 0;
        return total + pathMatch + contentMatch;
      }, 0);
      return { ...file, score };
    })
    .filter((file) => file.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}
