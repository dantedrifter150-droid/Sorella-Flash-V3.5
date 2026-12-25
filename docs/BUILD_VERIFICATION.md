# Build execution and verification boundary

`BuildVerificationService` validates a project snapshot and delegates the fixed
`npm run build` command to an injected `IsolatedBuildRunner`. It never spawns a
process itself and never executes project code inside the Sorella API server.

## Current behavior

- Enforces file-count, per-file, total-input, and output limits.
- Rejects unsafe or duplicate paths before execution.
- Requires a valid `package.json` with a non-empty `scripts.build`.
- Invokes only the fixed argument vector `["npm", "run", "build"]`; model output
  cannot choose an arbitrary command.
- Requests network-disabled execution and an empty secrets list.
- Reports `passed`, `failed`, or `not_run`, including bounded build output.

## Required runner security contract

A production runner must create a disposable isolated workspace for each job and enforce,
outside this library:

1. A VM/container boundary appropriate for hostile user code; never rely on a child process
   alone as a security boundary.
2. No host filesystem mounts, host credentials, Docker socket, or inherited environment secrets.
3. Network disabled by default, with explicit allowlisting only if a later product feature needs it.
4. CPU, memory, disk, process-count, and wall-clock limits enforced by the runtime.
5. A non-root identity, read-only base image, disposable writable project volume, and cleanup
   after every job.
6. Bounded logs and output; no access to other users' workspaces.
7. Dependency installation performed inside the isolated environment, subject to the same
   network and resource policy.

The adapter interface is not itself a sandbox. Do not connect it to a local shell or
implement it with `exec`/shell execution in the API process.

## Not yet implemented

This commit adds the verification contract, preflight checks, and fake-runner tests. It does
not include a real sandbox provider, dependency installation service, browser preview,
runtime job queue, or deployment adapter. A real runner must be selected and security-reviewed
before enabling generated-code execution for users.
