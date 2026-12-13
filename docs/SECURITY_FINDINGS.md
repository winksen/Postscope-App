# Security finding register

## Release gate

**Independent findings: none, because no independent review has been performed** (`SECURITY_ASSESSMENT.md`). This is not a clean result. The milestone cannot be called complete until a review happens and every critical or high finding it reports is closed here.

## Found by the project's own checks

| Fixed in | Boundary | Finding | Reproduction and regression evidence |
|---|---|---|---|
| 0.6.8 | Audit | A change was acknowledged when its audit entry could not be written | `server.test.ts` |
| 0.6.18 | Parsers | A crafted auth value or auth type crashed parsing, auditing or redaction | `fuzz.test.ts` |
| 0.6.19 | Exports | Direction control characters reached reports people read | `exportCorpus.test.ts` |
| 0.6.21 | Dependencies | Published advisories in `react-router` and `cross-spawn` | `npm run audit:all` |

Severity was not rated by an independent person, so none is claimed.

## Closing a finding

Fix it in a scoped change, add a test that fails without the fix, rerun the tests of its boundary, then add the row with the version. A finding that stays open needs an owner, a reason and a review date.
