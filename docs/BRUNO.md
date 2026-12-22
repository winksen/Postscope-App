# Bruno collections

PostScope reads a Bruno collection folder statically, through the format adapter contract (`docs/ADAPTERS.md`), and runs the same checks it runs on Postman collections. Nothing in the collection is executed and no secret provider is contacted.

## Pinned support

`bruno.json` version `"1"` and the documented `.bru` block layout. A different or missing version is a warning.

| Read | Not read yet |
|---|---|
| `meta`, the HTTP method block (url, body mode, auth mode), `headers` (disabled headers marked), `params:query`, `auth:bearer`, `auth:basic`, `auth:apikey`, `body:json`, `body:text`, `body:xml`, `body:form-urlencoded`, `body:multipart-form`, `script:pre-request`, `script:post-response`, `tests`, `docs` | `auth:oauth2`, digest, awsv4 and other modes, `body:graphql`, example responses, `collection.bru`, `folder.bru` and `environments/` (named in the warnings), request level `vars`, any other block |

Scripts and tests are kept as text so the secret checks can read them; they are never run. Directories become folders, requests are ordered by `meta.seq`.

## Nothing skipped silently

Every block, file or mode that is not read produces a warning with its file and line (`misc/graph.bru:7 Authentication mode oauth2 is not supported`), and the adapter's capabilities that are not `full` become coverage gaps, so a Bruno result is `partial` and a clean result is `clean_with_gaps`.

## Source locations

`parseBrunoCollection` returns a source map from each analyzed request (its item pointer) to the file and the line of its method block. The folder reader (`server/brunoReader.ts`) only reads `.bru` files and `bruno.json` inside the folder: files that resolve outside it through links are named and not read, `node_modules` and `.git` are skipped, and it stops at 2,000 files or 20 MB.

## Folders, collection settings and environments

- **`collection.bru`** supplies collection level headers, authentication (`auth { mode }` with `auth:bearer`, `auth:basic` or `auth:apikey`) and variables. **`folder.bru`** does the same for a folder and can set its display name and order (`meta { name, seq }`).
- **Precedence** follows the documented Bruno order, highest first: runtime, request, folder (nearest first), environment, collection. Headers are merged from collection to folder to request and the nearest value of a name wins. `auth: inherit` leaves the request without its own authentication, so the shared analysis resolves it from the nearest folder and then the collection (`authSource` says which). Request variables are now applied.
- **Environments** (`environments/*.bru`) are read as manifests of nonsecret values. Names under `vars:secret` are listed with no value: they are unknown, not empty, and are never resolved or reported as leaked values. The first environment is selected unless the adapter input names one (`environment: 'prod'`); an unknown name is a warning and selects none.
- **Isolation**: each collection is read on its own, so two collections never share variables or environments.
- A folder authentication mode that is not supported is reported with its line and analyzed as no authentication.

## Evidence and repair boundaries

- **Evidence**: `locateFindings` (`src/lib/bruno/evidence.ts`) links each finding to the file and line of the value it concerns (a header line, an auth value, the url), or to the request's method block when the value cannot be located. The preview is the masked one from the finding; a full secret is never printed. A test reads each exported line back and checks it is the expected one.
- **Repairs**: the Postman repair engine rewrites a whole document, and the document PostScope analyzed was derived from the Bruno files, so it is never used to write Bruno files (`canUsePostmanRepair` refuses it). The one edit offered is `applyBrunoEdit`: on a single `key: value` line of `headers`, `auth:bearer`, `auth:basic` or `auth:apikey` the value becomes `{{variable}}`. It runs on text in memory and is verified: same number of lines, exactly one line different, line endings and indentation kept, the line is the expected entry, it is not disabled, the value was not already a variable and has not changed since the plan was made. Otherwise nothing changes.
- **Manual guidance**: every other location (bodies, scripts, urls, query parameters, disabled entries) gets a line saying where to look and to move the value to a Bruno environment secret or provider. Writing any edited text to disk stays the caller's explicit decision.

## Web app

The web app opens a Bruno collection folder as well as a Postman export.

- **Opening**: choose **Choose folder** on the import screen, or drop the folder. Only `.bru` files and `bruno.json` are read, with the same limits as the folder reader. In a folder that also holds Postman exports, files named like Postman exports (`*postman_collection*`, `*postman_environment*`, `*postman_globals*`) are read too, so you can choose which collection to analyze. Files in `node_modules` and dot folders are never read.
- **Local only**: a Bruno folder is analyzed in the browser and is never uploaded, to the team library or anywhere else. A deployment that requires every collection to be uploaded (`LOGGING_MODE=on`) refuses a Bruno folder and says why.
- **Both formats in one folder**: if the folder holds Bruno files and Postman exports, the app asks which one to analyze.
- **Partial analysis**: the overview names the format and, under **Partial analysis**, lists what was not read (the gaps above) and the parse warnings.
- **Evidence**: each finding shows the file and line it concerns. For body and script findings the line is the request's method line and is marked approximate.
- **Repairs**: a verified edit is offered as a download of that one `.bru` file. There is no zip. When two files share a name, the folder is part of the download name.
- **Postman only**: sanitized and redacted exports, Save to library and the compare slot show "Available for Postman collections only." Report exports (JSON, SARIF, Markdown) work for Bruno.
- **Keep for refresh**: the session copy keeps the collection files but not the environments, and the app says so when it restores. The 4.5 MB session limit applies.
- **API description**: Bruno collections can be compared with an OpenAPI file in the same way as Postman ones (see `docs/OPENAPI_INPUT.md`).
