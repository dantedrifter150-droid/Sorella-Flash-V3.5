# Step 23 — defense-in-depth build payload validation

Step 23 aligns validation at the queue boundary and the worker execution boundary.

## Risk addressed

The API and queue validate project payloads before enqueueing, but the worker previously trusted the claimed payload's file paths and resource limits too much. A malformed or corrupted API response could reach the isolated runner without the same path and size checks used by the control plane.

## Hardening

The worker agent now validates before invoking the runner:

- Project identity and non-negative revision.
- At most 2,000 files.
- Relative, normalized paths only; rejects absolute paths, backslashes, empty segments, dot segments, control characters, and duplicates.
- Per-file content limit of 2 MiB and total workspace limit of 20 MiB.
- Bounded timeout, memory, CPU, and output limits matching the queue's supported limits.

The in-memory control plane now also rejects control characters in project paths, matching the PostgreSQL validator.

## Regression coverage

- Worker-agent tests verify unsafe paths and out-of-range resource limits are rejected before the runner is called.
- In-memory control-plane tests verify control characters are rejected at enqueue time.

## Verification

Run `npm run typecheck` and `npm test`. Validation at the worker boundary is defense in depth; the isolated runtime must still enforce OS-level filesystem boundaries, resource limits, and network isolation.
