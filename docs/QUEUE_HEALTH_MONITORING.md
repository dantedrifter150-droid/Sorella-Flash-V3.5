# Queue health monitoring

`evaluateQueueHealth` converts a PostgreSQL or in-memory queue statistics
snapshot into a deterministic health report. It is a pure function: it does not
connect to the database, mutate jobs, retry builds, or take workers offline.

The default thresholds report:
- Critical: queued work with no online workers; expired leases; sustained build
  failure rate above 50% after at least 10 finished jobs.
- Warning: more than 100 queued jobs; oldest queued job waiting over 2 minutes;
  any stale worker heartbeat.

Thresholds are configurable per deployment. Set thresholds based on expected
traffic and worker capacity; defaults are conservative starting points, not
universal SLOs. The report includes the evaluated timestamp, original snapshot,
stable alert codes, severity, observed value, and threshold for dashboards or
alert-routing integrations.

Operational response should remain explicit: investigate worker health and
database connectivity, then let the existing maintenance agent perform lease
recovery. The evaluator itself never performs automatic destructive actions.
