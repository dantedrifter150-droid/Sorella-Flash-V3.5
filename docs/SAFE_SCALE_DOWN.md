# Safe scale-down guardrails

`evaluateScaleDownGuardrails` provides conservative, advisory scale-down recommendations. It complements predictive scale-up controls without terminating workers or changing infrastructure.

A recommendation requires:
- A configured number of **distinct, fresh** queue samples at or below the low-load threshold.
- Low demand to persist for the configured minimum duration.
- No active jobs and at least one idle worker.
- The cooldown and minimum interval to have elapsed.

The recommendation is bounded by the idle-worker count, the configured per-decision removal cap, and the minimum worker floor. It never recommends removing a busy worker. The integrating service must still drain selected workers through the normal lease lifecycle and update `lastScaleDownAt` only after a successful capacity change.

Persist `nextState` in durable, concurrency-safe storage. The evaluator is pure and advisory: it does not stop workers, revoke leases, or provision infrastructure. Treat recommendations as inputs to the existing operator approval and worker-draining workflow, never as direct termination commands.
