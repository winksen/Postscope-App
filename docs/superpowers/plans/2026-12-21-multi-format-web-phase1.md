# Multi-format support, Phase 1 (web app) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The web app analyzes a Bruno collection folder in the browser and compares any loaded collection with an OpenAPI description, with file-and-line evidence and visible gaps. Postman behavior does not change.

**Architecture:** A `LoadedInput` union replaces the raw JSON string as the thing the app imports, analyzes and keeps for refresh. The analysis worker routes it to the existing Postman parser or the existing `brunoAdapter`. Postman-only features check `input.format` and hide themselves with a reason. The team library and the server stay Postman-only.

**Tech Stack:** TypeScript, React 18, Vite 6, Web Workers, `node:test` through `tsx` (`npm test`), Playwright (`npm run test:e2e`).

**Spec:** `docs/superpowers/specs/2026-12-21-multi-format-web-import-design.md` (Phase 1 only; Phases 2 and 3 get their own plans).

## Global Constraints

- Analysis stays in the browser, in `src/workers/analysis.worker.ts`, with the existing main-thread fallback. New `src/lib` code uses no Node APIs.
- Bruno browser reading uses `BRUNO_READ_LIMITS = { files: 2000, fileBytes: 2_000_000, totalBytes: 20_000_000 }`. Only `.bru` files and `bruno.json` are read. `node_modules` and `.git` are skipped.
- Postman results, findings, fingerprints, baselines and every existing test and fixture stay unchanged.
- No server, library storage, encryption, integrity or migration code changes. Non-Postman inputs are never uploaded.
- `LOGGING_MODE=on`: a Bruno import is refused before analysis. `off` and `hybrid`: analyzed, nothing sent.
- The browser session copy of a Bruno input keeps the collection files, including `collection.bru` and `folder.bru`, but never `environments/*.bru`. Over the 4.5 MB session limit, nothing is kept and the existing "not kept for refresh" notice shows.
- The OpenAPI panel only displays results: no findings, no score, baseline or fingerprint change, nothing persisted.
- User-facing copy follows `docs/VISUAL_STYLE.md`. Components follow `docs/DESIGN_SYSTEM.md`.
- Commits: short subject plus an optional bullet list. No co-author, session or tool attribution (`CLAUDE.md`).
- The working tree has uncommitted changes from other work. Start from a clean branch or worktree (`superpowers:using-git-worktrees`).

**One deviation from the spec, decided here:** Bruno repair downloads are one file per changed `.bru` file. The spec's "or a zip of all of them" is dropped, because the project has no zip dependency and adding one is not worth it for Phase 1.

## Review Focus

1. **A dropped folder that is a parent of the Bruno collection** (a repo root with `api/bruno.json` inside). People expect it to be found. The reader roots the collection at the shallowest `bruno.json` and says so. Test in Task 1.
2. **A folder containing a Bruno collection and Postman exports.** People expect to be asked which one to analyze, not to have one silently chosen. Test in Task 3.
3. **A refresh restoring a Bruno session saved without its environments.** People expect the collection back with no environment selected and a line saying environments must be opened again, not an error. Test in Task 7.
4. **Old session copies saved before this change** (the `rawJson`-only shape). People expect them to restore as Postman exactly as before. Test in Task 7.
5. **A Bruno finding whose value cannot be located on an entry line** (in a body or a script). People expect the request's method line with "approximate" shown, not a missing location. Test in Task 5.

---

### Task 1: Shared read limits and browser Bruno folder reader

**Files:**
- Create: `src/lib/bruno/readLimits.ts`, `src/lib/bruno/browserReader.ts`
- Modify: `server/brunoReader.ts` (import `BRUNO_READ_LIMITS` and `isBrunoPath` from the shared module; keep its export for existing callers)
- Test: `tests/brunoBrowserReader.test.ts`

**Interfaces:**
- Produces:
  - `BRUNO_READ_LIMITS` (moved, same values)
  - `isBrunoPath(relativePath: string): boolean` (`.bru` or a path ending in `bruno.json`; false under `node_modules/` or `.git/`)
  - `interface BrowserFile { path: string; size: number; text(): Promise<string> }`, where `path` is the relative path with `/`
  - `readBrunoFiles(files: readonly BrowserFile[]): Promise<{ files: BrunoInputFile[]; root: string; notes: string[] }>`

