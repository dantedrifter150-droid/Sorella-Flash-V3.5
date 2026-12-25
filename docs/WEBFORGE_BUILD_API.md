# WebForge Build API Service

Step 8 adds a framework-neutral service layer that a WebForge server route can call. It does not start an HTTP listener or assume a particular web framework or authentication provider.

## Operations

- `getProject(identity, projectId)`: reads a workspace after a `read` permission check.
- `prepareBuild(identity, { projectId, prompt })`: checks `build` permission, runs the integrated build pipeline, and returns a preview ID and the project revision used.
- `applyPreview(identity, { previewId, explicitlyApproved, expectedRevision })`: checks preview ownership and `apply` permission, requires explicit approval, and applies the server-held preview against the exact revision.
- `rollback(identity, { applicationId, expectedCurrentRevision })`: checks application ownership and `rollback` permission before restoring the prior snapshot.

## Authentication and authorization

The host application must authenticate each request and construct `ApiIdentity` from its verified session. Never accept a user ID supplied by an untrusted request body. Implement `ProjectAccessPolicy` using WebForge's real project membership/ownership database. The policy is called for every operation; default-deny is recommended.

## Important deployment boundaries

- This is a service layer, not an HTTP server or a complete REST route implementation. Adapt it to the server framework used by WebForge.
- Preview and application records currently live in process memory. They are lost on restart and are not shared between server instances. Replace these maps with durable, user-scoped storage before production or multi-instance deployment.
- The workspace adapter currently uses local JSON files and is documented for a single Node.js process. Use transactional database storage for multi-instance production.
- Add request rate limits, body-size limits, CSRF protection for cookie-authenticated browser routes, audit logging, and secure error handling in the HTTP adapter.
- Model-generated files are not executed, built, or deployed by this API. Applying a preview only saves project source files.
- Do not expose model provider credentials to the browser.

## Example integration

Create the service once in the server composition root, injecting the configured pipeline, workspace store, and a real access policy. In each authenticated route, pass the verified session identity to the corresponding service method. Map `BuildApiError.status` and `BuildApiError.code` to a stable JSON error response.
