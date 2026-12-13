# Performance budgets

`npm run budgets -- --check` runs in CI (Node 22) and fails when a p50 is over its limit in `scripts/budgets.json`.
The CI artifact `bench-report` keeps every run's p50 and p95 so trends can be compared.

Times are multiples of a fixed CPU calibration loop, measured in Node. They are not browser rendering times.

## Reference measurement

Intel Core Ultra 5 125U (14 logical cores), Windows, Node v22.23.2, calibration loop 47.2 ms, 7 runs per case.

| Metric | requests-6000 p50 / p95 | iam-heavy p50 / p95 | long-bodies p50 / p95 | Limit (p50) |
|---|---:|---:|---:|---:|
| First result (x calibration) | 24.1 / 42.9 | 17.2 / 22.0 | 19.2 / 20.0 | 75 |
| Search (x calibration) | 0.15 / 0.38 | 0.05 / 0.08 | 0.01 / 0.01 | 1 |
| Cancel a busy worker (x calibration) | 0.13 / 0.16 | 0.10 / 0.17 | 0.10 / 0.11 | 5 |
| Repair preview (x calibration) | 3.4 / 4.3 | 1.8 / 2.2 | 0.7 / 0.8 | 12 |
| JSON and SARIF export (x calibration) | 15.0 / 20.1 | 11.4 / 12.0 | 2.3 / 2.7 | 50 |
| Peak heap (MB) | 75 / 134 | 102 / 113 | 64 / 92 | 350 |

## Raising a limit

Change the number, rewrite `reason` in `scripts/budgets.json`, and add the new measurement here in the same commit.