- [ ] **Step 1: Write the failing tests** in `tests/brunoBrowserReader.test.ts`:
  - `reads only .bru and bruno.json`: input `bruno.json`, `a.bru`, `README.md`, `node_modules/x.bru`, `.git/y.bru`. Assert the files are `['bruno.json','a.bru']`, and `notes` contains no entry for `README.md`.
  - `roots at the shallowest bruno.json`: input `repo/api/bruno.json`, `repo/api/users/get.bru`. Assert `root === 'repo/api'`, the paths are `['bruno.json','users/get.bru']`, and `notes` includes `'Collection found in repo/api'`.
  - `stops at the file limit`: 2,001 `.bru` files. Assert 2,000 are read and `notes` includes a line matching `/2000 files/`.
  - `skips a file over 2 MB and stops at 20 MB in total`: assert each with a note naming the file.
- [ ] **Step 2: Run** `npx tsx --test tests/brunoBrowserReader.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `readLimits.ts` and `readBrunoFiles`. Sort by path before reading so results are deterministic. Check `size` before calling `text()`.
- [ ] **Step 4: Run** the new test and `npx tsx --test tests/adapterCorpus.test.ts tests/brunoParse.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `Share Bruno read limits and add a browser folder reader`.

### Task 2: `LoadedInput` and analysis routing

**Files:**
- Create: `src/lib/loadedInput.ts`
- Modify: `src/workers/analysis.worker.ts`, `src/lib/analyzeCollection.ts`
- Test: `tests/loadedInput.test.ts`

**Interfaces:**
- Consumes: `brunoAdapter`, `parseBrunoCollection`, `locateFindings` (`src/lib/bruno/`), `BrunoInputFile`.
- Produces:
  - `type LoadedInput = { format: 'postman'; rawJson: string; environments: string[] } | { format: 'bruno'; name: string; files: BrunoInputFile[]; environment?: string }`
  - `loadedInputBytes(input: LoadedInput): number` (UTF-8 bytes of every text)
  - `parseLoadedInput(input: LoadedInput): { parsed: ParsedCollection; adapter: AdapterInfo; bruno?: { sourceMap: Record<string, BrunoSource> } }`
  - `analyzeInput(input: LoadedInput, options?: AuditOptions, opts?: AnalyzeTextOptions): Promise<AnalysisResult>`
  - `AnalysisResult` gains `adapter: AdapterInfo` and `sourceLocations?: Record<string, { file: string; line: number; precision: 'entry' | 'request' }>`, keyed by finding id and built in the worker with `locateFindings`.
  - `analyzeCollectionText(raw, ...)` keeps its signature and calls `analyzeInput({ format: 'postman', rawJson: raw, environments: opts.environments ?? [] }, ...)`.
  - The worker `analyze` message carries `input: LoadedInput` instead of `raw` and `environments`. `audit` messages are unchanged. For Bruno, the active environment comes from `input.environment`, or the existing `activeEnvironment` index on re-audit.

- [ ] **Step 1: Write the failing tests** in `tests/loadedInput.test.ts`, using the main-thread fallback (no `Worker` in Node):
  - `postman input gives the same result as before`: for `tests/fixtures/corpus/postman.json`, `analyzeInput({format:'postman',...})` deep-equals `analyzeCollectionText(raw)` in `findings` and `parsed.requests.length`, and `adapter.id === 'postman'`.
  - `bruno input runs the Bruno adapter`: files read from `tests/fixtures/corpus/bruno` with `readBrunoDirectory`. Assert `adapter.id === 'bruno'`, and the secret finding rule ids equal the Postman corpus's (same set as `adapterCorpus.test.ts` checks).
  - `bruno findings carry source locations`: every finding id has a `sourceLocations` entry whose `file` ends in `.bru`.
  - `loadedInputBytes counts every file`.
