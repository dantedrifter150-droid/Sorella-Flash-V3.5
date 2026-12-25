# Adaptive worker capacity planner

`evaluateAdaptiveCapacity` coordinates the predictive scale-up guardrails and
conservative scale-down guardrails into one advisory decision. Both policies
must agree on the current worker count and minimum capacity floor.

Scale-up has priority whenever its guarded recommendation is actionable.
Otherwise, scale-down can be recommended only when its independent fresh-sample,
sustained-low-load, idle-worker, cooldown, and capacity-floor checks pass.
The result includes both policy evaluations and a combined next state so the
caller can persist each policy's progression.

This module does not provision, drain, or terminate workers. Persist the returned
state durably and route approved recommendations through the existing worker
registration, lease, drain, and operator-control lifecycle. Apply the reported
worker count only after the underlying capacity operation succeeds.
