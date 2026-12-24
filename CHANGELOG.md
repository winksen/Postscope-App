# Changelog

All notable changes to PostScope are listed here, newest first. Each release is one commit titled `Update V<version>`.
Before V0.1.25 the package version was still `0.0.1`; older entries keep the release numbers used in the commit history. Release tags (`v0.1.25` onward) are annotated tags on the release commit.

## V0.6.52

- The hero illustration shows one of three made-up collections, picked at each page load
- The landing page's primary buttons use the inverted color for more contrast

## V0.6.51

- A new logo, a stethoscope drawn as one request route, replaces the stock icon in the header, sidebar, hero illustration and favicon
- The logo animates while the app loads, and once when a browser tab first opens it

## V0.6.50

- The landing page has a documentation section: install, bug reporting, security and license open below their cards, read from the repository files
- Added a security policy, an install guide, a bug reporting guide and a bug report form

## V0.6.49

- The hero illustration starts with greyed requests and no findings; one scan line reveals each finding as it passes, then the score counts up to its value

## V0.6.48

- Replaced the wavy lines behind the landing page hero with a faint grid of connected request routes

## V0.6.47

- How it works and the privacy block now have colored drawings, matching the check and outcome blocks
- Added faint grey wavy lines behind the landing page hero

## V0.6.46

- The landing page title, a shorter introduction and the buttons now sit beside the example dashboard on wide screens, and the score moves under the requests when the card is narrow
- Redrew the key in the Secrets drawing

## V0.6.45

- The changing line of the title is now the tool with its noun on its own centered line, so there is no gap beside short names and two words no longer overlap
- Added OpenAPI specs to the rotation, and the introduction says a collection can be compared with an OpenAPI 3.x description
- Removed the pause button (the title holds while the pointer is over it and does not move with reduced motion), the label above the title and the caption under the illustration

## V0.6.44

- Each block under What PostScope checks and What you get now has a larger colored drawing that shows what it is about, in place of a small grey icon

## V0.6.43

- Page, panel, inset and control shades are further apart in both themes, so components stand out without outlines
- Removed the border lines around cards, the landing page sections, the sample list, the drop zone and the public header

## V0.6.42

- The tool name in the landing page title now changes between Postman and Bruno, the two collection formats the app opens
- A button pauses the animation; with reduced motion the title names both tools and does not move

## V0.6.41

- Added an illustration to the landing page hero: an example collection being checked, with findings and a score
- Its animation plays once when the page opens and is off when reduced motion is requested
- Fixed the GitHub button having no accessible name on narrow screens

## V0.6.40

- The landing page now says what PostScope is, what it checks, what you get back and how your collection is handled
- It names Postman exports and Bruno folders as the inputs, and OpenAPI 3.x as something to compare against
- Fixed the landing page claiming that collections are never uploaded, which is not true for team deployments that keep copies

## V0.6.39

- Secondary text, borders, fields and secondary buttons are darker in the light theme and lighter in the dark theme
- Cards have a visible edge, so they no longer blend into the page
- Disabled headers, query parameters and tree icons are no longer faded below readable contrast

## V0.6.38

- Fixed keyboard focus being lost when a dialog opened from a table or button was closed
- Fixed the repair result, its verification and its screen reader announcement disappearing right after applying repairs

## V0.6.37

- Fixed an authentication type named like a built-in property (such as `constructor`) corrupting the authentication counts
- Fixed a host that only starts with `iam.amazonaws.com` being classed as AWS IAM
- Security: `repair` without `--force` no longer overwrites a file created while it runs

## V0.6.36

- Security: updated `vite` (development server remote code execution) and `semver` (denial of service), both build tooling
- Vercel builds only `main`, so branches no longer get preview deployments
- Formatted the files that failed the CI formatting check

## V0.6.35

- The web app opens a Bruno collection folder (Choose folder or a folder drop) and runs the same checks. It is read in the browser and never uploaded, and it is refused when the deployment requires every collection to be uploaded (`LOGGING_MODE=on`)
- A folder with Bruno files and Postman exports asks which one to analyze
- The overview names the input format and lists a partial analysis: coverage gaps and parse warnings
- Evidence shows file and line for Bruno findings, marked approximate for body and script findings
- Bruno repairs are individual `.bru` file downloads, and files with the same name carry their folder in the download name
- Sanitized and redacted exports, Save to library and the compare slot are for Postman collections only and say so; report exports work for Bruno
- Refresh keeps Bruno collection files in the session copy but not environments, with a note on restore; the 4.5 MB session limit still applies
- Added Compare with API description for an OpenAPI 3.x file: coverage, declared authentication drift, example checks and base URL binding. Results are displayed only, nothing is stored, and local references to other files are not resolved
- Plain file Postman imports now go through the shared format detector. Valid Postman imports open as before, with two changes: a `.json` file that is not valid JSON next to a valid collection is now refused ("A file could not be read"), and Insomnia, HAR, Swagger and YAML files get the detector's "Not a supported file" message instead of the old file type error
- Fixed Bruno body and script findings being pinned to the authentication line; they now point to the request line, which also changes CLI diagnostics output