- [ ] **Step 2: Run** `npx tsx --test tests/loadedInput.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `loadedInput.ts`, then switch the worker and the fallback path in `analyzeCollection.ts` to `parseLoadedInput`. Size checks: Postman keeps `assertInputWithinLimits`. Bruno checks `loadedInputBytes <= BRUNO_READ_LIMITS.totalBytes`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS, including every existing analysis, cancel, disposal and corpus test.
- [ ] **Step 5: Commit** `Route analysis through a loaded input that can be Postman or Bruno`.

### Task 3: Import selection

**Files:**
- Create: `src/lib/importSelection.ts`
- Test: `tests/importSelection.test.ts`

**Interfaces:**
- Consumes: `detectFile`, `detectFolder` (`src/lib/formatDetect.ts`), `readBrunoFiles`, `BrowserFile`, `LoadedInput`, `LoggingMode`, `detectEnvironmentKind`.
- Produces:
  - `type ImportDecision = { kind: 'input'; input: LoadedInput; notes: string[] } | { kind: 'choose'; options: Array<{ label: string; input: LoadedInput }> } | { kind: 'openapi'; text: string; name: string } | { kind: 'refused'; title: string; message: string }`
  - `decideImport(files: readonly BrowserFile[], loggingMode: LoggingMode): Promise<ImportDecision>`
  - This keeps the existing Postman import rules (at most two collections, environment files alongside). Two Postman collections stay the existing compare flow and are returned as today's path, so `AnalyzeApp` keeps handling them.

- [ ] **Step 1: Write the failing tests:**
  - `a Bruno folder becomes a bruno input` (`loggingMode: 'off'`).
  - `Bruno is refused when every import must be uploaded`: with `'on'`, the result is `refused` and the message equals exactly `'This deployment requires every collection to be uploaded, and Bruno collections cannot be uploaded yet. Use a Postman export or ask your administrator.'`
  - `a folder with Bruno and a Postman export asks`: `kind === 'choose'` with two labelled options (Review Focus 2).
  - `an Insomnia export is refused with the detector message`: the message equals `detectFile(...).message`.
  - `an OpenAPI file alone opens the compare flow`: `kind === 'openapi'`.
  - `Postman collection plus environment is unchanged`: `input.format === 'postman'` and one environment.
- [ ] **Step 2: Run** `npx tsx --test tests/importSelection.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `decideImport`. Read file text only for files the detector needs, and never the content of `environments/*.bru` beyond what `readBrunoFiles` returns.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `Decide what an import is before analyzing it`.

### Task 4: Folder input in the drop zone and app wiring

**Files:**
- Create: `src/lib/folderEntries.ts` (walks `DataTransferItem.webkitGetAsEntry()` into `BrowserFile[]`), `src/components/FormatChoiceDialog.tsx`
- Modify: `src/components/DropZone.tsx` (Choose folder button with `webkitdirectory`, folder drop, the `accept` list adds `.yaml,.yml`, the supported-formats line), `src/pages/AnalyzeApp.tsx` (state `loadedInput: LoadedInput | null` alongside `rawJson`, which stays set for Postman only; import through `decideImport`; Bruno environment picker; refusal and choose flows)
- Test: `e2e/brunoImport.spec.ts`, plus a fixture copy at `e2e/fixtures/bruno/` (copy of `tests/fixtures/corpus/bruno`)

**Interfaces:**
- Consumes: `decideImport`, `analyzeInput`, `ImportDecision`.
- Produces: `toBrowserFiles(list: FileList): BrowserFile[]` (uses `webkitRelativePath`), and `entriesToBrowserFiles(items: DataTransferItemList): Promise<BrowserFile[]>`.

- [ ] **Step 1: Write the failing e2e tests:**
  - `opens a Bruno folder`: `setInputFiles` on the folder input with the fixture directory. Assert the dashboard shows the collection name and the same critical count as the Postman corpus.
  - `switches Bruno environment`: pick the second environment and assert re-analysis completes, with the active environment name shown.
  - `asks when a folder has two formats`: the dialog lists both, and choosing Bruno analyzes Bruno.
  - `refuses Bruno under forced upload`: run with the forced-upload setup `e2e/dataHandling.spec.ts` uses, and assert the refusal text from Task 3.
