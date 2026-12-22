# Multi-format support, web app first

Date: 2026-12-21. Status: draft for review.

## Intent

PostScope should help teams whatever API client they use, not only Postman. Most users reach PostScope through the web app, so the web app comes first. The analysis engine already reads Bruno (`.bru`) collections and OpenAPI 3.0/3.1 descriptions (`src/lib/bruno/`, `src/lib/openapi/`, `docs/ADAPTERS.md`, `docs/COMPATIBILITY.md`), but only `postscope diagnostics` uses them. The web app, `postscope scan` and the GitHub Action accept Postman only. This work first exposes what exists, then adds the formats people actually export today.

## Goals

1. The web app opens a Bruno collection folder and an OpenAPI description, with the same results, evidence and honesty about gaps that the engine already gives.
2. New formats, in this order: Bruno OpenCollection YAML, Insomnia (v5 YAML and v4 JSON), HAR captures, `.http`/`.rest` files with their environment files, Swagger 2.
3. CI parity last: `scan` and the GitHub Action read every supported format.

## Non-goals

- Running requests, scripts or tests from any format. Analysis stays static.
- Resolving secret providers (Bruno `vars:secret`, Insomnia vaults, private env files). Their values are unknown and never fetched.
- Hoppscotch, Thunder Client and Postman v1. They keep the existing "export it as ..." message.
- Converting between formats as a user feature (for example "export my Insomnia file as Postman").

## Anti-goals (failure even if it works)

- A format that reads less than Postman producing a clean result that looks fully checked. Every gap must show, as `adapterGaps` does today.
- Findings that point into a derived Postman document instead of the user's own file and line.
- The Postman repair engine writing back a non-Postman file.
- Any new path where collection or environment content leaves the browser without the consent that applies to Postman today (`LOGGING_MODE`, upload consent).

## Constraints

- Client-side analysis in a Web Worker (`src/workers/analysis.worker.ts`) stays the model. New parsers must be pure TypeScript with no Node APIs, so they run in the browser, the worker, the CLI and the server.
- Every adapter follows the contract in `src/lib/formatAdapter.ts`: `detect` never throws, `parse` throws a clear `Error`, every capability that is not `full` has a note. `docs/COMPATIBILITY.md` is generated from the adapters and its test must keep passing.
- The input limits in `src/lib/inputLimits.ts` and the safe YAML rules in `src/lib/openapi/parse.ts` (core schema, no custom tags, alias-bomb limits, duplicate keys are errors) apply to every new YAML format.
- Postman results, findings, fingerprints and baselines must not change. The existing fixtures prove it.
- The cross-format corpus (`tests/fixtures/corpus/`) grows with each format: the same billing collection gives the same secret findings in every format that can express them.

## Approaches considered

1. **Expose what exists, then add formats (chosen).** Phase 1 puts Bruno and OpenAPI in the web app, Phase 2 adds formats, Phase 3 brings CI to parity. Users get value immediately from work already done, and each new adapter lands in a web app that can already show it.
2. **Adapters first.** More formats sooner, but invisible to most users until the web app is wired, and the web wiring would then be designed around many formats at once.
3. **Convert everything to Postman JSON and reuse the whole pipeline.** Fastest, but evidence would point into a converted file and fixes could not reach the user's file. It undoes the Bruno source-map and repair design.

The user chose the web app as the priority, which settles the order within approach 1.

## Design

### Phase 1: the web app reads what the engine reads

**1.1 Import.** `DropZone.tsx` and the import logic in `AnalyzeApp.tsx` (around line 570) accept files and folders.
- A "Choose folder" button (`<input type="file" webkitdirectory>`) and folder drag and drop (`DataTransferItem.webkitGetAsEntry`, walking directory entries).
- `detectFile` and `detectFolder` (`src/lib/formatDetect.ts`) replace `isCollectionJson` as the single decision point. Unsupported formats show their existing message as the import error.
- A new browser folder reader, `src/lib/bruno/browserReader.ts`, produces `BrunoInputFile[]` with the same rules as `server/brunoReader.ts`: only `.bru` and `bruno.json`, `node_modules` and `.git` skipped, at most 2,000 files, 2 MB per file and 20 MB in total (`BRUNO_READ_LIMITS`, moved to a shared module). Symbolic links are not visible to the browser API, so that rule does not apply. Files not read are listed as notes, as on the server.
- Accepted file extensions widen to include `.yaml`, `.yml` and (in Phase 2) `.har`, `.http`, `.rest`.