## V0.6.34

- The samples page shows the Identity tab for samples that carry identity information

## V0.6.33

- Added a hardened Compose profile (`deploy/compose.prod.yaml`) with a read only root, secret files, limits, backup volume and optional TLS proxy
- The Basic auth password and metrics token can be read from secret files

## V0.6.32

- A second server or maintenance command can no longer write to a data folder that is in use; the lock frees itself when its process ends

## V0.6.31

- Added service objectives and support limits, stating which targets are measured; no pilot data exists and availability is unmeasured

## V0.6.30

- Added delivery health per webhook destination and one logged incident with its recovery for a sustained failure, with paused destinations muted

## V0.6.29

- Added `GET /api/portfolio`: open, overdue and unowned findings and stale or missing scans across the projects a person belongs to, scoped before anything is counted

## V0.6.28

- Added `GET /api/projects/:id/trends`: new and resolved findings, age, accepted risk and coverage from stored CI scans, compared only between scans made the same way

## V0.6.27

- Added `library support-bundle`: a previewable diagnostic bundle with exclusions and no collection content, names, addresses or keys

## V0.6.26

- Added check and overdue delivery gauges to the opt-in metrics, with alert rules and recovery steps in `docs/RUNBOOKS.md`

## V0.6.25

- Added stable error codes to failed API requests, with a request reference in the log and in server and upload size failures
- Security fix: logged errors no longer quote parsed input or recognizable secrets

## V0.6.24

- Added opt-in operational metrics at `GET /api/metrics`, protected by `METRICS_TOKEN`: requests, latency, jobs, delivery queue and storage, with no names or identifiers

## V0.6.23

- Added a security finding register for the project's own fixes and their regression evidence
- No independent findings exist because no independent review has been performed; the milestone gate stays unmet

## V0.6.22

- Added a seeded local assessment target (`npm run assessment:target`) and a reviewer guide with scope, permission matrix and finding format
- Independent review has not been performed; the release gate is recorded as unmet

## V0.6.21

- Security fix: updated `react-router` (denial of service, prototype pollution) and `cross-spawn` (command injection in build tooling)
- Added `npm run audit:all` with owned, expiring exceptions, a runtime bill of materials in CI and workflow actions pinned by commit

## V0.6.20

- Fixed slow requests living up to 30 seconds past their timeout by checking connections every 5 seconds
- Added abuse tests for oversized, slow, malformed and rate limited requests

## V0.6.19

- Security fix: HTML, Markdown, CSV and JUnit reports no longer carry bidirectional control characters from collection names
- Added a hostile collection corpus run through every export with secret canaries

## V0.6.18

- Security fix: a collection with a crafted auth value or an auth type such as `constructor` no longer crashes parsing, auditing or redaction
- Fixed quadratic scanning of long words in scripts and token values
- Added seeded mutation fuzzing for the parsers, rules, repair and report export

## V0.6.17

- Added a catalogue of every API route with its permission, tested against outsiders and every role that lacks it

## V0.6.16

- Added a threat model for the team and integration boundaries, each with an owner, misuse case and test

## V0.6.15

- Added an automated recovery drill for backup, restore, interrupted rotation and corrupt records, with measured times and recovery objectives

## V0.6.14

- Added library check to find corrupt, missing and unreferenced records, with quarantine of damaged files on request

## V0.6.13

- Added project export and two step project deletion with a grace period, operator hold and a receipt that states backup expiry

## V0.6.12

- Added per project retention for CI scans, older versions and webhook deliveries with a dry run that lists exact deletions
- Changed library limits to keep approved versions and the newest version of each collection in a project

## V0.6.11

- Added field encryption for finding notes, exception text, CI scan findings and queued webhook payloads
- Extended library encrypt to rotate database fields in resumable batches

## V0.6.10

- Added hash-chained incremental audit export and offline verification against a retained checkpoint

## V0.6.9

- Added audit events for setup, project creation, ownership, webhook and preference changes, report and evidence exports, retention removals and refused actions

## V0.6.8

- Security fix: a change or a stored collection open is no longer acknowledged when its audit entry cannot be written; the request gets 503
- Added a durable attempt record before every change

## V0.6.7

- Added CI budgets for first result, search, cancellation, repair preview, export and peak memory on three fixed cases
- Fixed formatting in three files that failed the CI format check

## V0.6.6

- Fixed comparison slowing down quadratically when many requests share one method and URL

## V0.6.5

- Limited SARIF results to 8 MB besides the 5000 result cap, with a notice that names how many were left out

## V0.6.4

- Added postscope batch with up to 8 parallel scans, a per file timeout, cancellation and per file results in input order

## V0.6.3

- Removed two full copies of the collection from the policy impact preview, about 18 MB on the long-body benchmark case

