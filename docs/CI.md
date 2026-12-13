# PostScope in CI

PostScope audits Postman collections the same way in a pipeline as in the browser. Nothing is uploaded anywhere: the scan runs on the CI runner and the reports only contain masked evidence.

This guide covers GitHub Actions, GitLab CI, Azure DevOps and a pre-commit hook. The command line reference is `postscope --help`.

---

## 1. Get the command

PostScope compiles to one JavaScript file that runs with plain `node` (22 or newer). No TypeScript toolchain and no `node_modules` are needed to run it.

| Way | Command |
|---|---|
| From a clone of this repository | `npm ci && npm run build:node`, then `node dist-node/cli.js scan <paths>` |
| As `postscope` on your PATH | `npm install -g .` in the clone after `npm run build:node` (the `bin` entry is `dist-node/cli.js`) |
| Without installing the project | `npx --yes esbuild@0.25.12 cli/postscope.ts --bundle --platform=node --format=esm --target=node22 --outfile=postscope.mjs` from the clone, then `node postscope.mjs scan <paths>` |
| Inside the Docker image | `docker run --rm -v "$PWD:/work" postscope:<version> node dist-node/cli.js scan /work/collections` |

---

## 2. What the command accepts

```bash
postscope scan <file | folder | glob> [more paths] [options]
```

| Input | Meaning |
|---|---|
| A file | Scanned as is |
| A folder | Searched recursively for `*.postman_collection.json` (`node_modules` and `.git` are skipped) |
| A glob | Expanded by PostScope, so quoting works on every shell: `"collections/**/*.postman_collection.json"`. Supports `*`, `**`, `?`, `[abc]` and `{a,b}` |
| `-` | Standard input |

Useful options (all in `postscope --help`):

| Option | Purpose |
|---|---|
| `--fail-on critical\|warning\|info\|none` | Exit code 1 when a finding at or above this severity exists (default `critical`) |
| `--min-score N` | Exit code 1 when a collection scores below N |
| `--rebase-baseline file` | Replace a baseline after a policy change and print what it adds and removes |
| `--baseline file` / `--write-baseline file` | Fail only on findings that are new compared with a committed baseline |
| `--config file` | Project config (`.postscope.json`), otherwise the nearest one above each collection is used |
| Scan provenance | Reports carry `provenance` (engine, ruleset digest, effective policy digest, packs, input SHA-256, environment names and digests; never values), and the run prints `Scan: engine ..., ruleset ..., policy ..., input ...` on stderr, so two results can be compared and an approved result reproduced |
| `--require-governed` | Exit code 1 unless the result follows the deployment minimums with no local change and the run is trusted CI (`CI=true`); a preview, an ungoverned scan or a run outside CI never satisfies a gate |
| `--deployment-policy file` | Deployment policy (or `POSTSCOPE_DEPLOYMENT_POLICY`): `defaults` apply to everyone, `minimums` (disabled rules, severity floors, required pack states) can not be weakened by a project config or a flag; the CLI prints a `Policy:` line when it overrules a setting |
| `--sanitize file` with `--redact-pii` | Write a sanitized copy that also replaces personal data (emails, phone and card numbers, IBANs, national ids, dates of birth, employee ids) in request bodies and saved examples |
| Exit code 2 | Usage error, including an input the shared limits refuse: a collection over 50 MB, an environment file over 10 MB (UTF-8 bytes), JSON nested more than 256 levels, or an empty file. The message starts with `INPUT_TOO_LARGE`, `INPUT_TOO_DEEP` or `INPUT_EMPTY`. |
| `--profile internal\|external` | Sharing profile for every report format (`text`, `json`, `sarif`, `markdown`, `html`, `junit`, `identity-csv`). `external` replaces collection, folder, request and environment names, hosts, URL paths, client ids and credentials with stable placeholders and keeps rule ids, titles, severities, scores and counts. Default `internal`. |
| `--internal-identifier <text>` | A string that must not appear in an external report (repeatable, 3 characters or more). The same list can live in `.postscope.json` as `"privacy": { "internalIdentifiers": [...], "profile": "external" }`. |
| `--compliance nist-800-53\|iso-27001\|cis-v8` | Group the text, Markdown, HTML and JSON reports by the controls of one framework. Every report already has a compliance mapping table per finding |
| `--format identity-csv` | Write `identity-inventory.csv` for access reviews and audits: endpoint class, platform, method, URL without query, request and related findings |
| `--packs auto\|none\|PACK,-PACK` | Rule packs. `auto` (default) turns the identity packs on when the collection shows identity signals; list packs (`iam-am`, `iam-iga`, `iam-pam`, `iam-platform`) to force them on, prefix with `-` to force them off |
| `--manifest <file>` | JSON file listing the collection, `environments` and `globals` in order (each a path or `{ "file", "sha256" }`) and `activeEnvironment`; a missing file or a hash mismatch exits 2 |
| `--matrix <all\|a,b>` | Audit against every environment or the named ones (at most 8). Each gets its own outcome and the run fails when any of them fails |
| `--use-environment <name>` | Apply the environment with this name. An unknown name applies none, and the report says so |
| `--now <date\|datetime>` | Clock for expiring suppressions, in UTC (also `POSTSCOPE_NOW`). A suppression ends after its `expires` day, whatever the machine's time zone |
| `--auto-env` | Also analyze `*.postman_environment.json` and `*.postman_globals.json` stored next to each collection |
| `--format text\|json\|sarif\|markdown\|html\|junit` | Report format; `--output file` writes it to a file |

