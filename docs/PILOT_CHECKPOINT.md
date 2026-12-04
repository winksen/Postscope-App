# Team workflow pilot checkpoint

The checkpoint that closes milestone D. It has two parts: an automated rehearsal that runs in CI, and a small moderated pilot with people. Only the first has been run; the second is a protocol and an empty results sheet. No participant result is recorded in this repository until a pilot has happened.

## Automated rehearsal

`tests/pilotWorkflow.test.ts` runs the pilot tasks against the real request handler, in the order a team does them: import and scan, assign an owner and due date, request an exception and have another person approve it, rescan a newer revision, then open the shared review link and read the team report as a teammate and as a stranger. It checks that nothing is accepted before approval, that a finding a rescan no longer sees is not listed, that every report count traces to a listed occurrence, and that a stranger learns nothing. Repair runs in the browser and is covered by `tests/accessibilityJourneys.test.ts` and `e2e/a11y.spec.ts`.

## Moderated pilot

**Participants.** Five people who represent the roles: two contributors, one reviewer, one administrator and one read only stakeholder. Each gives informed consent before the session, and may stop at any time.

**Tasks** (each with a stated end condition, no hints given):

1. Import a provided sample collection and say which finding to fix first.
2. Assign a finding to a teammate with a due date.
3. Request an exception for a finding and, as a different person, approve it.
4. Repair a finding, scan again and confirm it is gone.
5. Open a shared review link as a teammate and find the team report.

**Records.** For each task: completed without help (yes or no), time, number of wrong turns and one line of friction in the participant's words. Nothing else is captured: no screen recording of collection content, no raw collection, no value from a finding. Use the sample collections only, so no real credential is ever on screen.

**Bar.** At least four of five participants complete the core tasks without help. Every failure and every friction point becomes a scoped issue (one problem, one affected task, one acceptance check) before milestone D closes.

## Results sheet (empty until the pilot is run)

| Participant role | Task 1 | Task 2 | Task 3 | Task 4 | Task 5 | Friction (one line each) |
|---|---|---|---|---|---|---|
| Contributor | | | | | | |
| Contributor | | | | | | |
| Reviewer | | | | | | |
| Administrator | | | | | | |
| Stakeholder | | | | | | |

## Known limits before the pilot

- The review link needs a signed-in session behind the team proxy; outside it the page asks the person to sign in.
- Rotation records document a rotation but cannot prove one (see `SECRET_ROTATION.md`).
- Request pairing in comparisons needs a person to map duplicate method and URL groups (see `COMPARISON.md`).
