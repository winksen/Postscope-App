# Team review report

A short report for a status meeting, a ticket or an audit: what is still unresolved, who owns it, what was accepted and whether the last approval still applies.

```text
GET /api/projects/:id/team-report?collection=<revision id>&profile=internal|external&format=json|markdown
```

Any member who can list the project's collections may read it. It is read only.

## Contents

- **Summary**: unresolved count and by severity, findings without an owner, overdue findings, accepted risks backed by an approved exception, and exceptions ending within 14 days. Each count is the length of a list in the same document (`unresolved`, `acceptedRisks`, `decisions.exceptionsInForce`), so a reviewer can trace it to an occurrence or a decision by its opaque `workflowId`.
- **Accepted risks**: an occurrence counts as accepted only while an approved exception that has not reached its expiry day covers it. A status without one, a request, a lapsed or revoked exception are reported as unresolved.
- **Decisions**: whether the latest review decision still applies to exactly the current input and policy, with the reasons when it is stale.
- **Freshness**: the revision the stored scan results are from against the newest revision. A report with no stored scan says that nothing can be called resolved.
- **Provenance**: policy version and digest, ruleset digest and content hash.
- **Next actions**: derived from the numbers above, most urgent first.

## What it never contains

No evidence, no value, no request body. The `internal` profile lists request names and locations and the people involved. The `external` profile also drops the collection name, request names, locations, owners (shown as "a person" or "a team"), requesters and approvers, and removes any configured internal identifier from the text.
