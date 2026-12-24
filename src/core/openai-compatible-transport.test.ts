import { describe, expect, it, vi } from "vitest";
import {
  ModelProviderError,
  OpenAICompatibleTransport,
  type FetchLike,
} from "./openai-compatible-transport.js";

const config = {
  endpoint: "https://api.example.test/v1/chat/completions",
  apiKey: "test-secret",
  model: "test-model",
};

describe("OpenAI-compatible transport", () => {
  it("sends the expected request and extracts assistant content", async () => {
    const fetcher = vi.fn<FetchLike>(async (_input, init) => {
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer test-secret",
      );
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("test-model");
      expect(body.messages[0].content).toBe("hello");
      return Response.json({
        choices: [{ message: { content: "model output" } }],
      });
    });

    const transport = new OpenAICompatibleTransport(config, fetcher);
    await expect(
      transport.complete([{ role: "user", content: "hello" }]),
    ).resolves.toBe("model output");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects remote HTTP endpoints", () => {
    expect(
      () =>
        new OpenAICompatibleTransport({
          ...config,
          endpoint: "http://api.example.test/chat",
        }),
    ).toThrow(/Use HTTPS/);
  });

  it("reports provider HTTP failures without exposing response bodies", async () => {
    const fetcher: FetchLike = async () =>
      new Response("private provider details", { status: 401 });
    const transport = new OpenAICompatibleTransport(config, fetcher);

    await expect(
      transport.complete([{ role: "user", content: "hello" }]),
    ).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 401,
    });
  });

  it("rejects malformed provider response shapes", async () => {
    const fetcher: FetchLike = async () => Response.json({ output: "wrong shape" });
    const transport = new OpenAICompatibleTransport(config, fetcher);

    await expect(
      transport.complete([{ role: "user", content: "hello" }]),
    ).rejects.toBeInstanceOf(ModelProviderError);
  });
});
