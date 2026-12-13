# Integration pilot checkpoint (Milestone E)

**Status: the pilots with real teams have not been run.** This page holds the protocol and what the automated rehearsal
covers. Fill in the results table only from a session that happened, with the participants' consent.

## Protocol

Two teams, each on a repository they own:

1. A team that keeps only Postman collections.
2. A team that mixes Postman, OpenAPI and Bruno.

Each team, with the docs and no maintainer help:

1. Runs `postscope init` for their CI platform and commits the result.
2. Reaches a first CI result. Target: within 30 minutes.
3. Shares one review link and performs one issue handoff (GitHub or GitLab).

Record the setup time, every point where they stopped, and any wrong result from a connector or a format. Do not record
collection content, hosts or credentials.

A connector or format correctness failure blocks the milestone.

## Results

| Team | Date | Minutes to first CI result | Blockers | Consent to record |
|---|---|---|---|---|
| not run | | | | |

## Automated rehearsal

`tests/integrationPilot.test.ts` starts from an empty repository, runs `init --write`, scans a Postman collection with
the written policy and checks an OpenAPI document and a Bruno folder with `diagnostics`. It covers the commands, not a
person's first experience, a CI provider or a live connector.
