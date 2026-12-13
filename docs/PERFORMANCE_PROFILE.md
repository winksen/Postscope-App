# Performance profile

Measured with `npm run profile -- --write docs/PERFORMANCE_PROFILE.md`. Times are milliseconds in Node, not in a
browser: `transfer` is a structured clone, which stands for the worker hand-off. Cold is the first run of a case in the
process, warm the median of three later runs.

Reference machine: Intel(R) Core(TM) Ultra 5 125U, 14 logical cores, 31 GB, win32, Node v22.23.2.

| Case | Run | json | parse | audit | score | evidence | transfer | repair | export |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| small | cold | 0 | 7 | 94 | 1 | 2 | 1 | 6 | 15 |
| small | warm | 0 | 1 | 5 | 0 | 0 | 1 | 1 | 6 |
| requests-6000 | cold | 18 | 164 | 939 | 0 | 6 | 102 | 322 | 810 |
| requests-6000 | warm | 22 | 196 | 932 | 0 | 5 | 113 | 231 | 682 |
| iam-heavy | cold | 15 | 162 | 782 | 1 | 22 | 78 | 78 | 550 |
| iam-heavy | warm | 11 | 140 | 653 | 0 | 17 | 82 | 76 | 535 |
| deep-folders | cold | 0 | 5 | 20 | 0 | 0 | 5 | 2 | 80 |
| deep-folders | warm | 1 | 7 | 16 | 0 | 0 | 5 | 2 | 79 |
| long-bodies | cold | 34 | 38 | 959 | 0 | 1 | 24 | 2 | 110 |
| long-bodies | warm | 32 | 42 | 901 | 0 | 1 | 27 | 2 | 109 |
| many-environments | cold | 0 | 1 | 3 | 0 | 0 | 1 | 1 | 3 |
| many-environments | warm | 0 | 0 | 2 | 0 | 0 | 1 | 0 | 3 |

## Dominant stages (70% of warm time)

- small (0.0 MB): export, audit
- requests-6000 (1.3 MB): audit, export
- iam-heavy (1.0 MB): audit, export
- deep-folders (0.0 MB): export
- long-bodies (9.6 MB): audit
- many-environments (0.0 MB): export, audit

Optimization work targets these stages. A change to another stage needs its own measurement first.
