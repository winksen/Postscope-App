# Accessible triage and repair journeys

What the review and repair journeys guarantee for keyboard and screen reader users, and how it is checked.

## Behavior

- **Dialogs** (finding detail, search, rules, library, request analysis) have a title and a description, trap focus while open, close with Escape and return focus to the control that opened them.
- **Destructive actions ask first.** "Reset repairs" opens a confirmation (`ConfirmDialog`, an alert dialog) that starts on Cancel, so Enter never confirms by accident. Removing a saved collection is confirmed too.
- **Status is announced.** The Repair page has a polite live region (`data-testid="repair-announcement"`) that speaks the outcome of apply, undo, reset and download, such as "Applied 4 fix groups. Score is now 82 out of 100."
- **Every page has an h1**, including Identity.
- **Icon-only buttons have an `aria-label`.**
- The guided first finding panel announces progress politely and marks the current step with `aria-current="step"`.

## Checks

| Check | Where | Runs |
|---|---|---|
| Dialog titles and descriptions, destructive confirmations, live region, headings, icon-only button names | `tests/accessibilityJourneys.test.ts` | `npm test` |
| axe: no serious or critical violations on every page, the identity page, the finding dialog and the discard confirmation | `e2e/a11y.spec.ts` | `npm run test:e2e` |
| Keyboard-only triage and repair: open a finding, Escape returns focus, apply, discard confirmation starts on Cancel and returns focus | `e2e/a11y.spec.ts` | `npm run test:e2e` |

Manual screen reader passes are part of the accessibility gate in the roadmap (V0.7.9 and V0.7.15); automated checks do not replace them.
