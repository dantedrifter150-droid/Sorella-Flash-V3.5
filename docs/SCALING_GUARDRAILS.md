# Scaling guardrails and cooldown policy

`evaluateScalingGuardrails` wraps the predictive queue scaling evaluator with
three safeguards:

- **Fresh-sample hysteresis:** a scale-up signal must persist across a configured
  number of distinct queue samples. Re-evaluating the same sample cannot
  increase the confirmation count.
- **Cooldown and minimum interval:** after an operator applies a scale-up, the
  caller records its timestamp in `lastScaleUpAt`. Further recommendations
  are held until both configured time windows have elapsed.
- **Bounded increments:** each recommendation is capped by
  `maxScaleUpWorkersPerDecision`, even when the forecast requests more.

The returned `nextState` must be persisted by the integrating service and
provided on the next evaluation. Update `lastScaleUpAt` only after the
recommended capacity change has actually been applied; do not treat a
recommendation as an executed action. If no scale-up is forecast, the
confirmation counter resets. This policy never scales down.

The evaluator is pure and advisory. It does not provision resources, mutate
worker records, or bypass operator approval, worker health controls, or
infrastructure limits. Deployments should use durable, concurrency-safe state
storage so multiple API replicas cannot independently advance the same policy.
