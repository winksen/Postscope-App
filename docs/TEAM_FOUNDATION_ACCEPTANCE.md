# Team foundation acceptance (Milestone C)

This is the first complete secure team workflow. An operator can follow it on a fresh deployment, and `tests/teamAcceptance.test.ts` runs the same steps on every `npm test`. Pilots of the workflow features start only when every step below passes.

## Steps

1. **Sign-in.** Put PostScope behind the identity proxy (see DEPLOYMENT.md). A request without an identity header is refused. Name an administrator in `TEAM_ADMINS`.
2. **Projects and roles.** The administrator creates two projects and adds a contributor and a viewer to the first, and a contributor to the second (`PUT /api/projects/:id/members`).
3. **Two revisions.** A contributor saves a collection twice under the same collection id. The history lists revisions 1 and 2 with who saved each.
4. **Project isolation.** A member of the second project, and a stranger, get 404 for everything in the first project. The viewer cannot save (403).
5. **Policy.** Only the administrator publishes the project policy (`PUT /api/projects/:id/policy` with `If-Match`). Members read it. A second author working from the old version gets a 409 conflict.
6. **Enforcement.** In CI run `postscope scan <collection> --deployment-policy <file> --require-governed`. The governed CI run passes. The same scan on a laptop is refused as not trusted. Local flags cannot turn off a required rule.
7. **Environment selection.** Pass the environment with `-e <file> --use-environment <name>` or a `--manifest` file. A name that is not among the inputs applies no environment, is printed as `Unresolved input`, and fails the governed gate. Use `--matrix all` to see every environment with its own outcome.
8. **Backup and restore.** `npm run library:backup -- --out <dir>` then `library:verify` and `library:restore` into a new folder. The restored counts match, the keys are never in the backup, and a restore into an existing folder is refused.

## Evidence for the C milestone

| Area | Release | Covered by |
|---|---|---|
| Project library, concurrency | V0.3.28, V0.3.29 | libraryPaging, revisions and library e2e tests |
| Backup, restore, readiness | V0.3.30, V0.3.31 | backup.test.ts, readiness.test.ts |
| Layered policy, provenance | V0.3.32 to V0.3.34 | policy.test.ts, provenance.test.ts |
| Project policy | V0.3.35 | projectPolicy.test.ts |
| Environment manifest, matrix | V0.3.36, V0.3.37 | inputManifest.test.ts, environmentMatrix.test.ts |
| Baseline binding | V0.3.38 | cli.test.ts |
| End to end | V0.3.39 | teamAcceptance.test.ts |
