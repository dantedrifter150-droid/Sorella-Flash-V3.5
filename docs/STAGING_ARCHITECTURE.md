# Sorella-Flash-V3.5 staging architecture decision

## Status

**Accepted as the default staging direction.** This is an architecture decision, not evidence that infrastructure has been provisioned or deployed. No paid resources are authorized by this document.

## Decision

Use dedicated Linux hosts with hardware virtualization (KVM) as the worker execution environment, running Firecracker microVMs for untrusted project builds. Keep the application/API and PostgreSQL control-plane services separate from the worker fleet.

Preserve the existing provider-independent `WorkerProvisioningProvider` and `FirecrackerWorkerControlPlane` boundaries. A future infrastructure adapter may provision and manage the dedicated hosts, but the build runtime must not depend on a particular hosting vendor's proprietary sandbox.

## Why this is the preferred direction

- **Isolation control:** Firecracker requires a Linux/KVM host environment where the operator can enforce jailer, seccomp, kernel, filesystem, network, and resource policies.
- **Clear trust boundary:** API and database services coordinate work; worker hosts execute untrusted builds and receive only short-lived, scoped credentials.
- **Provider portability:** host lifecycle operations remain behind the existing provisioning interface.
- **Operational separation:** worker hosts can be quarantined or replaced without treating the API/database tier as compromised.
- **Incremental rollout:** staging can begin with one dedicated worker host and a small number of microVMs, then expand only after isolation and recovery tests pass.

## Target topology

1. **API/control plane**
   - Node.js application composition root and authenticated user-facing API.
   - Separate worker-only API using short-lived worker credentials or mTLS.
   - Tenant authorization, request limits, audit events, and secret redaction.
   - No build command executes in the API process.

2. **Durable state**
   - PostgreSQL with TLS, least-privilege roles, backups, restore drills, and monitored connection capacity.
   - PostgreSQL-backed job queue, worker state, capacity state, and operation journal.
   - Transactional migrations and tested advisory-lock/session-pinning behavior.

3. **Worker host fleet**
   - Dedicated Linux hosts with KVM enabled and a supported Firecracker/jailer installation.
   - Host agent/control plane authenticated with mutually authenticated transport.
   - One isolated Firecracker microVM per build lease; no shared writable project workspace.
   - Read-only base image, ephemeral workspace, no host mounts, no metadata access, and default-deny network policy.
   - Explicit CPU, memory, disk, process, wall-clock, and output ceilings.
   - Destroy and verify cleanup after every build; quarantine the VM/host when cleanup cannot be proven.

4. **Model provider**
   - Access only through the API-side model gateway.
   - Credentials stored in a managed secret system and never forwarded into build VMs.
   - Provider, model, timeout, and retry configuration kept outside source control.

5. **Operations**
   - Correlated logs, metrics, traces, alerts, runbooks, backup/restore procedures, and staged rollout/rollback.
   - Separate development, staging, and production credentials and environments.

## Staging implementation sequence

### Gate A — deployment foundation
- Select a host operator/provider that explicitly supports dedicated Linux/KVM hosts and the required networking.
- Select the API hosting and PostgreSQL deployment model.
- Define network zones, firewall rules, DNS/TLS, identity, and secret-management ownership.
- Provision nothing until cost, access, and operational ownership are approved.

### Gate B — application composition
- Add a production-shaped API composition root with injected database, model gateway, and authentication dependencies.
- Validate required environment configuration at startup; fail closed when secrets or security settings are missing.
- Keep user-facing and worker-only authentication paths separate.
- Add health/readiness behavior that does not expose secrets or internal topology.

### Gate C — real worker adapter
- Implement the provider adapter for the selected host platform.
- Implement the trusted Firecracker host control plane on Linux/KVM.
- Persist idempotency and lease state; reject stale/replayed credentials.
- Enforce isolation at the host boundary, not merely in TypeScript configuration.

### Gate D — adversarial staging validation
- Test path traversal, cross-tenant access, network egress denial, metadata access denial, resource exhaustion, process escape attempts, and secret exposure.
- Inject API/database/host failures before and after every provider mutation.
- Verify idempotent recovery, lease expiry, VM destruction, host quarantine, and clean reuse.
- Run load, soak, backup-restore, and disaster-recovery exercises.

### Gate E — controlled release
- Begin with internal-only staging traffic.
- Require evidence for every production-readiness gate in `PRODUCTION_READINESS.md`.
- Roll out gradually with alerts, on-call ownership, and tested rollback.
- Do not declare production readiness based solely on unit tests or green CI.

## Explicit non-goals and constraints

- This decision does not select or authorize a paid hosting vendor.
- This decision does not provision servers, databases, domains, or subscriptions.
- Firecracker configuration contracts in this repository are not proof of host-level enforcement.
- Docker containers alone are not an acceptable substitute for the required microVM isolation boundary.
- Do not run untrusted build commands on the API host or a developer workstation as a production workaround.
- Do not place model-provider credentials, cloud credentials, or host credentials inside build VMs.

## Decision needed before provisioning

Before any infrastructure is created, obtain explicit approval for:
- the host provider or self-managed hardware,
- the API and PostgreSQL hosting model,
- region and network exposure,
- expected staging workload and budget,
- who owns patching, incident response, backups, and host access.

Until those choices are approved, implementation should remain local/repository-level and must not create billable resources.
