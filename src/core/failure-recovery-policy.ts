export type BuildFailureCategory = "permanent" | "transient" | "unknown";

export interface BuildFailureDecision {
  category: BuildFailureCategory;
  retryable: boolean;
  reason: string;
}

/**
 * Classifies worker-reported build failures without depending on runtime-specific
 * error classes. Unknown failures retain bounded retries for backward compatibility.
 */
export function classifyBuildFailure(message: string): BuildFailureDecision {
  if (typeof message !== "string" || !message.trim()) {
    throw new Error("Build failure message must be non-empty text.");
  }

  const normalized = message.trim().toLowerCase();
  const permanentPatterns: Array<[RegExp, string]> = [
    [/\b(validation|invalid input|malformed|schema error)\b/, "The request or its configuration is invalid."],
    [/\b(unauthorized|forbidden|permission denied|access denied)\b/, "The operation is not authorized."],
    [/\b(not found|unsupported|unknown command|syntax error)\b/, "The requested resource or operation is not supported."],
    [/\b(policy violation|unsafe path|security violation)\b/, "The request violates a safety or execution policy."]
  ];
  const transientPatterns: Array<[RegExp, string]> = [
    [/\b(timeout|timed out|deadline exceeded)\b/, "The operation exceeded a time limit."],
    [/\b(econnreset|econnrefused|ehostunreach|enotfound|eai_again|etimedout)\b/, "A network connection failed."],
    [/\b(network|socket|connection reset|connection refused|temporary|temporarily unavailable)\b/, "A dependency or network service may recover."],
    [/\b(rate limit|too many requests|http 429|http 502|http 503|http 504)\b/, "A dependency is throttling or temporarily unavailable."]
  ];

  for (const [pattern, reason] of permanentPatterns) {
    if (pattern.test(normalized)) return { category: "permanent", retryable: false, reason };
  }
  for (const [pattern, reason] of transientPatterns) {
    if (pattern.test(normalized)) return { category: "transient", retryable: true, reason };
  }

  return {
    category: "unknown",
    retryable: true,
    reason: "The failure type is unknown; allow only the job's remaining bounded attempts."
  };
}
