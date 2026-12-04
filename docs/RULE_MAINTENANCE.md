# Rule maintenance and regression policy

Detection rules are a contract with the people who baseline, suppress and gate on them. This policy keeps that contract stable and makes each change reviewable.

## Ownership

Every pack has a named maintainer, source references, a review date and a fixture requirement, kept in `PACK_MAINTENANCE` (`src/lib/ruleGovernance.ts`). A maintainer is a team handle, not a person's private contact. Review each pack against its sources at least once a year and update `reviewedOn`; the sources list is where a rule's evidence comes from (standards, vendor documentation, advisories).

## What a new rule needs before it merges

`tests/ruleGovernance.test.ts` enforces this on every run:

1. A definition with a recommendation and tags (compliance references where a framework applies).
2. An explanation with its evidence basis and confidence (`src/lib/ruleExplanations.ts`). A rule about something missing from an export uses the `absence` basis and never claims the service lacks the control.
3. Quality evidence: a test or corpus case that names the rule id, following the pack's fixture requirement. Prefer a positive and a negative case in `tests/corpus/cases.ts` so precision and recall move with the rule.
4. A snapshot entry with a note: `npm run rules:snapshot -- --note "why, with the evidence"`.

## What stays stable

Rule ids and titles are stable. The rule contract is the id, title, severity and pack of every rule, committed in `tests/ruleContract.snapshot.json`. The test fails when the rules and the snapshot disagree, so none of these can change silently:

- **Removed rule:** not allowed. Disable or supersede it, keep the id.
- **Retitled rule, changed severity, moved pack:** allowed with a note; the snapshot records the version, what changed and why under `changes`.
- **New rule:** recorded with the version it arrived in and a note.

## Change notes

The note passed to `rules:snapshot` is stored next to the rule, and each release lists rule changes in the CHANGELOG entry. Severity increases deserve extra care: they can turn a passing CI gate red.

## Baselines

A baseline records the rule contract at the time it was written. When the ruleset has changed since, `postscope --baseline` warns before the baseline is adopted and names the incompatible changes (removed, retitled, re-severitied or moved rules), for example `MISSING_AUTH severity warning to critical`. New rules are not incompatible: their findings simply show up as new. After reviewing, run `--rebase-baseline` to write a fresh baseline that records the new contract. A baseline written before V0.4.31 has no recorded contract and gets the generic ruleset warning.
