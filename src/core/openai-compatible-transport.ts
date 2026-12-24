import type {
  ModelCompletionOptions,
  ModelMessage,
  ModelTransport,
} from "./model-gateway.js";

export interface OpenAICompatibleConfig {
  /** Full chat-completions endpoint, for example https://api.example.com/v1/chat/completions */
  endpoint: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class ModelProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_CONFIGURATION"
      | "REQUEST_TIMEOUT"
      | "NETWORK_ERROR"
      | "HTTP_ERROR"
      | "INVALID_PROVIDER_RESPONSE",
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelProviderError";
  }
}

/**
 * Works with APIs that implement the OpenAI Chat Completions request/response
 * shape. Keep this on a trusted server; never expose apiKey to browser code.
 */
export class OpenAICompatibleTransport implements ModelTransport {
  private readonly timeoutMs: number;
  private readonly fetcher: FetchLike;

  constructor(
    private readonly config: OpenAICompatibleConfig,
    fetcher: FetchLike = fetch,
  ) {
    this.fetcher = fetcher;
    this.timeoutMs = config.timeoutMs ?? 45_000;

    let endpoint: URL;
    try {
      endpoint = new URL(config.endpoint);
    } catch {
      throw new ModelProviderError(
        "The model endpoint must be a valid URL.",
        "INVALID_CONFIGURATION",
      );
    }

    if (
      !["https:", "http:"].includes(endpoint.protocol) ||
      (endpoint.protocol === "http:" &&
        !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))
    ) {
      throw new ModelProviderError(
        "Use HTTPS for remote model endpoints. HTTP is allowed only for localhost.",
        "INVALID_CONFIGURATION",
      );
    }
    if (!config.apiKey.trim() || !config.model.trim()) {
      throw new ModelProviderError(
        "A model API key and model name are required.",
        "INVALID_CONFIGURATION",
      );
    }
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1_000) {
      throw new ModelProviderError(
        "Model timeout must be at least 1,000 milliseconds.",
        "INVALID_CONFIGURATION",
      );
    }
  }

  async complete(
    messages: ModelMessage[],
    options: ModelCompletionOptions = {},
  ): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages,
      };
      if (options.temperature !== undefined) {
        body.temperature = options.temperature;
      }
      if (options.maxOutputTokens !== undefined) {
        body.max_tokens = options.maxOutputTokens;
      }

      let response: Response;
      try {
        response = await this.fetcher(this.config.endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new ModelProviderError(
            "The model request timed out.",
            "REQUEST_TIMEOUT",
          );
        }
        throw new ModelProviderError(
          "Could not reach the configured model provider.",
          "NETWORK_ERROR",
        );
      }

      if (!response.ok) {
        throw new ModelProviderError(
          `The model provider returned HTTP ${response.status}.`,
          "HTTP_ERROR",
          response.status,
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ModelProviderError(
          "The model provider returned an unreadable response.",
          "INVALID_PROVIDER_RESPONSE",
        );
      }

      if (!isRecord(payload) || !Array.isArray(payload.choices)) {
        throw new ModelProviderError(
          "The model provider response did not contain choices.",
          "INVALID_PROVIDER_RESPONSE",
        );
      }
      const first = payload.choices[0];
      if (
        !isRecord(first) ||
        !isRecord(first.message) ||
        typeof first.message.content !== "string" ||
        !first.message.content.trim()
      ) {
        throw new ModelProviderError(
          "The model provider returned no text content.",
          "INVALID_PROVIDER_RESPONSE",
        );
      }
      return first.message.content;
    } finally {
      clearTimeout(timeout);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