## V0.6.2

- Kept long OAuth client, token and repair request lists responsive by rendering 50 rows at a time with a total

## V0.6.1

- Reduced repeated full list searches in request screens and repair planning with shared indexes

## V0.6.0

- Added a stage profiler with cold and warm runs over the benchmark corpus
- Recorded that the audit and report export dominate analysis time on the reference machine

## V0.5.39

- Added the integration pilot protocol and an automated rehearsal of setup, gate and diagnostics
- The pilots with real teams have not been run

## V0.5.38

- Added postscope init and a /setup page that preview a CI job and policy file from platform, folder and gate
- Added an html-output input to the GitHub action for repositories without code scanning

## V0.5.37

- Added a contributor guide for rules and adapters with a sealed starter pack
- Added npm run pack:seal to check a pack draft and print its pin

## V0.5.36

- Added postscope diagnostics with file, line and remediation for Postman, OpenAPI and Bruno input
- Added an editor problem matcher recipe

## V0.5.35

- Added organization policy overlays named in "extends", with minimums that only add up
- Added postscope policy explain, which shows where each setting comes from, as text or JSON
- Security fix: a required minimum severity equal to a rule default is now enforced and never lowers a stronger one

## V0.5.34

- Added rule packs as local files with examples, a minimum version and a digest, pinned in .postscope.json
- Ran project rules and pinned packs in the CLI, stopping before analysis on a tampered or incompatible pack

## V0.5.33

- Added a local rule workbench with positive and negative examples, match locations and per-rule switches
- Ended a preview that runs past 3 seconds so a slow pattern cannot freeze the page
- Fixed a script secret reported twice, once with its Bearer prefix

## V0.5.32

- Added a closed declarative vocabulary for team collection rules
- Rejected unsafe patterns, unknown selectors and unknown actions before use

## V0.5.31

- Validated integration failures, replay and secret handling against controlled fixtures
- Added a delivery worker, safe replay and a recovery runbook

## V0.5.30

- Added notification preferences with quiet periods, deduplication and digests
- Added project webhook routing and Slack and Teams receiver examples

## V0.5.29

- Added previewed GitLab issue publishing on the shared connector contract
- Applied the outbound network policy to self-managed hosts and made retries duplicate-free

## V0.5.28

- Added previewed GitHub issue publishing with a repository allowlist
- Reconciled issues by finding marker without evidence in bodies or local state changes

## V0.5.27

- Added project destination settings, key rotation and pause controls
- Added synthetic connection tests and redacted delivery status for admins

## V0.5.26

- Added HMAC signed webhook delivery with replay protection
- Restricted destinations to allowlisted https hosts with rebinding-safe resolution

## V0.5.25

- Queued integration events transactionally with idempotency keys
- Added backoff, retry caps and inspectable dead-letter states

## V0.5.24

- Added a versioned, closed schema for redacted finding and review events
- Made event ids stable across redelivery and rejected secrets and unsupported versions

## V0.5.23

- Added a scheduled Postman retrieve, scan and publish recipe for GitHub and GitLab
- Gave fetch failures distinct exit codes and tested the recipe without a network

## V0.5.22

- Recorded Postman source id, revision, digest and fetch time
- Flagged stale and locally modified copies without new revisions on retry

## V0.5.21

- Bounded Postman retrieval to approved endpoints and validated redirects
- Added protected key file input and token-free debug output

## V0.5.20

- Added an opt-in CLI fetch for one Postman collection
- Kept offline commands free of network calls and the API key out of outputs

## V0.5.19

- Published input-format coverage and round-trip guarantees
- Added cross-format fixtures and unsupported-file messages

## V0.5.18

- Linked Bruno findings to source lines with masked evidence
- Limited repairs to verified text edits and manual guidance

## V0.5.17

- Preserved Bruno folder and environment precedence
- Kept unresolved runtime secrets unknown

## V0.5.16

- Added a local Bruno collection reader through the adapter contract
- Warned on unsupported Bruno syntax with file and line

## V0.5.15

- Added source-linked contract reports with YAML and JSON locations
- Added a Spectral companion recipe with separate provenance

## V0.5.14

- Compared contract revisions alongside collection revisions
- Kept policy and format differences apart from API changes

## V0.5.13

- Checked OpenAPI examples and requests with bounded schema evaluation
- Disclosed unsupported schema keywords per operation

## V0.5.12

- Compared declared OpenAPI security with collection authentication
- Separated contract mismatch from exploitable vulnerability

## V0.5.11

- Matched collection requests to operations with explicit base URL bindings
- Reported ambiguous, unbound and unmatched requests

## V0.5.10

- Resolved OpenAPI references within explicit input boundaries
- Refused network, traversal and symlink escape references

## V0.5.9

- Added offline OpenAPI JSON and YAML parsing with safe limits
- Rejected executable tags, alias bombs and network references

## V0.5.8

