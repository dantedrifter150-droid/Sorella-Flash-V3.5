# Project-fair queue scheduling

Sorella's fair queue selector considers a snapshot of queued and running jobs.
It favors the next queued job belonging to the project with the fewest running
builds, then uses creation time and job ID for deterministic ordering.

## Guarantees and boundaries

- Jobs at their retry limit are not eligible for dispatch.
- Completed and failed jobs do not affect active project load.
- Equal-load projects retain oldest-first ordering.
- Input snapshots are validated and are not mutated.
- The selector returns a routing hint only. The authoritative control plane
  must still claim the job and issue a valid lease.

This policy reduces project monopolization when a dispatcher has a reasonably
fresh view of active jobs. It is not a strict weighted-fair queuing guarantee:
it does not reserve capacity, guarantee deadlines, or replace transactional
claiming. A production dispatcher should refresh snapshots after failed
claims and should use the shared durable control plane as its source of truth.
