# Firecracker worker runtime adapter

FirecrackerSandboxRuntime implements the existing SandboxRuntime contract using an injected trusted worker control plane. It is the self-hosted runtime integration boundary for the build verifier.

## Provisioning policy

Every requested microVM must use:
- Firecracker microVM isolation on a dedicated Linux/KVM worker.
- The Firecracker jailer and a restrictive seccomp profile.
- A read-only root filesystem and an ephemeral workspace.
- No network device, no metadata service, no host mounts, and no inherited host environment.
- A non-root guest identity (UID 1000).
- Explicit CPU, memory, wall-clock and output caps, plus a fixed disk quota and process limit.
- Dependency preparation from a preloaded/cache-only source with networking disabled.

The adapter rejects unsafe policy before provisioning, checks paths before transfer, permits only npm run build, and tracks active worker leases. A failed destroy triggers quarantine. If destroy and quarantine both fail, the lease remains closing and the adapter fails closed for operator intervention.

## Trusted worker control-plane contract

The FirecrackerWorkerControlPlane is an interface, not an HTTP client or a claim that Firecracker is installed. A production implementation must:
1. Authenticate worker/control-plane calls with short-lived, scoped credentials and verify worker identity.
2. Create a fresh microVM from a pinned, signed, minimal build image.
3. Apply jailer, seccomp, cgroup, KVM, disk, PID, CPU and memory controls on the worker host.
4. Ensure no host filesystem, container socket, cloud metadata endpoint, or host secrets are reachable from the guest.
5. Transfer only the validated project snapshot; never mount a user workspace into the guest.
6. Provide dependency caches without enabling guest networking or running untrusted install scripts on the host.
7. Capture bounded output and enforce timeout at the worker boundary.
8. Destroy or quarantine the microVM and ephemeral storage, then report an auditable terminal state.

The worker service must independently enforce policy. TypeScript declarations cannot create a security boundary.

## Operational architecture

The intended deployment is a Sorella API/control plane plus dedicated Linux/KVM workers. The control plane schedules jobs to healthy workers, records leases and outcomes, and applies per-user concurrency limits. Workers provision disposable microVMs and never share writable guest disks between jobs. Later work must add durable scheduling, worker heartbeats, capacity management, authenticated transport, image signing/updates, and audit events.

## Limits and non-goals

This step adds a tested adapter and explicit worker protocol. It does not implement the worker daemon, Firecracker installation, KVM host provisioning, job queue, real host network policy, signed images, or live build execution. No paid resources or infrastructure were created. Self-hosting avoids a hosted sandbox provider per-build credit model, but compute, storage, bandwidth, operations and security maintenance still have costs.