- [ ] **Step 2: Run** `npx playwright test e2e/brunoImport.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the drop zone and `AnalyzeApp` wiring. Bruno environment selection reuses `selectedEnvironment` and `auditAgain` (the Bruno parsed result already carries `environments`).
- [ ] **Step 4: Run** the new spec, then `npm run test:e2e` and `npm test`. Expected: PASS, with existing Postman specs unchanged.
- [ ] **Step 5: Commit** `Open Bruno collection folders in the web app`.

### Task 5: Format, gaps and file-and-line evidence

**Files:**
- Modify: `src/pages/AnalyzeApp.tsx` (pass `adapterGaps(result.adapter)` into `buildCoverage`), `src/pages/OverviewPage.tsx` (format label and a "Partial analysis" disclosure listing gaps and `parseWarnings`), `src/components/FindingEvidence.tsx` (shows `file:line` from `sourceLocations`, with "approximate" when `precision === 'request'`), `src/lib/coverage.ts` (`noFindingsText` returns `'No findings in what was analyzed.'` for `clean_with_gaps`)
- Test: `tests/coverage.test.ts` (extend), `e2e/brunoImport.spec.ts` (extend)

- [ ] **Step 1: Write the failing tests:**
  - In `coverage.test.ts`: `clean with adapter gaps reads as partial`. `buildCoverage({... active: 0, adapterGaps: ['Bruno collection: auth is only partly analyzed (x)'] })` has `verdict === 'clean_with_gaps'`, and `noFindingsText` equals `'No findings in what was analyzed.'`
  - In e2e: `shows Bruno format and gaps`. The overview shows "Bruno collection" and a "Partial analysis" control listing at least one gap.
  - In e2e: `evidence points at the file`. A bearer finding shows a `.bru` path followed by `:<line>`.
  - In e2e: `approximate location` (Review Focus 5). A finding in a request body shows the method line and "approximate".
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement.** Postman evidence keeps `attachEvidencePointers` unchanged.
- [ ] **Step 4: Run** `npm test` and the e2e spec. Expected: PASS. Check that any existing `noFindingsText` expectations for Postman are untouched (Postman has no adapter gaps).
- [ ] **Step 5: Commit** `Show input format, analysis gaps and Bruno file locations`.

### Task 6: Bruno repair panel

**Files:**
- Create: `src/components/BrunoRepairPanel.tsx`, `src/lib/bruno/repairDownloads.ts`
- Modify: `src/pages/AnalyzeApp.tsx` (the repair route renders `BrunoRepairPanel` when `loadedInput.format === 'bruno'`, otherwise `RepairPage` as today)
- Test: `tests/brunoRepairDownloads.test.ts`, `e2e/brunoImport.spec.ts` (extend)

**Interfaces:**
- Consumes: `planBrunoRepairs`, `applyBrunoEdit`, `BrunoLocation` (from `locateFindings`), `download.ts` helpers.
- Produces: `buildBrunoDownloads(files: readonly BrunoInputFile[], plan: BrunoRepairPlan, selected: readonly BrunoEdit[]): { changed: Array<{ path: string; text: string }>; failed: Array<{ edit: BrunoEdit; reason: string }> }`

- [ ] **Step 1: Write the failing tests:**
  - `applies selected edits per file`: two edits in one file and one in another give two changed files. Each differs from the original in exactly the edited lines.
  - `a stale edit fails with its reason and changes nothing`: if the file text changed after the plan was made, the edit is in `failed`, and that file is absent from `changed` when it was its only edit.
  - e2e `offers Bruno downloads`: the repair page lists safe edits and manual guidance. Clicking download triggers a download named after the `.bru` file. The Postman sanitized export button is absent.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Download each changed file with its base name. Show manual items with `file:line` and their guidance text.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `Offer verified Bruno edits as file downloads`.

### Task 7: Postman-only gates, session copy and data-handling text

**Files:**
- Modify: `src/lib/collectionSession.ts`, `src/lib/dataHandling.ts`, `src/pages/AnalyzeApp.tsx` (gates), `src/components/DropZone.tsx` (data-handling rows)
- Test: `tests/collectionSession.test.ts`, `tests/dataHandling.test.ts` (extend)

**Interfaces:**
- Produces:
  - `saveCollectionSession(input: LoadedInput, collectionName: string, activeEnvironment?: number, now?: number): number | null`. For Bruno, it stores `{ format: 'bruno', name, files }` with `environments/` paths removed.
  - `loadCollectionSession()` returns `{ input: LoadedInput, collectionName, ... }`. A stored object without `format` is read as Postman from `rawJson` and `environments`, as today.
  - `describeDataHandling(..., options & { format?: 'postman' | 'bruno' })`. For Bruno, the collection row says it stays in the browser.

- [ ] **Step 1: Write the failing tests:**
  - `bruno session omits environments`: a saved Bruno input with `environments/prod.bru` restores without it.
  - `bruno restore without environments` (Review Focus 3): the restored input analyzes with no environment selected, and the app note equals `'Bruno environments are not kept for refresh. Open the folder again to use them.'`
  - `legacy session restores as postman` (Review Focus 4): a stored payload with only `rawJson` restores as `{ format: 'postman' }` with identical text.
  - `bruno over the session limit is not kept`: returns `null`.
  - `dataHandling for bruno never uploads`: with `hybrid` plus consent, `uploadsCollection === false` and the collection row value equals `'Analyzed in your browser. Bruno collections are not uploaded.'`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the session and data-handling changes. In `AnalyzeApp`, for `format !== 'postman'`:
  - Hide Save to history, the compare/reference slot, the repair undo, and the sanitized and redacted export. Each shows the single line `'Available for Postman collections only.'` where the control was.
  - Skip `saveToLibrary` and `findLibraryIdForContent`.
  - `SamplesApp` is unchanged.
- [ ] **Step 4: Run** `npm test` and `npm run test:e2e`. Expected: PASS.
- [ ] **Step 5: Commit** `Keep Bruno local, gate Postman-only features and restore old sessions`.

### Task 8: OpenAPI compare panel

**Files:**
- Create: `src/lib/openapi/browserContract.ts`, `src/components/ContractPanel.tsx`
- Modify: `src/pages/OverviewPage.tsx` (a "Compare with API description" control that opens the panel), `src/pages/AnalyzeApp.tsx` (an `openapi` import decision shows the explanation and opens the panel once a collection is loaded)
- Test: `tests/browserContract.test.ts`, `e2e/contractPanel.spec.ts`

**Interfaces:**
- Consumes: `parseOpenApiText`, `normalizeOpenApi`, `matchOperations`, `compareAuthDrift`, `checkSpecificationExamples` (`src/lib/openapi/`), `ParsedCollection`.
- Produces: `compareWithContract(text: string, parsed: ParsedCollection, bindings: Record<string, string>): { ok: true; match: MatchResult; drift: AuthDriftResult; examples: ContractReport; diagnostics: string[] } | { ok: false; message: string }`. Local `$ref`s stay unresolved and are listed in `diagnostics`.

- [ ] **Step 1: Write the failing tests:**
  - `matches a collection with a bound base URL`: create `tests/fixtures/openapi/petstore.postman_collection.json` (a minimal Postman collection with `GET {{baseUrl}}/pets` and `GET {{baseUrl}}/pets/42`, using the server and paths of `tests/fixtures/openapi/petstore.yaml`). With `{ baseUrl: <the petstore server URL> }`, both requests match exactly.
  - `unbound variables are named`: no bindings gives `match.unboundVariables` containing `baseUrl`.
  - `Swagger 2 and network refs are refused or listed` with the parser's message.
  - `does not change findings`: the audit result for the collection is deep-equal before and after `compareWithContract`.
  - e2e: load `petstore.postman_collection.json`, open the panel, upload `petstore.yaml`, bind `baseUrl`, and see coverage and drift. Then reload and assert the panel is empty (not persisted).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The panel runs on the main thread. The input is capped by `MAX_OPENAPI_BYTES` (2,000,000) already enforced in `parseOpenApiText`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `Compare a loaded collection with an OpenAPI description in the web app`.

### Task 9: Docs and release notes

**Files:**
- Modify: `README.md` (supported inputs in the web app), `docs/BRUNO.md` (a "Web app" section: folder picker, local only, refusal under forced upload, downloads), `docs/OPENAPI_INPUT.md` (the web panel), `CHANGELOG.md` (next version entry), `package.json` and `package-lock.json` version (next patch after the current `0.6.34`, coordinated with whatever release the in-flight working-tree changes take)

- [ ] **Step 1:** Update the docs. Run `npm test`, because the compatibility table test must still pass (capabilities are unchanged).
- [ ] **Step 2:** Run `npm run lint`, `npm run typecheck`, `npm run build` and `npm run test:e2e`. Expected: all pass.
- [ ] **Step 3: Commit** `Document Bruno and OpenAPI in the web app`.