- Defined capabilities and source pointers for format adapters
- Listed unsupported capabilities as analysis gaps

## V0.5.7

- Validated GitHub, GitLab and Azure pipeline templates
- Kept reports after policy failure and passed approved exceptions

## V0.5.6

- Added safe pull request summaries without privileged scan execution
- Kept HTML, JUnit and JSON artifacts available without SARIF upload

## V0.5.5

- Added bounded changed-file scans and repository input manifests
- Rescanned collections when shared policy or environment inputs change

## V0.5.4

- Generated multiple report formats from one analysis
- Removed the second scan from the composite action

## V0.5.3

- Verified the source of CI approval evidence
- Bound trusted results to repository, branch, workflow, policy and signature

## V0.5.2

- Stored idempotent CI scan summaries without uploading collections
- Labelled token-only submissions unverified for approval checks

## V0.5.1

- Added a strict schema for externally produced scan results
- Rejected oversize, unknown, credential bearing and cross-project uploads

## V0.5.0

- Added project-scoped automation credentials
- Stored only token digests with expiry, rotation, revocation and last use

## V0.4.39

- Validated the complete review workflow with pilot tasks
- Added the pilot protocol and an automated workflow rehearsal

## V0.4.38

- Added practical follow-up steps for exposed credentials
- Recorded rotation evidence without storing secrets or closing findings

## V0.4.37

- Added a concise report of risks, decisions and next actions
- Counted accepted risks only while an approved exception applies

## V0.4.36

- Explained uncertain request matches and incomparable scans
- Stopped reordered duplicate requests from inheriting other approvals

## V0.4.35

- Opened exact collection revisions and findings from shared links
- Answered every inaccessible link the same way without leaking metadata

## V0.4.34

- Improved long-body and large-evidence review
- Made hidden and truncated evidence explicit

## V0.4.33

- Made review and repair usable with keyboard and screen readers
- Confirmed discarding repairs and announced repair outcomes

## V0.4.32

- Guided first-time users from import to a reviewed fix
- Kept sample data clearly separate from real imports

## V0.4.31

- Defined rule ownership and evidence-based rule updates
- Warned about incompatible rule changes before baseline adoption

## V0.4.30

- Added optional checks for operationally useful API examples
- Kept the quality pack off by default and worded as export observations

## V0.4.29

- Allowed teams to correct inferred platform and lifecycle context
- Kept declared context visible in the coverage summary as not verified

## V0.4.28

- Added bounded allowlists and applicability settings
- Rejected broad, long or unexpiring patterns during policy validation

## V0.4.27

- Improved static script inspection without executing scripts
- Followed aliases, concatenation and templates built from known literals

## V0.4.26

- Reported unsupported or truncated analysis explicitly
- Added a strict CI option that fails an incomplete analysis with its own reason

## V0.4.25

- Added reviewed positive and negative examples for detector quality
- Reported precision and recall by rule family on the labelled corpus

## V0.4.24

- Explained why each rule fired and how certain the result is
- Marked rules about missing items as low confidence review prompts

## V0.4.23

- Saved repairs as new revisions with a reversible history
- Added undo before save and a repair source reference on revisions

## V0.4.22

- Added reviewable repair plans for repository workflows
- Added a CLI repair dry run and plan apply with input digest checks and overwrite protection

## V0.4.21

- Rechecked repaired output for residual secrets and structural validity
- Classified fixed, remaining, introduced and unverified findings after repair

## V0.4.20

- Protected unsupported collection fields during repair
- Declared where each fix may write and checked structural invariants after repair

## V0.4.19

- Explained conflicting fixes and required ordering
- Required an explicit choice before conflicting repairs can apply

## V0.4.18

- Added a field-level before-and-after repair diff
- Masked literal values and listed needed variables, auth changes and environments

## V0.4.17

- Moved expensive repair preview and validation off the UI thread
- Added versioned cancellable preview jobs so stale previews cannot overwrite a newer plan

## V0.4.16

- Made repair selection and score estimates match affected occurrences
- Let reviewers leave individual requests out of a fix
- Estimated with the active score weights and listed partly fixed findings

## V0.4.15

- Validated exception and approval boundaries end to end
- Added machine readable decision evidence for a project

## V0.4.14

- Bound approvals to an exact input and policy revision
- Recorded immutable review decisions and marked changed approvals stale
- Added a review gate that refuses a stale or withdrawn approval

## V0.4.13

- Showed disabled, skipped, suppressed and unresolved checks beside results
- Marked a result with no findings but gaps as not fully checked in reports and overview

## V0.4.12

- Added policy drafts with a server computed impact summary and sample scan delta
- Required reviewer approval to activate a draft and recorded the review in policy history
- Added rollback to an earlier policy version

## V0.4.11

- Added a reviewable baseline change summary
- Required reviewer approval for project baseline updates and an administrator for blanket regeneration
- Kept CLI baseline files for Git review and refused governed CI runs that accept more findings

