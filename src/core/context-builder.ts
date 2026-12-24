import type { ProjectFile } from "./contracts.js";
import type { RequestAnalysis } from "./request-analyzer.js";

export interface ContextOptions {
  maxFiles?: number;
  maxCharacters?: number;
}

export interface ProjectContext {
  files: ProjectFile[];
  includedPaths: string[];
  omittedPaths: string[];
  totalCharacters: number;
}

const DEFAULT_MAX_FILES = 12;
const DEFAULT_MAX_CHARACTERS = 60_000;

export function buildProjectContext(
  allFiles: ProjectFile[],
  analysis: RequestAnalysis,
  options: ContextOptions = {}
): ProjectContext {
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const maxCharacters = Math.max(1, options.maxCharacters ?? DEFAULT_MAX_CHARACTERS);
  const byPath = new Map(allFiles.map((file) => [file.path, file]));
  const prioritized = [
    ...analysis.relevantFiles.map((path) => byPath.get(path)),
    ...allFiles.filter((file) => !analysis.relevantFiles.includes(file.path))
  ].filter((file): file is ProjectFile => file !== undefined);

  const selected: ProjectFile[] = [];
  const omitted: string[] = [];
  let totalCharacters = 0;

  for (const file of prioritized) {
    const size = file.path.length + file.content.length;
    if (selected.length >= maxFiles || totalCharacters + size > maxCharacters) {
      omitted.push(file.path);
      continue;
    }
    selected.push(file);
    totalCharacters += size;
  }

  return {
    files: selected,
    includedPaths: selected.map((file) => file.path),
    omittedPaths: omitted,
    totalCharacters
  };
}
