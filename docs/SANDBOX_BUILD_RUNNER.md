# Sandbox build runner adapter

`SandboxBuildRunner` adapts the provider-neutral `SandboxRuntime` contract to the
`IsolatedBuildRunner` consumed by `BuildVerificationService`.

## Lifecycle

1. Validate the fixed `npm run build` command, disabled networking, empty secrets, and paths.
2. Create a disposable, non-root sandbox with a read-only root filesystem and explicit limits.
3. Transfer the project snapshot into `/workspace`.
4. Prepare dependencies through a provider-controlled, preloaded or approved cache.
5. Execute only the fixed build command with timeout and output limits.
6. Destroy the sandbox. Cleanup failure fails closed and must trigger provider-side quarantine.

## Provider implementation requirements

A concrete provider adapter must prove that it enforces CPU, memory, wall-clock, disk,
process-count, network, and output constraints at the infrastructure layer. The provider
must not mount the host filesystem, expose runtime sockets, pass host environment variables,
or reuse a workspace across users. Dependency preparation must not silently turn on open
internet access. Project lifecycle scripts are untrusted and must execute only inside the
disposable isolation boundary.

## What this step does not do

This repository now contains the lifecycle contract and a tested adapter, but no concrete
E2B, Firecracker, Docker, or cloud sandbox integration. The interface is not a sandbox by
itself. A provider must be selected, implemented, and security-reviewed before user code
can run. No paid infrastructure is provisioned by this change.
