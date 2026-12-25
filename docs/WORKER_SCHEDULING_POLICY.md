# Worker Scheduling Policy

Sorella exposes a deterministic worker-selection policy through
`selectWorkerForJob`. It is intended for a dispatcher that has a current
worker snapshot and is deciding which worker should receive the next pull/claim
opportunity.

The policy:
- considers only online workers with a heartbeat inside the configured freshness window;
- excludes workers at declared concurrency capacity;
- optionally requires all requested worker labels;
- selects the lowest utilization ratio (active jobs / maximum concurrency);
- breaks ties by fewer active jobs, newest heartbeat, then worker ID.

The result is a routing hint, not a lease. The selected worker must still call
`claimNext(workerId)`; the control plane remains authoritative and atomically
checks heartbeat, availability, capacity, and queue state before issuing a
lease. If the worker snapshot is stale or another dispatcher wins the race,
the claim can return no work and the dispatcher should refresh its snapshot.

This policy does not add database columns, change queue ordering, or claim to
provide distributed locking. It works with the existing worker record contract.
