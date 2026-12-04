# Detection quality corpus

`tests/corpus/cases.ts` holds a reviewed set of small synthetic collections with expected outcomes: rules that should report (positives) and rules that should stay quiet, each negative with its rationale. Cases cover the input locations (header, query, body, URL, auth block, script, collection variable, saved response, structure, workflow) and the identity platforms the packs target (Okta, Entra, Keycloak, Auth0, SCIM, Vault).

Run it with `npm run corpus`. It prints true positives, false positives, false negatives, precision and recall for each rule family (`core/secrets`, `core/auth`, `iam-am` and so on) and lists every disagreement. `npm test` runs the same file and fails when corpus precision drops below 0.90 or recall below 0.80.

## What the numbers mean

- The corpus is synthetic and hand labelled. Values are built at runtime from the fake sentinels in `tests/fixtures.ts`; hosts use reserved example domains; no real credential or customer data is included.
- Expectations are written from what a reviewer would say about the example, not from what the detector does today. A case the detector gets wrong stays in the corpus and counts against it (the pagination token case is one).
- The figures describe this corpus only. They are not a detection rate for any population of real collections, and must not be quoted as one.
- Implementation fixtures (`tests/fixtures.ts` and the per-rule tests) check that code paths work; the corpus checks that the answer is right. Keep the two apart: do not add a case here only because a rule needs a test.

## Adding a case

Add an object to `CORPUS` with a unique `id`, a `location`, a `platform`, a builder, and either `expect` (rules that must report) or `forbid` plus a `rationale` (why the shape is not a finding). Never paste a real value.

## Script analysis limits

Scripts are read as text and never executed. `src/lib/scriptConstants.ts` follows `const`, `let` and `var` bindings built from string literals, template literals and other resolved bindings, so a secret behind an alias, a concatenation or a computed key is still reported (the finding points at the literal that holds the secret, and redaction removes that literal). The provider-pattern scan remains as a fallback.

Not followed, and therefore never reported from a resolved value: function calls, property reads (`pm.environment.get(...)`, `pm.response.json()`), loops and conditionals, names declared more than once or assigned again, escape sequences, `eval` and dynamic `require`. Scripts over 200,000 characters skip propagation, at most 300 bindings are read per script, and an expression is limited to 24 terms. Scripts that use dynamic constructs are listed as a partial analysis in the coverage summary.

## Allowlists

A project can say "this host, path or placeholder is expected for this rule" in `.postscope.json` (and the project policy record) without disabling the rule:

```json
{
  "policyVersion": 1,
  "allowlists": [
    { "ruleId": "INSECURE_HTTP", "kind": "host", "pattern": "dev.example.com", "scope": "Internal/*", "reason": "Internal dev box on a private network", "expires": "2027-03-01" }
  ]
}
```

- `kind` is `host` (matched without port, case-insensitive), `path` (matched without query string) or `placeholder` (matched against a whole header, auth or query value).
- `pattern` is a glob with `*` only. It is matched by a linear scan, never compiled to a regular expression, so a policy cannot cause unbounded matching work. At most 120 characters, at least 4 characters besides `*`, at most 50 entries.
- `reason` (10 characters or more) and `expires` (a date at most 366 days away) are required. An expired entry stops applying and is reported as `SUPPRESSION_EXPIRED`.
- `scope` limits an entry to requests whose id matches a glob such as `Users/*`.
- Matching occurrences are hidden like suppressions: listed as suppressed with source `allowlist`, never scored. Only the project layer carries allowlists, and they are part of the policy digest.

## Identity context overrides

When an export cannot show the whole lifecycle, a policy author can declare the missing context in `.postscope.json` (or the project policy) under `identityContext`:

```json
{
  "policyVersion": 1,
  "identityContext": {
    "platforms": [{ "host": "idp.corp.example.com", "platform": "okta", "reason": "Our Okta tenant behind a custom domain" }],
    "workflows": [{ "handledElsewhere": ["disable"], "where": "Leaver collection", "reason": "Leavers run from a separate scheduled collection", "platform": "okta", "expires": "2027-06-30" }]
  }
}
```

- `platforms` assigns a platform to requests whose host (or `{{hostVariable}}`) matches a glob and that the fingerprints could not place. The declaration is added to the detected signals and labelled `declared by policy`; nothing detected is removed.
- `workflows` states that a control (`disable` or `revoke`) runs in another collection or workflow. `JML_LEAVER_NOT_COVERED`, `LEAVER_DELETE_WITHOUT_DISABLE`, `LEAVER_SESSION_NOT_REVOKED` and `TOKEN_REVOCATION_NOT_COVERED` are not raised for that control, so a legitimate split lifecycle is not reported as a complete missing-control claim.
- A declared control is never treated as verified: every one appears in the coverage summary as `declared context: ... not verified from this export`, and that makes the analysis partial.
- Declarations need a reason (10 to 200 characters) and the place that provides the control; at most 20 of each. They change only the four rules above and the platform attribution. Literal secret checks, transport checks and every other rule are untouched.

## API quality pack

The optional `quality` pack checks conventions that make a collection useful, not security: thin descriptions, saved error examples, pagination parameters on list requests, idempotency headers on create requests, and version metadata. All five rules are info severity in the hygiene category.

- It never runs under `auto`, not even when identity signals exist. Switch it on with `--packs quality`, `"rulePacks": {"enabled": ["quality"]}` or the rules dialog.
- Applicability: error examples are only expected when the collection saves examples at all; list and idempotency checks skip token, login, search, health and similar endpoints.
- Wording describes the export, never the service. A missing example is "not shown in the export"; none of the rules claims that the API lacks pagination, idempotency, versioning or error handling. They are explained with an `absence` basis and low confidence.
- A quality finding never hides or replaces a security finding.
