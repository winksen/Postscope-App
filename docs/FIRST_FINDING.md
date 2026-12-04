# Guided first finding

When a built-in sample is open, a dismissible panel walks a new user from import to a reviewed fix. It appears above the page content and is labelled "Sample data".

1. **Know what happened to the file.** The sample was loaded from this site and analyzed in the browser; nothing was uploaded. Completed on its own.
2. **Open a finding and read its evidence.** Completed when a finding is opened on the Security page. Evidence is masked.
3. **Do the part that cannot be automated.** Redaction removes a secret from the file; it does not revoke it. The step is completed only by an explicit "I rotated or revoked the credential" confirmation, never by downloading a repaired copy.
4. **Download the repaired copy.** Completed when the repaired collection is downloaded from the Repair page.

Rules the implementation keeps (`src/lib/walkthrough.ts`):

- The panel exists only while a sample is open. Loading a sample sets a session marker; importing a real file, or choosing "analyze another", clears it, so sample and real data are never mixed up.
- Events outside a sample session are ignored, so real work never advances the tour.
- Progress and dismissal are stored in the browser only (`postscope.walkthrough`); the sample marker lives in session storage. Nothing is sent anywhere.
- Dismissing is permanent for the browser until `restartWalkthrough()` is called.
- The panel announces progress politely ("3 of 4 steps done") and marks the current step with `aria-current="step"`.
