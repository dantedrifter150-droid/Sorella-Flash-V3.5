# Safe project change application

Sorella separates generation, review, approval, and application. A generated `ChangeSetPreview` is never written directly to a workspace.

## Apply an approved preview

The caller must collect explicit approval for the exact preview and pass the workspace revision that was displayed during review:

```ts
const applied = await applyApprovedChangeSet({
  store: workspaceStore,
  preview,
  explicitlyApproved: true,
  expectedRevision: reviewedWorkspace.revision
});
```

The application service verifies project identity, revision, baseline fingerprints, canonical unique paths, operation kind, and proposed-content fingerprints. It builds the next file snapshot in memory and persists it with one revision-checked store save. A failed validation or revision conflict does not intentionally write a partial file set.

## Rollback

The returned `AppliedChangeSet` contains the pre-application file snapshot and the revision created by the apply operation:

```ts
const restored = await rollbackAppliedChangeSet({
  store: workspaceStore,
  applied,
  expectedCurrentRevision: applied.appliedRevision
});
```

Rollback is a new revision, not a history rewrite. It refuses to overwrite any later project revision. Keep rollback records in trusted server-side storage and bind them to the authenticated project owner; do not accept client-supplied snapshots as authoritative.

## Important boundaries

- Approval must be collected by the application/UI layer; a boolean from an untrusted client is not an authorization system.
- Authenticate and authorize project access before calling these functions.
- The JSON file adapter is single-process storage. Use a transactional database implementation for multi-instance deployments.
- This step writes source files into the workspace data store. It does not run, build, deploy, or execute generated code.
- Fingerprints detect accidental/stale changes; they are not cryptographic signatures or a substitute for authorization.