**1.2 A loaded input is no longer one JSON string.** Today the app keeps `rawJson` and `environmentTexts`. It keeps a discriminated input instead:

```ts
type LoadedInput =
  | { format: 'postman'; rawJson: string; environments: string[] }
  | { format: 'bruno'; files: BrunoInputFile[]; environment?: string }
  // Phase 2 adds one variant per format
```

The worker receives the `LoadedInput`, runs the matching adapter and the existing analysis on `parsed`, and returns the result plus the adapter info and source map. Pages that only read `parsed` and `findings` (dashboard, requests, security, hygiene, score) need no change. Code that reads `rawJson` (24 uses in `AnalyzeApp.tsx`, 12 in `RepairPage.tsx`, 6 in `SamplesApp.tsx`, the library modal and the drop zone) is gated on `format === 'postman'` or given a format-aware path, as listed below.

**1.3 Showing coverage.** The results header names the format ("Bruno collection") and, when the adapter has gaps, a "Partial analysis" line that expands to the `adapterGaps` list and the parse warnings with file and line. A clean result with gaps reads "No findings in what was analyzed", never "Clean". This uses the existing `partial` / `clean_with_gaps` statuses.

**1.4 Evidence.** For Bruno, each finding shows `file:line` from `locateFindings` (`src/lib/bruno/evidence.ts`) with the masked preview. The Postman JSON pointer view stays for Postman.

**1.5 Repair.** The repair page checks `canUsePostmanRepair`. For Bruno it lists:
- the verified single-line edits from `applyBrunoEdit` (header or auth value becomes `{{variable}}`), delivered as a download of each changed `.bru` file, or a zip of all of them, because a browser cannot write into the chosen folder;
- manual guidance for every other location.
The sanitized-copy download stays Postman-only in Phase 1.

**1.6 Library and session storage.** Phase 1 is local-only for non-Postman formats (user decision). The browser session copy stores a `LoadedInput` instead of a raw string (see "Calls made" for what a Bruno copy keeps). The team library and every server path stay Postman-only: no server, storage, encryption, integrity or migration code changes in Phase 1.
- "Save to history" is hidden for a Bruno input, with the reason "Bruno collections are analyzed in your browser only for now".
- With `LOGGING_MODE=on` (every import must be uploaded), a Bruno import is refused before analysis, with a message that this deployment requires uploads and Bruno collections cannot be uploaded yet. Analyzing it without uploading would break the operator's rule.
- With `off` and `hybrid`, Bruno analysis works and nothing is sent.
- `dataHandling.ts` and the import screen's data-handling text state this.
- Library support for non-Postman formats moves to Phase 3, where the server reads the new formats for CI anyway.

**1.7 OpenAPI.** OpenAPI is a contract, not a collection. On the dashboard, an optional "Compare with API description" control accepts an OpenAPI file and shows the operation coverage (`matchOperations`), declared authentication drift (`compareAuthDrift`) and example checks for the loaded collection, in any format. Base URL variables are bound by the user in that panel, as `matchOperations` requires. Local `$ref`s across files are not resolved in the browser in Phase 1, and they are listed as diagnostics. Dropping an OpenAPI file alone on the import screen explains that it is compared with a collection and offers that flow.

### Phase 2: new formats

Each is a `FormatAdapter`, registered with `registerAdapter`, with its own row in `COMPATIBILITY.md`, a source map to file and line, corpus fixtures and a `LoadedInput` variant. Order and scope:

1. **Bruno OpenCollection YAML** (Bruno's default since v3.1; `.bru` support ends January 2028). A folder with `opencollection.yml` and request `.yml` files. It reuses the Bruno collection model (precedence, environments, secrets by name) with a YAML front end. Repair: same single-value edit, YAML-aware, verified the same way.
2. **Insomnia.** v5 YAML (`type` starts with `collection.insomnia.rest/5`, `collection` is an array) and v4 JSON (`_type: export`, `resources`). Requests, folders, headers, auth, bodies, environments (base and sub-environments), and scripts kept as text. Vault and secret environment values are unknown. Repair: manual guidance only at first.
3. **HAR capture.** Each entry becomes a request: method, URL, request headers, cookies, query and post data, plus response headers and `Set-Cookie`. HAR files hold live session tokens and cookies (the 2023 Okta support breach), so the findings explain that the file itself is the risk. Repair: a sanitized HAR download that masks cookies, authorization headers, tokens in query strings and bodies, and JWTs, reusing `src/lib/redaction.ts` patterns. Large captures are bounded by the existing input limits.
4. **`.http` / `.rest` files** (VS Code REST Client, JetBrains, Visual Studio). Read from a folder: requests separated by `###`, `@name = value` file variables, and `http-client.env.json` plus `http-client.private.env.json` / `http-client.env.json.user`. A private env file present in the chosen folder is a finding, because it is meant to stay out of version control. Response handler scripts are kept as text.
5. **Swagger 2.0** read as a contract, normalized into the same structure as OpenAPI 3 (`normalizeOpenApi`), so the compare panel works with it.

### Phase 3: CI parity

`postscope scan` routes each input through `detectFile` / `detectFolder` and the adapters. Folder search finds every supported format (`*.postman_collection.json`, Bruno roots, Insomnia exports, `.har`, `.http` folders). Today's suffix rule in `cli/inputs.ts` stays the default so existing pipelines see the same inputs, and a `--formats` option widens it. `action.yml` gains the same option. `cli/changeScope.ts` learns the new file patterns for changed-files mode. SARIF locations use each adapter's source map.

The team library then accepts non-Postman records: a `format` field (default `postman`, so existing records are not migrated), the bundle stored alongside the existing encryption and integrity handling, server-side redaction per format, and policy drafts, revisions and the portfolio running the matching adapter on the server. Environment files of any format are never stored, as for Postman. `LOGGING_MODE=on` then accepts these formats.

## Decided

- Web app first, then formats, then CI (user).
- Approach 1, expose then extend (user accepted the recommendation).
- Non-Postman formats are local-only in Phase 1: no team library, refused under `LOGGING_MODE=on`, library support in Phase 3 (user).

## Calls made in writing this (open to correction)

- Folder input through `webkitdirectory` and drag-and-drop entries, not the File System Access API, because the former works in every current browser and needs no write permission.
- Zip upload is not in scope. Users of folder-based clients have folders, and adding a zip reader adds a decompression attack surface.
- Phase 2 order: Bruno YAML is first because it is now Bruno's default and current Bruno support covers the format being retired.
- `rawJson` features for a Bruno input in Phase 1:
  - **Ported:** re-analysis when the selected environment changes (Bruno environment picker), and report export (it reads results, not `rawJson`). Library lookup (`findLibraryIdForContent`) is skipped for non-Postman inputs.
  - **Postman only, with the control hidden and a one-line reason:** the compare/reference slot, the repair undo stack (Bruno edits are downloads, so there is nothing to undo), the sanitized and redacted export, and the samples page.
  - **Team and review flows** read stored records, which stay Postman-only in Phase 1, so they need no change.
- **The OpenAPI compare panel only shows results.** Its coverage, drift and example results are not findings, do not change score, baselines or fingerprints, and are discarded on refresh. `LoadedInput` and storage records carry no contract in Phase 1.
- **One input at a time.** When a folder matches more than one format, the app asks which one to analyze (as `detectAdapters` already requires), and `LoadedInput` stays a single input.
- **Browser session copy for Bruno:** the copy keeps the collection files, including `collection.bru` and `folder.bru` (the Postman equivalent, collection variables, is kept today), but not `environments/*.bru`. If the bundle exceeds the 4.5 MB session limit, the app says the collection cannot be kept for refresh. It is not truncated.
- **`.http` private env files** (`http-client.private.env.json`, `http-client.env.json.user`) are recorded by path and never read. The finding is that the file is inside the folder analyzed, which usually means it is in version control.

## Left to the builder

- Component structure of the import and compare panels, within `docs/DESIGN_SYSTEM.md` and `docs/VISUAL_STYLE.md`.
- Worker message shape, as long as `LoadedInput` crosses the boundary and results carry the adapter info and source map.
- How the shared read limits module is organized.
- Fixture content for each new format beyond the shared billing corpus.

## Success

- A Bruno folder dropped in the web app gives the same findings as the same collection in Postman, with `file:line` evidence and its gaps visible.
- Every Postman test and fixture passes unchanged.
- `COMPATIBILITY.md` lists every new format, generated from the code.
- No content leaves the browser in any new path except under the existing consent rules.
