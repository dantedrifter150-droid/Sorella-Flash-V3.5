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


## Run the local API server

A runnable, single-owner development API is now included. It connects the existing build pipeline to an OpenAI-compatible model endpoint and stores projects, tasks, previews, and applications as local JSON files. It is intended for local evaluation, not public multi-tenant deployment.

1. Use Node.js 22 or newer and install dependencies:

   ```bash
   npm ci
   ```

2. Copy `.env.example` to your environment configuration and set:
   - `SORELLA_API_TOKEN`: a random secret of at least 32 characters.
   - `MODEL_API_ENDPOINT`: the provider's full OpenAI-compatible chat-completions URL.
   - `MODEL_API_KEY`: the provider API key.
   - `MODEL_NAME`: a model supported by that endpoint.

   The server does not load `.env` files automatically. Export these variables in your shell or configure them in your process manager. Never commit real credentials.

3. Compile and start:

   ```bash
   npm run build
   npm start
   ```

   The server listens on `http://127.0.0.1:8787` by default. Keep the default localhost binding for local use. Setting `HOST` to a public interface does not make this a production-secure service.

4. Create a project:

   ```bash
   curl -X POST http://127.0.0.1:8787/v1/projects \
     -H "Authorization: Bearer $SORELLA_API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"name":"My first Sorella project","files":[{"path":"index.html","content":"<!doctype html><html><head><title>My site</title></head><body><h1>Hello from Sorella</h1></body></html>"}]}'
   ```

   Save the returned project `id`.

5. Ask Sorella to prepare a build preview:

   ```bash
   curl -X POST http://127.0.0.1:8787/v1/builds \
     -H "Authorization: Bearer $SORELLA_API_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"projectId":"YOUR_PROJECT_ID","prompt":"Improve the homepage with a polished responsive layout"}'
   ```

   Review the returned `build.preview.changes`. The build endpoint prepares changes; it does not silently write them into the project.

6. Apply only after reviewing the preview. Send its `previewId` to `POST /v1/previews/{previewId}/apply` with `explicitlyApproved: true` and the returned `baseRevision` as `expectedRevision`. The API also supports project reads and revision-checked rollback.

### Current limits of this runnable server

- One local owner token and one Node.js process; it is not multi-tenant authentication or authorization.
- JSON files on local disk; not PostgreSQL-backed, replicated, or suitable for concurrent multi-instance deployment.
- The model provider must be configured by the operator. Model output is validated and returned as a reviewable change preview.
- It does not yet execute generated websites, connect a live build worker, or enforce Firecracker isolation. Those remain staging/deployment work.
- Keep it bound to localhost. Do not expose it directly to the internet or put real customer data in it.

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
