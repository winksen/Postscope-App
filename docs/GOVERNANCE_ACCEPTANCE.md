# Governance acceptance (V0.4.15)

The remediation and approval workflow of Milestone D2, checked end to end by `tests/governanceAcceptance.test.ts` against a real request handler. A person can follow the same steps by hand.

| Step | Expected result |
|---|---|
| A contributor, reviewer or administrator tries to set a finding the scan still finds to `verified_resolved` | Refused. Only a scan that stops finding it closes it |
| Any role tries to set `accepted_risk` through the status or bulk endpoint | Refused. Risk is accepted only by an approved exception |
| The requester approves their own exception | Refused (separation of duties); a viewer cannot approve either |
| An exception is requested and not yet approved | Nothing is accepted; the occurrence stays in `unacceptedCritical` |
| A reviewer approves it | Only the named occurrences are accepted; the others stay unaccepted |
| The exception is revoked, or its expiry passes on the explicit clock | The occurrence returns to open and is listed as unaccepted again |
| A scan stops finding an occurrence, then finds it again | It closes, then reopens under the same workflow id and is listed as unaccepted |
| A member is removed | They can no longer see the project, request exceptions or read evidence |
| A collection is revised after a review approval | The approval is stale and the review gate refuses it |

## Decision evidence

`GET /api/projects/<id>/evidence` (any project member) returns one JSON document, `postscope-decision-evidence` version 1: exception requests with requester, decider, expiry and reason; baseline and policy proposals with their deciders; policy versions with the reviewer; review decisions with their snapshot digests; and `unacceptedCritical`, the critical occurrences the latest scan still finds that no approved exception covers. It holds identifiers, rule ids, people, times and reasons, never finding evidence or secrets.
