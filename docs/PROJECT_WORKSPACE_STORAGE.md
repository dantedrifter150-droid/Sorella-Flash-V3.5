# Project workspace storage

Sorella-Flash-V3.5 now includes a server-side JSON workspace adapter.

## Adapter

`JsonFileProjectWorkspaceStore` implements `ProjectWorkspaceStore` and supports:
- Create, retrieve, list, update, and delete project workspaces.
- Revision-based compare-and-swap checks to reject stale updates.
- Atomic temporary-file writes followed by rename.
- Project ID and relative file-path validation.
- Limits of 2,000 files, 2 MB per file, and 20 MB total file content.
- In-process per-project write serialization.

## Example

```ts
import { JsonFileProjectWorkspaceStore } from "./core/project-workspace-store.js";

const workspaces = new JsonFileProjectWorkspaceStore(
  process.env.SORELLA_WORKSPACE_DIRECTORY ?? "./var/workspaces"
);

const project = await workspaces.create({
  id: "demo-project",
  name: "Demo website",
  files: [{ path: "index.html", content: "<h1>Hello</h1>" }]
});

const updated = await workspaces.save({
  workspace: { ...project, files: [{ path: "index.html", content: "<h1>Updated</h1>" }] },
  expectedRevision: project.revision
});
```

## Deployment boundaries

This adapter is intended for a single Node.js server process with a persistent, private disk volume. It is not a multi-instance database: its revision lock is process-local, so multiple server instances sharing the same directory can race. For horizontally scaled production, implement the same interface using a database transaction or conditional update (for example, a row revision column).

The adapter stores project source as JSON data; it does not execute code, write arbitrary project paths to disk, or apply model-generated change sets. Keep the storage directory outside any public/static web root, restrict filesystem permissions, and back it up. User authentication and per-user authorization must be enforced by the application layer before calling this store.