Exit codes: `0` passed, `1` policy failed, `2` usage or input error (a bad path, a pattern with no match, an invalid config).

---

## 3. GitHub Actions

The repository ships a composite action (`action.yml`). It builds the CLI with esbuild, scans, writes a SARIF file, adds a Markdown summary to the job, and fails the job when the policy fails.

```yaml
name: PostScope
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  security-events: write   # needed to upload SARIF

jobs:
  postscope:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Scan Postman collections
        id: scan
        uses: winksen/Postscope-App@v0.6.33
        with:
          path: collections
          fail-on: critical
          min-score: 70
          baseline: postscope-baseline.json   # optional
          sarif-output: postscope.sarif

      - name: Upload to code scanning
        if: always() && hashFiles('postscope.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: postscope.sarif
          category: postscope
```

| Input | Default | Purpose |
|---|---|---|
| `path` | `.` | File, folder or glob |
| `fail-on` | `critical` | Failing severity (`critical`, `warning`, `info`, `none`) |
| `min-score` | empty | Minimum score; empty disables the check |
| `baseline` | empty | Baseline file; only new findings are reported and can fail the job |
| `sarif-output` | `postscope.sarif` | Where the SARIF file is written |
| `config` | empty | Project config; empty uses `.postscope.json` discovery |
| `auto-env` | `false` | Analyze environment files next to each collection |
| `node-version` | `22` | Node.js version used to run the scan |

Outputs: `sarif-file` and `exit-code`. SARIF results carry the line and column of the offending value, so alerts open on the right line of the collection file.

Pin the action to a release tag or a commit SHA, as for any third-party action.

---

## 4. GitLab CI

JUnit output feeds the "Tests" tab of the pipeline: each finding at or above `--fail-on` is a failed test case, lower findings pass with their details attached, and suppressed findings are shown as skipped.

```yaml
postscope:
  image: node:24-alpine
  stage: test
  script:
    - npm ci
    - npm run build:node
    - >
      node dist-node/cli.js scan "collections/**/*.postman_collection.json"
      --fail-on critical --format junit --output postscope-junit.xml
    - >
      node dist-node/cli.js scan "collections/**/*.postman_collection.json"
      --fail-on none --format html --output postscope-report.html --quiet
  artifacts:
    when: always
    paths:
      - postscope-report.html
    reports:
      junit: postscope-junit.xml
```

If the collections live in another repository, check that repository out first and point `scan` at it, or run PostScope from its own CI.

---

## 5. Azure DevOps

```yaml
trigger:
  branches:
    include: [main]

pool:
  vmImage: ubuntu-latest

steps:
  - task: NodeTool@0
    inputs:
      versionSpec: '20.x'

  - script: |
      npm ci
      npm run build:node
    displayName: Build PostScope
    workingDirectory: tools/postscope        # where this repository is checked out

  - script: >
      node tools/postscope/dist-node/cli.js scan "collections/**/*.postman_collection.json"
      --fail-on critical --format junit --output $(Build.ArtifactStagingDirectory)/postscope-junit.xml
    displayName: Scan Postman collections

  - task: PublishTestResults@2
    condition: always()
    inputs:
      testResultsFormat: JUnit
      testResultsFiles: '$(Build.ArtifactStagingDirectory)/postscope-junit.xml'
      testRunTitle: PostScope
```