## V0.4.10

- Reopened findings when their exception expired
- Evaluated expiry on an explicit UTC clock in the server and the CLI (--now)
- Notified owners and requesters through an in-app notices endpoint
- Required a new review when a covered finding moves to another place

## V0.4.9

- Required authorized review for risk acceptance
- Enforced reviewer role and separation of requester and approver
- Kept the scanner result intact and refused any client-forged accepted-risk status

## V0.4.8

- Added requests for scoped, expiring risk exceptions
- Required an explicit finding scope, a justification and a bounded future expiry
- Kept requested exceptions active in gates until they are approved

## V0.4.7

- Added an attributable history of finding decisions
- Merged scans, status changes, ownership changes and notes into one ordered timeline
- Separated human decisions from automated scan observations

## V0.4.6

- Added sanitized notes and links to existing issue trackers
- Refused markup and script links and redacted credential-shaped text before saving
- Stored only https references without credentials or query strings and attributed every change

## V0.4.5

- Added previewable bulk assignment and status changes
- Rechecked permissions, project and revision for every finding
- Returned partial-failure reasons and a retry list instead of an all-or-nothing result

## V0.4.4

- Added a shared inbox for new, unowned and overdue findings
- Added filters and saved views over owner, status, severity and rule, enforced on the server
- Explained empty and stale views with recovery hints

## V0.4.3

- Mapped collections and request folders to responsible teams
- Added ordered ownership patterns with deterministic precedence and a previewable list of owner changes
- Explained unmatched and ambiguous matches and kept manual assignments untouched

## V0.4.2

- Added accountable owners and due dates for findings
- Validated owners against project membership and kept every reassignment in a history
- Added an assigned-work view and an explicit unassigned state for removed members

## V0.4.1

- Added open, in-progress, accepted-risk and verified-resolved states
- Kept scanner presence separate from human status, only a later scan verifies a resolution
- Reopened the same tracked occurrence when it reappears and recorded every change in a history

## V0.4.0

- Added durable records for individual finding occurrences
- Added versioned workflow ids linked to project, logical collection and revision, public fingerprints unchanged
- Added reconcile and list endpoints for new, recurring, reappeared and resolved occurrences

## V0.3.39

- Validated the first complete secure team workflow
- Added an end-to-end acceptance test covering sign-in, isolation, revisions, policy, environments, backup and restore
- Published the Milestone C acceptance guide and evidence table

## V0.3.38

- Bound baselines to collection identity, analysis policy and ruleset (baseline version 2)
- Refused a baseline from another collection or after a policy change
- Added --rebase-baseline with a readable delta of added and removed occurrences
- Kept legacy baselines readable with an explicit unbound warning

## V0.3.37

- Added a summary of findings across selected environments
- Added --matrix to the CLI with a separate outcome per environment and a bounded run
- Listed rules that appear in only some environments and labelled unknown variables
- Failed the run when any environment fails or a named environment is missing

## V0.3.36

- Added an ordered input manifest (collection, environments, globals) with names, hashes and sizes
- Added --manifest and --use-environment to the CLI, with sha256 pins and exit 2 on a missing or changed file
- Made the applied environment explicit in every report, an unknown name applies none and is listed as unresolved
- Added the applied environment to each side of a comparison

## V0.3.35

- Added a policy editor with validation and preview
- Added project policy publishing with versions, history and audit entries
- Added .postscope.json import and export and a summary of which findings change before adoption

## V0.3.34

- Separated enforced policy results from personal experiments
- Added AUDIT_POLICY_MODE=governed and AUDIT_REQUIRED_RULES so minimums cannot be weakened
- Labelled results changed by local settings as previews and added --require-governed for release gates

## V0.3.33

- Recorded the engine and effective policy behind each result
- Added ruleset digest, policy digest, active packs, input digest and environment names to reports
- Printed a one line scan summary in the CLI and kept environment values out of every report

## V0.3.32

- Added one versioned policy model for browser and CLI
- Defined precedence for deployment minimums, project policy and local preferences
- Migrated unversioned .postscope.json files and failed visibly on unknown or newer settings

## V0.3.31

- Separated liveness from storage readiness
- Added /api/ready with schema, encryption, volume, capacity and audit checks that never reveal paths or keys
- Explained full and read-only volumes when a save fails

## V0.3.30

- Added backup manifests and verified restores
- Added backup, verify and restore commands that never include encryption keys
- Refused damaged manifests, missing files and wrong keys before writing anything

## V0.3.29

- Prevented concurrent edits from silently overwriting each other
- Added revision tokens (ETag and If-Match) to collection names, tags and project membership
- Showed conflicts with the current values and a choice to reload or apply again

## V0.3.28

- Added a project library with search, tags and revision history
- Added tags, a latest-revision view and importer and revision counts to the paged list
- Fixed rename and tag authorization so viewers cannot change collections

## V0.3.27

