# Production readiness and deployment gates

This document separates repository implementation from infrastructure and operational work that must be completed by the deployment owner. Passing repository CI is necessary, but not sufficient, for production readiness.

## Current repository capabilities

The codebase includes orchestration contracts, project change/build abstractions, worker scheduling and control-plane components, PostgreSQL adapters, a provider-neutral worker capacity actuator, a durable capacity-operation journal, recovery assessment/coordinator services, and an evidence-checked operator reconciliation service.

The Firecracker runtime is an adapter over `FirecrackerWorkerControlPlane`. The repository does not include a deployed implementation of that trusted control plane, a live Firecracker host fleet, or a cloud provider implementation of `WorkerProvisioningProvider`.

## Required gates before production traffic

### 1. Application entry point and model configuration

- Implement and deploy the actual application/API composition root.
- Configure the model provider, credentials, model selection, timeouts, and retry policy through a managed secret/configuration system.
- Define request authentication, tenant isolation, authorization, rate limits, and abuse controls.
- Verify that project and model data cannot be exposed across tenants.

### 2. Durable data and migrations

- Provision PostgreSQL with backups, restore testing, TLS, least-privilege roles, connection limits, and monitored storage.
- Review and apply the migrations required by enabled adapters.
- Validate transaction isolation, advisory-lock behavior, connection-pool session pinning, and failover behavior.
- Define retention and deletion policies for projects, build artifacts, operation journals, and audit records.

### 3. Real worker provider and Firecracker control plane

- Implement `WorkerProvisioningProvider` against the chosen infrastructure provider. Enforce idempotency keys durably across process restarts.
- Implement `FirecrackerWorkerControlPlane` on dedicated Linux/KVM hosts.
- Enforce jailer, seccomp, kernel and root-filesystem policy, read-only mounts, ephemeral workspace, disabled metadata access, no network egress, no host credentials, and CPU/memory/disk/process/time/output limits at the host boundary.
- Authenticate worker registration and control-plane requests; rotate credentials and reject stale or replayed leases.
- Ensure destroy failures quarantine the VM/host and prevent reuse until verified clean.
- Run adversarial integration tests for path traversal, cross-tenant access, network escape, resource exhaustion, process cleanup, VM destruction, and host compromise containment.

### 4. Capacity lifecycle and recovery

- Use PostgreSQL-backed stores and the same PostgreSQL advisory-lock implementation for actuator and recovery services in each fleet scope.
- Keep provider calls bounded by explicit deadlines and preserve stable idempotency keys.
- Test crash windows before and after each provider mutation, including loss of the API process or database connection after the provider succeeds.
- Verify that recovery uses fresh provider inventory and never blindly replays ambiguous provisioning, drain, or termination requests.
- Put operator reconciliation behind authenticated, role-checked, audited operator endpoints. An evidence string alone is not authorization.
- Exercise duplicate requests, stale revisions, lock contention, provider timeouts, partial inventory, and provider idempotency expiry.

### 5. Observability and operations

- Add structured logs with correlation IDs, operation IDs, and redaction of secrets and project contents.
- Export metrics for queue depth/age, worker availability, job duration, build outcomes, retries, lock wait/hold time, provider errors, recovery backlog, and reconciliation age.
- Configure traces across API, queue, scheduler, worker, model provider, and infrastructure provider boundaries.
- Define alerts, on-call ownership, incident runbooks, capacity limits, and rollback procedures.
- Perform load, soak, failure-injection, backup-restore, and disaster-recovery exercises.

### 6. Release and supply-chain controls

- Pin and review dependency updates; preserve lockfile-based installs and automated dependency auditing.
- Add artifact provenance/signing and an explicit release process.
- Scan container/VM images and host packages; rebuild images regularly and track security updates.
- Separate development, staging, and production credentials and infrastructure.

## Release decision

Do not describe the system as production-ready until the gates above have been implemented and evidenced in the target environment. Passing unit tests for the Firecracker adapter does not prove that a deployed host enforces Firecracker isolation, and passing actuator tests does not prove that an external provider honors idempotency or safe termination.

A sensible release sequence is local verification, staging with a real provider and isolated workers, adversarial and failure-injection testing, limited internal traffic, then a measured production rollout with rollback and on-call coverage.
