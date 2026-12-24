# Connecting a model provider

Sorella-Flash-V3.5 now includes an OpenAI-compatible Chat Completions transport.
It can work with providers that implement the same request and response shape.

## Required server-side configuration

Provide these values in the trusted server environment:

- `SORELLA_MODEL_ENDPOINT`: full HTTPS chat-completions endpoint.
- `SORELLA_MODEL_API_KEY`: provider API key.
- `SORELLA_MODEL_NAME`: exact model identifier supported by that endpoint.
- `SORELLA_MODEL_TIMEOUT_MS`: optional timeout in milliseconds (default: 45000).

Do not put API keys in frontend code, public environment variables, Git commits,
or client-side application settings.

## Runtime wiring

Create the transport on the server and inject it into the gateway:

```ts
import {
  ModelGateway,
  OpenAICompatibleTransport,
} from "sorella-flash-v3-5";

const transport = new OpenAICompatibleTransport({
  endpoint: process.env.SORELLA_MODEL_ENDPOINT!,
  apiKey: process.env.SORELLA_MODEL_API_KEY!,
  model: process.env.SORELLA_MODEL_NAME!,
  timeoutMs: Number(process.env.SORELLA_MODEL_TIMEOUT_MS ?? 45000),
});

const sorellaModel = new ModelGateway(transport, {
  temperature: 0.2,
  maxOutputTokens: 8000,
});
```

Pass `sorellaModel` to `SorellaOrchestrator` together with a persistent
`TaskStore`. The current repository does not yet provide the production
server, secret manager, project-file persistence, or a real provider account.
Those must be configured before live model calls can run.

The transport deliberately does not log API keys or raw provider error bodies.
Remote endpoints must use HTTPS; plain HTTP is allowed only for localhost.
