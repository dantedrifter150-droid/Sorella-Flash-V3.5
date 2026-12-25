# Sorella build pipeline

`SorellaBuildPipeline` connects the core preparation stages into one server-side operation:

1. Load the requested project workspace.
2. Analyze the request intent and identify relevant files.
3. Build a bounded project context for model input.
4. Ask the configured model adapter for an implementation plan.
5. Generate proposed file contents from that plan.
6. Validate the generated paths against the plan and current project.
7. Produce a `ChangeSetPreview` for review.

Example:

```ts
const pipeline = new SorellaBuildPipeline(modelGateway, workspaceStore, taskStore);
const prepared = await pipeline.prepare({
  taskId: crypto.randomUUID(),
  projectId: "customer-site",
  prompt: "Add a responsive pricing section to the homepage"
});

// Present prepared.preview to the user for review.
// Apply only after explicit approval using applyApprovedChangeSet().
```

The pipeline records task transitions as `planning`, `generating`, and `completed`; failures are recorded as `failed`. A missing project is rejected before model calls.

## Safety and current boundaries

- `prepare()` never writes generated content into the workspace.
- The returned preview must be reviewed and explicitly approved separately.
- The caller must authenticate the user and authorize access to the project before invoking the pipeline.
- The task store is injected; choose a durable, access-controlled implementation for production.
- The model adapter is injected; configure a real provider and keep its API key server-side.
- The context builder currently uses deterministic keyword/file relevance and character limits. It is not semantic retrieval.
- This pipeline does not execute, build, preview in a browser, or deploy generated code.