For SARIF, write `--format sarif --output postscope.sarif` and publish it with the SARIF viewer extension of your organization.

---

## 6. Pre-commit hook

Catch secrets before they reach the repository. With the [pre-commit](https://pre-commit.com) framework:

```yaml
# .pre-commit-config.yaml
repos:
  - repo: local
    hooks:
      - id: postscope
        name: PostScope (Postman collections)
        entry: node tools/postscope/dist-node/cli.js scan --fail-on critical --quiet
        language: system
        files: '\.postman_(collection|environment|globals)\.json$'
        pass_filenames: true
```

Without the framework, a plain git hook works the same way:

```bash
#!/bin/sh
# .git/hooks/pre-commit
files=$(git diff --cached --name-only --diff-filter=ACM | grep -E '\.postman_collection\.json$' || true)
[ -z "$files" ] && exit 0
exec node tools/postscope/dist-node/cli.js scan --fail-on critical --quiet $files
```

Environment and globals files are analyzed together with a collection (`--environment`, `--globals` or `--auto-env`). A hook that is handed only an environment file should run `--auto-env` on the collection next to it instead.

---

## 7. Comparing two versions (pull requests)

`postscope diff` audits an older and a newer version of a collection and reports only what changed: new, resolved and unchanged findings, the score change, requests that were added, removed or edited, and new hosts or auth types. A request that was renamed or moved is still the same request (matched by id, then by method and URL), so its existing findings are not reported as new.

```bash
postscope diff old.postman_collection.json new.postman_collection.json --fail-on-new critical
postscope diff old.json new.json --format markdown --output postscope-diff.md --fail-on-new warning
```

| Option | Purpose |
|---|---|
| `--fail-on-new critical\|warning\|info\|none` | Exit code 1 when a finding at or above this severity is new (default `critical`) |
| `--format text\|json\|markdown` | `markdown` is meant for a pull request comment or job summary; `json` is versioned (`reportVersion`, `kind: "comparison"`) |
| `--output file` | Write the comparison to a file |
| `--config`, `--no-config`, `--disable`, `--severity`, `--packs` | Same rule policy as `scan`, applied to both versions |

Comparison output never contains secret values or URL query strings. Exit codes: `0` passed, `1` new findings, `2` usage or input error (a missing file, not exactly two collections).

On a pull request, compare the base branch with the head:

```yaml
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Compare with the base branch
        run: |
          git show "origin/${{ github.base_ref }}:collections/api.postman_collection.json" > base.postman_collection.json
          node dist-node/cli.js diff base.postman_collection.json collections/api.postman_collection.json \
            --fail-on-new critical --format markdown --output postscope-diff.md
          cat postscope-diff.md >> "$GITHUB_STEP_SUMMARY"
```

---

## 8. Adopting PostScope on an existing project

1. Run once locally: `postscope scan collections --fail-on none` and read the report.
2. Fix what is cheap (secrets first), or accept the rest: `postscope scan collections --write-baseline postscope-baseline.json` records today's findings as a baseline. Commit it.
3. Use `--baseline postscope-baseline.json` in CI. The pipeline now fails only on new findings.
4. Put team rules in `.postscope.json`: disabled rules, severity overrides, score weights, rule packs, and suppressions with a reason and an optional expiry. Review changes to that file like any other security policy change.
5. Refresh the baseline when findings are fixed so they cannot come back unnoticed.

## Environment selection

Every JSON, SARIF, Markdown and HTML report carries an input manifest in its provenance: the collection, environments and globals in order, each with its role, name, sha256 and size, the environment that was applied and how it was chosen (`requested`, `default`, `only` or `none`), and anything unresolved. The manifest digest ignores labels, so the browser and the command line agree for the same files and the same choice. A requested environment that is not among the inputs is never replaced by another one: none is applied, the report lists it as unresolved, and a governed gate refuses the result.

## Environment matrix

`--matrix all` (or `--matrix Staging,Production`) audits the same collection once per environment and reports a row for each: outcome, counts, score and the variables that no input defines, which are labelled unknown and never assumed safe. Rules found in some environments only are listed as differences, so a transport issue that exists only in staging is visible. The worst row decides the overall result; an environment that is named but not among the inputs is reported as unresolved and the run fails. The matrix appears in the text, JSON (`matrix`), Markdown and HTML reports.

## Baseline binding

A baseline written by `--write-baseline` (version 2) records the collection names, the analysis policy digests and the ruleset it was written with. A baseline written for another collection is refused (exit 2), so it cannot hide findings elsewhere. When the effective policy changed (a rule disabled, a severity changed), the baseline is refused until it is replaced on purpose with `--rebase-baseline <file>`, which prints the occurrences it adds and removes by rule. A different ruleset only warns, because findings from new rules then show as new. A legacy version 1 file still works, with a warning and `baseline.binding: "unbound"` in the JSON report.

## Repair plans for repositories

`postscope repair <collection.json>` is a dry run: it prints the exact masked field changes and writes nothing. `--plan plan.json` also writes a nonsecret plan (fix ids, masked changes, the sha256 of the input and the policy digest). Review the plan in a pull request, then apply it with `postscope repair <collection.json> --apply plan.json --output fixed.json`. Applying is refused (exit 1) when the collection or the policy changed since the plan was made, when a fix no longer exists, when conflicting fixes were not resolved, or when the repaired output fails verification. Existing plan and output files are not overwritten without `--force`, and the source file is replaced only with `--in-place --force`.

## Several reports from one scan

`--report <format>=<file>` writes an extra report from the same analysis and can be repeated:

```text
postscope scan collections --report sarif=postscope.sarif --report markdown=summary.md --report junit=junit.xml --report json=postscope.json
```

The scan runs once, so every file describes the same input digest and policy digest, and the exit code is unchanged (0 pass, 1 policy failed, 2 usage error). Without `--format`, nothing else is printed to stdout; with `--format` or `--output` that report is printed or written as before. Two reports to the same file, an unknown format or a file that cannot be written exit 2. `--report` cannot be combined with `--write-baseline` or `--rebase-baseline`.

The GitHub Action uses this to write the SARIF file and the job summary (and optionally `junit-output` and `json-output`) from a single scan instead of scanning twice.

## Changed files and monorepos

`--changed-since <rev>` scans only the collections affected by what changed between a Git revision and the working tree (committed, staged, unstaged and new files):

```text
postscope scan . --changed-since origin/main --include "services/**" --exclude "**/legacy/**" --scope-report scope.json
```

- A collection that changed is scanned. One that did not is skipped, with the reason `unchanged since <rev>`.
- A changed `.postscope.json` scans again the collections it governs; a changed environment scans again the collections that use it (`--environment`, or `--auto-env` siblings).
- A changed shared input (`--deployment-policy`, `--baseline`, `--manifest`, `--config`, an explicit `--environment` or `--globals`) scans every collection, because it can change any result.
- A deleted collection is listed and not scanned, so a reviewer can check that its findings were resolved or accepted on purpose.
- `--include` and `--exclude` are globs relative to the repository root. Everything they leave out is listed.
- When nothing needs scanning the run says so and exits 0. The plan depends only on the change list, so the same change always gives the same decisions in the same order.
- `--scope-report <file>` writes the scanned, skipped, deleted and excluded files with the reason for each and the SHA-256 of every collection file, as an input manifest of the repository.

Git is called read only, with hooks and the filesystem monitor switched off, and the revision is checked before it is used, so a hook or a crafted revision name cannot run code.

## Pull requests from forks

A pull request from a fork must be scanned without giving its code any write access, and its results must be published by a step that never runs its code. Two workflows do this (`examples/ci/github-pr-scan.yml` and `examples/ci/github-pr-comment.yml`):

1. **Untrusted scan** (`pull_request`, `permissions: contents: read`, no secrets). It scans with `profile: external`, so names, hosts and paths are replaced, and uploads the SARIF, JUnit and JSON reports as an artifact. It cannot comment, and a fork has no `security-events` access, so the artifact is how the reports stay available when the SARIF upload is not.
2. **Trusted summary** (`workflow_run`, runs from the default branch, `pull-requests: write`). It checks out only the pinned PostScope release, downloads the artifact, runs `postscope summarize` and posts the result. It never checks out, builds or executes the pull request, never names its ref, and passes the pull request number through an environment variable that is checked to be digits.

`postscope summarize <report.json> [--output file] [--max-findings N]` reads the uploaded JSON report as untrusted data: a fixed set of fields, checked types and sizes (5 MB at most), rules this version knows, every value escaped so a name cannot add a link, image, heading, mention or markup. The summary says it was built from an uploaded report and was not scanned again. A fork cannot reach a write token through a script or a config: a collection or `.postscope.json` is read as data and the scanner never runs scripts, and the scan job holds no token that can write.

Do not use `pull_request_target` to scan a fork's collections, and do not check out the pull request in a job that holds secrets or write permissions.

## Ready-made templates

`examples/ci/` holds minimal templates that each scan once, fail on a new critical finding, keep the reports after a policy failure and keep the exit code: `github-scan.yml`, `github-pr-scan.yml` with `github-pr-comment.yml` (forks), `gitlab-ci.yml`, `azure-pipelines.yml` and `plain.sh` for any other system. Each pins a release tag. `tests/ciTemplates.test.ts` checks that they keep their reports with `always()` or `when: always`, never hide a failure, and runs the shared command against three cases: a clean collection passes, a new critical finding fails with the reports still written, and an approved exception (a reviewed suppression with a reason and an expiry) passes, while an expired one fails again.

Grant each platform the least permission it needs: `contents: read` on GitHub (plus `security-events: write` only for the SARIF upload), a job token without write scope on GitLab, and a read only service connection on Azure DevOps.

## Scheduled retrieval from Postman

`examples/ci/scheduled-fetch.sh` (with `scheduled-fetch.yml` for GitHub Actions and `scheduled-fetch.gitlab-ci.yml` for GitLab) retrieves one collection, checks that the saved file is a current copy of the source, scans it once and publishes only the reports. The schedule belongs to your CI: PostScope does not run anything on its own.

- **Credential scope.** The job needs `POSTMAN_API_KEY` and nothing else. Keep it as a CI secret held by one environment (GitHub) or a masked, protected variable (GitLab), and use a key from a service account that can only read the workspace of that collection. The key is passed through the environment, never in a command, a file or a log.
- **No raw artifact.** The retrieved collection stays in `postscope-source/` on the runner. Only `postscope.sarif`, `postscope-junit.xml` and `postscope-report.html` are uploaded.
- **Failures are red, never green.** A retrieval problem ends the run before the scan, so no report is produced from input that was not retrieved. Exit codes: 10 key refused, 11 collection not found, 12 rate limited, 13 source unavailable, 14 unusable response, 2 usage error; the scan keeps 0 and 1. Exit 12 and 13 are retried (3 attempts, 30 seconds apart, set with `POSTSCOPE_FETCH_ATTEMPTS` and `POSTSCOPE_FETCH_WAIT_SECONDS`) and then fail the job, so a source that stays unreachable is noticed rather than skipped. Retries of unchanged content do not create a new revision.
- **Freshness.** `postscope fetch status` must report a current copy (`POSTSCOPE_MAX_AGE_HOURS`, default 24) before the scan runs.

## Organization policy overlays

A project can build on shared policy files kept in the repository:

```json
{ "extends": ["policy/org.json"] }
```

An overlay has the deployment policy format (`defaults`, `minimums`). The order, weakest first, is deployment
defaults, overlay defaults, project, command line, then every minimum. Minimums only add up: an overlay can require
more than the deployment, never less, and a project cannot weaken either. To see the result and where each setting
comes from:

```bash
postscope policy explain            # add --json for the same data as JSON
```

## Guided setup

`postscope init --platform github` previews a CI job and a `.postscope.json`; add `--write` to create them. Existing
files are kept. Use `--no-code-scanning` for a private repository without GitHub Advanced Security: the job then
keeps HTML and JUnit reports. The same choices are on the `/setup` page of the app. No secret is asked for.

## Large batches

```bash
postscope batch --concurrency 4 --timeout 120 collections -- --fail-on warning
```

Each file is scanned in its own process. A file that runs past the timeout is ended and reported as `timeout` while
the rest continue. Output is printed in input order. Exit code 2 when any file could not be scanned, 1 when a policy
failed, 0 otherwise.