- Added stable pagination, search and sorting to the library
- Paged with a keyset cursor so inserts and deletions between pages never skip or repeat a record
- Kept the old list during a compatibility period, capped at 500 records and marked as deprecated

## V0.3.26

- Added immutable collection revisions with source information
- Recorded importer, time, source, engine version and environment names with digests, never values
- Kept revision history through renames and separate for every project

## V0.3.25

- Migrated existing library records into a default project safely
- Added a dry run, a hashed backup manifest, a resumable journal and verification of every copy
- Kept ids and encryption unchanged and left the originals in place until they are explicitly finalized

## V0.3.24

- Added a transactional metadata store for team records
- Added a versioned SQLite schema with ordered migrations that refuses a newer schema before any write
- Moved projects and membership into the store and imported the earlier JSON file once

## V0.3.23

- Added tested Keycloak and Entra-compatible team setup recipes
- Documented TLS, callback, groups claim, logout and deprovisioning behavior with a troubleshooting table
- Added a test that validates the recipe settings against the server startup checks

## V0.3.22

- Applied access removal to active sessions
- Ended every session of a person who is removed from a project
- Bounded how long group claims are believed and cleared client state when access is lost

## V0.3.21

- Added a team administration screen for access changes
- Mapped people and identity provider groups to project roles with audit events
- Refused unauthorized changes and removal of the only project administrator

## V0.3.20

- Isolated collections, versions, findings and exports by project
- Stored every project in its own directory and cache so lookups, duplicate checks and retention never cross projects
- Recorded the project in audit entries and tested guessed ids and cross-project references

## V0.3.19

- Enforced viewer, contributor, reviewer and administrator permissions
- Centralized deny-by-default authorization in one documented permission matrix
- Applied the matrix to library list, read, upload and delete and to project details, with role tests that call the API directly

## V0.3.18

- Added projects and explicit membership
- Added organization administrators from configuration and a one-time first-admin claim that cannot be repeated
- Hid projects from people who are not members, with the same answer for real and guessed ids

## V0.3.17

- Added OpenID Connect sign-in for self-hosted teams using the authorization code flow with PKCE, state and nonce
- Added server sessions in secure cookies with CSRF protection, logout and absolute and idle expiry
- Rejected replayed callbacks and issuer, audience, nonce and expiry mismatches

## V0.3.16

- Added stable opaque team identities without requiring accounts for local scans
- Added a resolved actor with bounded group claims and a who-am-I endpoint for team screens
- Added server sessions with absolute and idle expiry and revocation per session or per actor

## V0.3.15

- Made test execution and subprocess handling reliable on supported platforms
- Bounded test concurrency and gave every test and the whole run a time limit that stops a hung subprocess with a clear message
- Kept the Windows environment variables child processes need and skipped only the POSIX permission bit checks on Windows, with the reason in the test

## V0.3.14

- Measured typical latency, slow runs and memory alongside throughput
- Added median, 95th percentile, peak memory and worker result size budgets with their own tolerances
- Disclosed the sample count, hardware and warm state with every measurement

## V0.3.13

- Added representative IAM and hostile-input performance fixtures
- Reported each case with its size, the packs and rules that ran and the time per stage, so a slow case is not averaged away
- Added tests that keep the corpus deterministic and tied to the packs it stands for

## V0.3.12

- Released analysis data when a collection is closed
- Stopped running jobs and workers when a collection is forgotten or the analyzer is left
- Added a heap retention probe test for the analysis cache

## V0.3.11

- Kept rapid imports and environment changes attached to the right result
- Applied only the newest audit after a rule change or an environment choice
- Held the Compare page back until both collections use the same rule settings

## V0.3.10

- Added cancellable analysis with meaningful progress states
- Gave each collection slot its own analysis worker so cancelling one leaves the other untouched
- Stopped a finished older import from clearing the loading state of a newer one

## V0.3.9

- Prevented large imports from blocking the page when workers are unavailable
- Refused collections above 2 MB without a worker, with guidance to use a current browser or the CLI
- Clarified that the analysis timeout applies to the worker only

## V0.3.8

- Applied consistent byte and nesting limits to every import path
- Measured input sizes in UTF-8 bytes instead of characters
- Added a structural item limit that reports what was skipped

## V0.3.7

- Added a redacted deployment diagnostic command
- Added deployment recipes and a checklist for browser only, isolated team and authenticated team setups
- Flagged example passwords, example keys and unsafe settings without printing secrets

## V0.3.6

- Added separate internal and external sharing profiles for every report format
- Added the external profile to the export menu, the CLI and the project config
- Added operator-defined internal identifiers that external reports never contain

## V0.3.5

- Renewed upload consent when the destination or storage policy changes
- Showed forced team logging as an operator policy with its retention
- Exposed the library retention period in the app configuration

## V0.3.4

- Added explicit session retention that stays off until the person turns it on
- Added a visible expiry and a Forget action that remove the stored collection and environment files
- Discarded kept copies that have expired or that predate the expiry

