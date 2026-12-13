# Service objectives and support limits

These are targets for operators of a self-hosted instance, **not contractual commitments**. No pilot has run, so none of them comes from production data: each row says what was measured and what was not.

## Objectives

| Objective | Target | Basis | Evidence |
|---|---|---|---|
| Availability (`/api/ready` answers 200, sampled every minute, per calendar month) | 99.5% proposed | **Not measured** | `RUNBOOKS.md` |
| Recovery point | the backup interval (24 hours suggested) | by design | `RECOVERY.md` |
| Recovery time, reference dataset | 15 minutes | drill on one machine | `RECOVERY.md` |
| Analysis, search, export and repair preview | the limits in `scripts/budgets.json` | Node, three synthetic collections | `PERFORMANCE_BUDGETS.md` |

Excluded from availability: announced maintenance and upgrades, outages of the identity provider, of the host or network the operator provides, and of webhook receivers.

## Capacity

| Limit | Default | Setting |
|---|---|---|
| Collection size | 15 MB (100 MB at most) | `MAX_COLLECTION_MB` |
| Requests per client per minute | 600 reads, 30 writes | `RATE_LIMIT_READS_PER_MIN`, `RATE_LIMIT_WRITES_PER_MIN` |
| Stored CI scans per project | 500, oldest dropped | fixed |
| Undelivered events per project | 5 000 | fixed |
| Delivery attempts per event | 8 | fixed |

The largest tested collection for speed is 6 000 requests. The recovery drill uses 3 projects of 200 records. Concurrent user load has not been measured yet.

## Not supported

- More than one server process writing the same data folder.
- A data folder on a network file system (NFS, SMB).
- Active-active or automatic failover across hosts.
- Collections above the size limit, and sizes or project counts far beyond the tested ones without running your own load test.
- Using the server as the only copy of a collection without backups.

## Review

Revisit each target after real use: replace "not measured" with a measurement and its date, or remove the target.
