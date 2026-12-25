# Node.js HTTP API

Step 9 adds a Node.js HTTP handler that exposes the Step 8 build service without binding the process to a port. WebForge can mount the handler in its existing server or framework adapter.

## Routes

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/health` | Basic service health |
| GET | `/v1/projects/:projectId` | Read a project |
| POST | `/v1/builds` | Prepare a build and return a preview |
| POST | `/v1/previews/:previewId/apply` | Apply an explicitly approved preview |
| POST | `/v1/applications/:applicationId/rollback` | Roll back an application |

All routes except `/health` require a verified identity from the injected `authenticate` function. The handler never accepts a user ID from request JSON.

## Mounting

```ts
import { createServer } from "node:http";
import { createSorellaHttpHandler } from "./core/http-handler.js";

const handler = createSorellaHttpHandler(buildApi, {
  authenticate: async (request) => {
    // Verify the WebForge session/token here and return its trusted user ID.
    // Return null when the session is absent or invalid.
    return sessionService.identityFromRequest(request);
  },
  maxBodyBytes: 1_000_000
});

createServer((request, response) => {
  void handler(request, response);
}).listen(3000);
```

Do not copy the illustrative port or authentication placeholder without integrating it into WebForge's real server and session system.

## Security behavior

- JSON-only request bodies, with a configurable size cap (default 1 MB; maximum 10 MB).
- Stable JSON error envelope and HTTP status codes.
- No-store responses and MIME-sniffing protection.
- Authentication before project/build operations; project permissions remain enforced by `ProjectAccessPolicy`.
- Internal errors are returned generically rather than leaking provider or storage details.
- No permissive CORS policy is enabled by this handler. Configure only the exact WebForge origins if cross-origin browser access is required.
- Add production rate limiting, request timeouts, structured audit logs, CSRF protection for cookie sessions, and durable preview/application storage before launch.

This handler does not launch a server, configure TLS, or implement a session provider. Put it behind WebForge's authenticated HTTPS server.
