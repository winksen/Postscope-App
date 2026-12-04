# Reviewing dense evidence

A finding can touch thousands of requests, and the audit records at most 100 evidence entries per finding. The evidence view (`src/components/FindingEvidence.tsx`, `src/lib/evidenceView.ts`) stays responsive and says what it is not showing.

- **Bounded rendering.** The first page shows 12 entries. "Show 25 more" expands in steps; no more than 200 rows are ever rendered for one finding.
- **Explicit gaps.** A polite status line states what is shown, what was cut to keep the page responsive ("export a report to see every one") and, when a finding affects more requests than evidence was recorded for, that the other requests are listed without evidence.
- **Stable anchors.** Every entry has an opaque id (`ev-` plus 8 hex characters, a hash of request id, location and pointer) that does not change when other entries appear or disappear, and does not contain the location text. Opening a page with `#ev-...` reveals the page that contains the entry and scrolls to it; an anchor beyond the render budget is reported as out of reach instead of being ignored.
- **Request context.** Each entry shows the request's method and URL without query string or fragment, because query strings can carry credentials.
- **Wrapping control.** Long previews wrap by default; "Wrap long values" switches to a scrollable single line, which is keyboard focusable.
- **Focus.** The expand button keeps focus while there is more to reveal; when the last entries are shown, focus moves to the evidence heading so it is never lost when the button disappears.
