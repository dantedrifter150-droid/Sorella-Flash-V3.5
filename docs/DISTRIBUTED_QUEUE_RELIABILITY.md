# Distributed queue idempotency guarantees

PostgreSQL enqueue is atomic and uses the unique idempotency-key constraint to serialize concurrent submissions that carry the same key.

A repeated key is accepted only when the stored JSONB payload and retry policy match the incoming request. PostgreSQL JSONB equality compares the structured value rather than the original JSON text, so object-key ordering does not turn an otherwise identical retry into a conflict.

If the same key is reused with a different payload or maximum-attempt policy, the insert returns no row and the store rejects the request. It never silently returns an unrelated existing job as if the new request had been accepted.

Clients should generate one stable idempotency key per logical build request and reuse it only when retrying that exact request. A changed project revision, file set, resource limit, or retry policy requires a new key.

This guarantee is scoped to enqueue identity. It does not make build execution exactly-once: a worker can lose its lease after performing external side effects. Build runners must keep side effects isolated or independently idempotent, and the PostgreSQL lease token remains the authority for job settlement.
