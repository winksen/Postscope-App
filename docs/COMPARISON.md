# Comparing two scans

`compareCollections` (`src/lib/compare.ts`) answers "what changed between these two versions" without letting a doubtful match carry findings or approvals across.

## Pairing requests

1. Requests with the same id are paired.
2. Remaining requests are paired by method and normalized URL, but only when exactly one request on each side has that method and URL.
3. A method and URL shared by several requests is **ambiguous**. Nothing in the group is paired by position: the requests show as removed and added, and the group is listed under `ambiguous`. Pairing by position would let a reordered duplicate inherit another request's findings, owner or approval.
4. A person resolves a group with a **mapping** (older request id to newer request id). The Compare page shows one choice per older request; the CLI and API take `options.mapping`. Mapped pairs are reported with `matchedBy: "mapping"`. A mapping to a request that is not in the group pairs nothing.

## Comparability

When both sides carry scan provenance, `comparability` says whether the two scans were made the same way: `policyChanged`, `rulesetChanged`, `environmentsChanged`, `inputChanged`, plus plain-language notes. A finding that appears or disappears because the policy changed is reported with that explanation, and when the collection file is identical the note says every difference in findings comes from the policy or the rules. Without provenance on either side, `comparability` is `null` (unknown), never "same".

The text and Markdown reports include the notes and the ambiguous groups; the JSON report carries both fields.
