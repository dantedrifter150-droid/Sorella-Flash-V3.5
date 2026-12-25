# Durable build-state storage

Sorella stores prepared previews and applied-change rollback records through the
`BuildStateStore` interface.

## Configure

```ts
import { JsonFileBuildStateStore, SorellaBuildApi } from "sorella-flash-v3-5";

const buildState = new JsonFileBuildStateStore("/var/lib/webforge/sorella-state");
const api = new SorellaBuildApi(pipeline, workspaces, accessPolicy, Date.now, buildState);
```

The JSON adapter survives process restarts when its directory is on persistent private
server storage. It uses UUID-validated filenames, atomic per-record replacement, and
restrictive file permissions. Keep this directory outside the public web root and back
it up according to your retention policy.

## Deployment boundary

This adapter is for a single Node.js process and a persistent local volume. It is not a
distributed lock or multi-instance database. For horizontally scaled deployments,
implement `BuildStateStore` with a transactional database and enforce ownership in
database queries as well as the API access policy.

The default remains `InMemoryBuildStateStore` for tests and simple development. It loses
records on restart. No database, cloud resource, or paid service is provisioned by this
repository change.
