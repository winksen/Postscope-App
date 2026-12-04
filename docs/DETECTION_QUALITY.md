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
