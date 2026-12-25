# Sorella-Flash-V3.5

Sorella-Flash-V3.5 is the provider-agnostic orchestration core for the Sorella website-building agent. It contains the coordination logic and contracts for request analysis, model transport, project changes, build verification, worker execution, job scheduling, and adaptive worker capacity.

> **Current maturity:** This repository contains orchestration code, automated tests, and PostgreSQL persistence adapters. It is not a turnkey hosted agent or a production Firecracker deployment. A real model configuration, application/API deployment, PostgreSQL instance, and hardened Linux/KVM worker control plane must be supplied and operated by the deployment owner.

## Architecture at a glance

- **Agent orchestration:** request analysis, context construction, model gateway contracts, and OpenAI-compatible transport.
- **Project changes:** workspace storage, change-set validation/application, build pipeline, and build API boundaries.
- **Build isolation:** sandbox runtime contracts and a Firecracker runtime adapter that delegates VM lifecycle enforcement to a trusted worker control plane.
- **Worker execution:** worker registration/control-plane logic, PostgreSQL-backed queue/control-plane adapters, HTTP handling, agents, scheduling, and queue health.
- **Reliability:** failure recovery, circuit breaking, load protection, and worker lease/maintenance logic.
- **Adaptive capacity:** predictive scale-up and conservative scale-down policies, durable state, provider-neutral capacity actuation, operation journaling, crash recovery, and evidence-checked operator reconciliation.

See [Adaptive worker capacity](docs/ADAPTIVE_CAPACITY.md) for capacity lifecycle details and safety boundaries. See [Production readiness](docs/PRODUCTION_READINESS.md) for deployment gates that remain before production use. See the [Integrated repository audit](docs/INTEGRATED_REPOSITORY_AUDIT.md) for the latest repository-level verification and remaining release blockers.

## Requirements

- Node.js with npm. The CI workflow is the source of truth for the tested runtime version.
- PostgreSQL for the PostgreSQL adapters and migrations.
- For actual Firecracker execution: dedicated Linux hosts with KVM and a separately implemented, secured worker control plane. The TypeScript adapter does not create or harden that host infrastructure.

## Install and verify

```bash
npm install
npm run typecheck
npm test
```

The repository currently exposes type-check and test scripts. It does not currently define a production start command or a complete hosted deployment entry point.

## Database migrations

SQL migrations are in [migrations/](migrations/). Apply only the migrations required by the adapters you enable, using a reviewed database migration process. In particular:

- `006_adaptive_capacity_state.sql` creates durable adaptive-capacity planner state.
- `007_capacity_operations.sql` creates the durable capacity-operation journal.

Do not run migrations against a production database without reviewing the SQL, taking an appropriate backup, and validating the target environment.

## Execution and security boundaries

- Capacity recommendations are advisory until an explicitly approved actuator call is made.
- The worker provisioning interface is a contract; no live cloud provider implementation is included here.
- Provider mutations must be idempotent, bounded by deadlines, and verified against fresh inventory.
- Multi-replica capacity mutation and recovery must share the PostgreSQL advisory-lock implementation for the same fleet scope.
- The Firecracker adapter requests strict isolation settings, but the trusted Linux/KVM control plane must enforce them. A TypeScript interface cannot prove host-level isolation.
- Operator reconciliation requires fresh inventory and revision-checked evidence, but authentication, authorization, and audit identity must be enforced by the application endpoint exposing it.
- In-memory stores and locks are for tests or single-process development; they are not cross-replica production coordination.

## Project status

The original 50-step implementation roadmap has been completed. Subsequent work has extended durable capacity-operation recovery and operator safety. Passing CI demonstrates that checked-in code type-checks and automated tests pass; it does not certify an external provider, host isolation, deployment topology, operational monitoring, or production readiness.

## Contributing

Keep infrastructure effects behind explicit provider/control-plane interfaces. Add regression tests for safety-sensitive behavior, preserve revision compare-and-swap semantics, and update operational documentation whenever an execution boundary or assumption changes.
