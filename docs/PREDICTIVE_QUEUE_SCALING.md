# Predictive queue scaling

`evaluatePredictiveScaling` estimates near-term queue depth from recent,
chronologically ordered queue snapshots. It uses a least-squares linear trend,
projects queue depth over a configurable horizon, then estimates the worker
count needed to absorb net queue growth and drain the forecast backlog within
the configured target window.

The caller supplies measured sustainable throughput per worker, current worker
count, and minimum/maximum capacity. The evaluator returns a bounded
recommendation, estimated queue growth, forecast depth, confidence indicator,
and an explanation. At least three samples are required; longer histories
covering more time increase the confidence label.

This is an advisory policy, not an autoscaler. It does not create cloud
resources, change worker availability, or bypass worker circuit breakers,
load protection, queue admission limits, or operator controls. Deployments
should collect queue samples at a consistent interval and calibrate throughput
from observed production performance. The configured maximum is always
respected, and this policy never recommends scaling below current capacity.
