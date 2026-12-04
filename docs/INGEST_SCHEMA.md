# Scan ingestion document

What a CI job sends to report a scan (`docs/schemas/postscope-ingest.v1.schema.json`). It is smaller than the full report on purpose: identifiers, counts, digests and finding coordinates, and never evidence, a value or any collection content.

## Rules

- **Size and syntax**: at most 1,000,000 bytes and valid JSON. An oversize body is refused (`413`) before it is read in full; anything else invalid is refused with `422` and a list of problems (at most 20).
- **Version**: `schema` is `postscope-scan-ingest` and `version` is `1`. Another version is refused; a full report, a SARIF file or a collection gets a message that says so.
- **Strict fields**: every object lists the fields it allows and an unknown field rejects the document. Field names that can carry content or a credential (`evidence`, `preview`, `value`, `password`, `token`, `authorization`, `headers`, `body`, `rawJson`, and similar) are refused everywhere, as are `__proto__`, `constructor` and `prototype`.
- **Text**: names, references and locations are short, free of markup, quotes and control characters, and are refused if they match a known credential pattern, so the text is safe to show in a page or a report.
- **Identifiers and enums**: `project` is `prj_` and 16 hex characters, `commit` is 40 hex, fingerprints and the collection hash are 64 hex, `ruleId` must be a rule this server knows, severity is `critical`, `warning` or `info`, scores are whole numbers from 0 to 100, at most 5000 findings and no fingerprint twice.
- **Project scope**: the optional `project` must equal the project of the token. A document that names another project, existing or not, gets the same refusal, so a token cannot be used to probe project ids.

## Validation endpoint

`POST /api/ingest/validate` with a service token checks a document and stores nothing. It answers `200 { ok, findings, analysis, project }` or `422 { ok: false, problems }`. Storing a validated document, with its trust label, is the next release.

## Storing a scan

`POST /api/ingest/scans` with a service token and an `Idempotency-Key` header (8 to 100 letters, digits, dots, dashes, colons or underscores) validates the document as above and stores a summary: the run, the collection name, hash and counts, the engine, the policy digest, the score and the finding coordinates. No collection content and no evidence is stored.

- **One scan per run**: the same key with the same document returns the scan stored first (`200`, `duplicate: true`). The same key with a different document is `409` and stores nothing. A new key is a new scan (`201`).
- **Trust is not chosen by the sender**: every scan sent with an ordinary token is labelled `unverified`, with the reason. A document that carries a `trust` field is rejected as an unknown field. An unverified scan cannot satisfy a trusted approval requirement (`satisfiesTrustedGate`). See `CI_TRUST.md` for how a result becomes verified.
- **Reading**: `GET /api/projects/:id/ci-scans` lists the newest 50 summaries for project members. A project keeps its latest 500 scans.

The metadata schema is now version 18 (the `ci_scans` table).

The optional `run.workflow` names the workflow that produced the result.