## V0.3.3

- Explained browser memory, session storage and server uploads before import
- Corrected the refresh and upload statements in the README
- Fixed the score celebration being blocked by the content security policy
- Fixed an intermittent report test that compared two timestamps

## V0.3.2

- Restricted identity headers to configured trusted proxy peers
- Rejected repeated, malformed and missing user headers in team storage modes
- Added the TRUSTED_PROXY_PEERS setting and startup checks for it

## V0.3.1

- Rejected incomplete authentication and unsafe team deployment settings
- Added the ALLOW_UNAUTHENTICATED_TEAM_STORAGE override for isolated networks
- Changed the compose default storage mode to off

## V0.3.0

- Updated the server, CLI and CI to supported Node releases
- Fixed a style test that contained the character it forbids
- Fixed a privileged access rule whose sudo pattern never matched

## V0.2.15

- Added IAM sample collections for access management, provisioning and privileged access
- Added an IAM analysis guide
- Updated documentation and mindmaps for the identity features

## V0.2.14

- Added repairs for PKCE, OAuth state and tenant identifiers
- Added repairs that remove captured tokens, assertions and retrieved passwords from saved examples
- Added manual guidance for migrating deprecated OAuth grants

## V0.2.13

- Added an identity section to Markdown, HTML, JSON and SARIF reports
- Added compliance mapping for NIST, ISO 27001 and CIS controls
- Added an access review evidence export of identity inventories

## V0.2.12

- Added an Identity page with detected platforms, OAuth clients, scopes and tokens
- Added the lifecycle coverage matrix and privileged operations views

## V0.2.11

- Added platform profiles for SailPoint, Saviynt, One Identity, Omada, CyberArk, BeyondTrust, Delinea and HashiCorp Vault
- Added cloud IAM profiles for AWS, Microsoft Azure and Google Cloud
- Added detection of legacy governance and vault API versions

## V0.2.10

- Added platform profiles for Okta, Microsoft Entra ID, Auth0, Ping Identity, ForgeRock and Keycloak
- Added checks for hardcoded tenant identifiers and mixed tenant environments
- Added detection of retired identity APIs

## V0.2.9

- Added an inventory of privileged identity operations such as role assignment, policy changes and credential creation
- Added checks for super admin role grants and MFA policy weakening

## V0.2.8

- Added checks for privileged password retrieval captured in saved examples
- Added detection of vault tokens and privileged accounts in collections
- Added checks for credential checkout without check-in and retrieval without a reason

## V0.2.7

- Added detection of governance APIs such as access requests, certifications and separation of duties policies
- Added detection of personal data in saved examples and request bodies
- Added optional personal data scrubbing to sanitized exports

## V0.2.6

- Added a joiner, mover and leaver coverage map per identity platform
- Added checks for missing leaver steps and hard deletes without a disable step

## V0.2.5

- Added SCIM provisioning checks for destructive bulk operations, unbounded queries and privilege changes
- Added an inventory of SCIM operations per target system

## V0.2.4

- Added detection of captured SAML assertions in requests and saved examples
- Added checks for session cookies saved without security flags
- Added a coverage check for token revocation and logout requests

## V0.2.3

- Added inspection of tokens found in collections for unsafe algorithms, long lifetimes and sensitive claims
- Added a masked token inspector to the request details

## V0.2.2

- Added OAuth and OpenID Connect checks for deprecated grants, missing PKCE and unsafe redirects
- Added detection of tokens sent in URLs and over-broad scopes
- Token endpoints over plain HTTP are now reported as critical

## V0.2.1

- Added detection of identity platforms used by a collection
- Added classification of identity endpoints such as token, SCIM, admin and vault calls
- Added OAuth client and scope inventories

## V0.2.0

- Added rule packs so groups of rules can be enabled per team or project
- Added the identity finding category with its own score
- Added compliance references to every rule

## V0.1.45

- Security fixes: cleared build tool advisories by moving to Tailwind CSS 4
- Updated dependencies
- General UI fixes after the styling migration

## V0.1.44

- Added linting and formatting checks
- Hardened CI with Docker build, code scanning and dependency updates
- Added browser smoke tests for the main pages

## V0.1.43

- Faster first load with page-level code splitting
- Smooth scrolling for collections with thousands of requests and findings
- Added performance budgets to CI

## V0.1.42

- Added shareable links to pages, filters and findings within a session
- Accessibility fixes for keyboard navigation, focus and screen readers

## V0.1.41

- Added comparison of two collections or two library versions
- Shows new, resolved and unchanged findings with the score change
- Added a CLI diff command for pull request checks

## V0.1.40

- Security fixes: optional encryption at rest for the team library
- Added an append-only audit log for library saves, opens and removals
- Added support for user identity from a trusted reverse proxy

## V0.1.39

- Added a standalone postscope command that runs without the TypeScript toolchain
- Added a GitHub Action and CI examples for GitLab and Azure DevOps
- Added directory and glob scanning to the CLI
- Reduced the Docker image size by compiling the server

## V0.1.38

- Enhanced SARIF output with line and column locations in the collection file
- Added a versioned JSON report schema
- Added a self-contained HTML report export

## V0.1.37

- Added a project config file for rules, severities and weights
- Added baseline files so CI only fails on new findings
- Added reviewed suppressions with a mandatory reason

## V0.1.36

- Enhanced scoring to account for how many requests each finding affects
- Separated the security score from the hygiene score
- Added configurable score weights for teams

## V0.1.35

- Added detection of variables that are referenced but never defined
- Added detection of collection variables that are never used
- Added a repair to create placeholders for undefined variables

## V0.1.34

- Added support for importing Postman environment and globals files with a collection
- Added detection of secrets stored in environment and globals exports
- Environment values are now used to resolve base URLs for transport checks
- Added environment support to the CLI and sanitized exports

## V0.1.33

- Added detection for more provider token formats including identity platforms and vaults
- Basic authorization headers are now decoded to avoid false positives on variables
- Added a high-entropy literal check for credential positions

## V0.1.32

- Fixed base URL repair merging different hosts into one variable
- Fixed repaired object URLs keeping a stale port
- Fixed sanitized export counts and kept original JSON indentation
- Removed emoji from the Markdown report

## V0.1.31

- Security fixes: client IP is now taken from trusted proxy hops only
- Security fixes: failed sign-in lockouts can no longer be flushed by flooding
- Added an option to hide the version from the public health endpoint

## V0.1.30

- Enhanced script scanning for headers added with pm.request.headers and pm.sendRequest
- Fixed literal Authorization values in script objects not being detected
- Sanitized exports now scrub these script literals

## V0.1.29

- Fixed hardcoded base URL detection when a variable only appears later in the URL
- Fixed environment URL detection matching path segments and missing common environment names
- Fixed requests using API keys, cookies or query credentials being reported as unprotected

## V0.1.28

- Security fix: collection, folder and request descriptions are now scanned and sanitized
- Added support for folder and request level variables and URL path variables
- Saved example requests are now audited, not only sanitized

## V0.1.27

- Fixed secrets being missed in JSON bodies that contain unquoted Postman variables
- Enhanced detection for XML and form-like raw bodies
- Repair and sanitized exports now handle these bodies without breaking the variables

## V0.1.26

- Security fix: disabled headers, query params and form fields are now checked for secrets
- Disabled entries are labelled in finding evidence and in the request explorer
- Repair and sanitized exports now cover disabled entries

## V0.1.25

- Aligned the app, Docker image and CLI version with the release number
- Added a changelog and release tags
- Fixed the CLI reporting the wrong version outside the project folder
- Updated README and architecture docs to match the current app

## V0.1.24

- Added mindmap folder for functional and technical documentation
- Security fixes and server hardening updates
- Enhancements to detection logic processes
- Added Roadmap file for future releases

## V0.1.23

- General UI fixes
- Updated dependencies

## V0.1.22

- Minor enhancement to deployment
- Added possibility to paste collection JSON without uploading

## V0.1.21

- Added configs for Docker deployment
- Added deployment guide, supports offline mode

## V0.1.20

- Added a new page for Hygiene findings
- Updated documentation
- General UI fixes

## V0.1.19

- Adapted visual guidelines file
- Adapted the Security and Repair pages with latest UI improvements
- Removed storing privacy preferences, always default to Incognito

## V0.1.18

- General UI fixes

## V0.1.17

- Added request tree to better explore folder structure
- General UI fixes

## V0.1.16

- General UI fixes

## V0.1.15

- General UI fixes
- Unified scrollbar styling

## V0.1.14

- General UI fixes
- Removed skeleton animation loading

## V0.1.13

- General UI fixes
- Added skeleton loading
- Removed em dashes from the project

## V0.1.12

- General UI fixes
- Added first version of the repair engine

## V0.1.11

- Split the samples page for better UX
- Small UI fixes

## V0.1.10

- Added routing and landing page for the public display
- General UI fixes

## V0.1.9

- Added incognito mode and normal mode to handle storing the collections
- Added history to enable teams to views past requests
- Added deployment modes to force logging ON, OFF or HYBRID

## V0.1.8

- Enhanced sample collections with more requests
- Added request protocol for managing requests other than HTTP
- General UI fixes

## V0.1.7

- General UI fixes
- Added a license
- Updated packages and libraries
- Minor security fixes
- Added initial configurations for search capabilities

## V0.1.6

- Added other sample collections for better preview
- Added new page for Request display

## V0.1.5

- General UI fixes
- Updated app font

## V0.1.4

- Color enhancements
- Switched to Phosphor icons

## V0.1.3

- Multiple UI fixes

## V0.0.2

- Added documentation files
- General UI fixes

## V0.0.1

- Initialized project structure
- Added first pages
