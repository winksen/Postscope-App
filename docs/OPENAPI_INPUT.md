# OpenAPI input

PostScope reads an OpenAPI 3.0 or 3.1 document from a local file, as JSON or YAML, to compare an API description with a collection (`src/lib/openapi/`). Reading is offline and bounded.

## Limits and safety

- **Size**: at most 2,000,000 bytes, checked before parsing.
- **Version**: `openapi` must be a string `3.0.x` or `3.1.x`. Swagger 2.0, an unquoted number such as `3.0` (YAML reads it as a number and loses the patch level), a missing version and any other version fail with a message that says what to change.
- **YAML**: read with the core schema. There are no executable or custom tags (`!!js/function`, `!!python/...` and `!custom` are errors, and nothing is run), no date or binary objects (a date stays text) and no merge keys. Duplicate keys are errors.
- **Aliases**: allowed, but the document is measured after expansion. More than 200,000 nodes (an alias bomb), more than 64 levels of nesting or a circular alias is refused, and the parser's own depth limit (100) applies as well.
- **References**: a `$ref` to a network address (`http://`, `https://`, `//host`) is refused: references are never fetched. A local `$ref` is kept unresolved and counted in the diagnostics; resolving it under an approved input root is the next release.

## Normalized operations

`normalizeOpenApi` returns the operations sorted by path and method with the method upper-cased, the operation id and summary, parameters merged with path-level ones (an operation parameter replaces a path-level one with the same name and location, and path parameters are always required), and the security requirement (inherited from the document unless the operation sets its own; an explicit empty list means no authentication). Equivalent JSON and YAML documents give the same result.

`diagnostics` lists what was not resolved or not found, so a normalized result is never presented as complete when it is not. `js-yaml` is a direct dependency now (it was a development dependency of the linter).

## Local reference resolution

`resolveOpenApiRefs(entryFile, root)` (`server/openapiRefs.ts`) resolves `$ref` under an approved input root.

- **Network**: a reference with a scheme (`https:`, `file:`, `ftp:`) or a protocol relative address (`//host`) is a diagnostic, never fetched. A test installs a guard on sockets and `fetch` and checks that no attempt is made.
- **Root**: every file is read through its real path, which must stay inside the real root. `..`, encoded separators, absolute and drive paths, and symbolic links or junctions that point outside are refused (`outside-root`) and the file is not read.
- **Limits**: 24 levels of reference nesting, 64 files, 8,000,000 bytes in total and 20,000 references. Referenced files get the same YAML safety rules as the entry document.
- **Cycles** are cut where they close and reported (`cycle`), across files too.
- **Nothing is dropped silently**: a reference that cannot be resolved (`network`, `outside-root`, `missing`, `cycle`, `depth`, `limit`, `invalid`, `pointer`) stays in the result as its `{ $ref }` and has a diagnostic with its location. `complete` is true only when there are none.

JSON pointers decode `~0`, `~1` and percent escapes and accept array indexes.

## Matching requests to operations

`matchOperations(api, requests, { bindings })` (`src/lib/openapi/match.ts`) pairs each collection request with an operation by method and normalized path. It never guesses.

- **Base URLs** are bound explicitly: `{ baseUrl: 'https://api.example.com/v1' }` says what `{{baseUrl}}` means. A variable with no binding is `unmatched` (`unbound-variable`) and named in `unboundVariables`. Absolute URLs must fit a declared server (server variables match any value) and the server path prefix is removed; a relative URL is matched as written.
- **Paths**: segments are compared one by one. `{petId}` matches any segment, `{name}.json` matches by its fixed text, `:id` and `{{variable}}` in a request are dynamic, trailing slashes, queries and percent encoding are normalized.
- **Results**: `exact`; `probable` (one operation fits only if a dynamic segment is read as fixed text, with the assumption stated); `ambiguous` (several fit, all listed for a person to choose, for example `/pets/mine` and `/pets/{petId}` for `/pets/{{ref}}`); `unmatched` with a reason (`no-operation`, `method-mismatch` with the allowed methods, `server-mismatch`, `unbound-variable`, `invalid-url`). For a static path the operation with the fixed segment wins over the parameter, as the OpenAPI specification defines.
- **Coverage**: `uncovered` lists the operations no request reaches exactly or probably; `clarifications` has one line for each decision that needs a person.

## Declared authentication drift

`compareAuthDrift(api, match, requests)` (`src/lib/openapi/authDrift.ts`) compares what each exactly or probably matched operation declares (its own `security`, or the document's) with what the request is configured to send. It reads two documents and calls nothing, so every result carries the notice that runtime authorization was not tested, and none is called a vulnerability.

- **Alternatives and optional auth**: the entries of a `security` list are alternatives, an empty requirement `{}` makes authentication optional (never drift), and a requirement with several schemes needs them together (`partial-scheme` when the request covers part of it).
- **Observed**: the effective Postman auth helper, or an `Authorization` header, an API key header or a query parameter set by hand. A bearer token satisfies `http bearer`, `oauth2` and `openIdConnect`.
- **Kinds**: `missing-auth` (declared, none configured; it may rely on a variable or a script), `scheme-mismatch`, `api-key-location` (header against query), `partial-scheme`, `undeclared-auth` (credentials sent to an operation that declares none, info only) and `unknown-scheme` (a name missing from components). Severities are `warning` and `info`; the basis is always `declared-contract-mismatch`.
- Credential values are never copied into a result.

## Request and example contract checks

`checkSpecificationExamples(document)` and `checkRequestsAgainstSpecification(document, match, requests)` (`src/lib/openapi/contract.ts`) find invalid examples and requests without sending anything. Each issue carries the JSON pointer of the specification location (`/paths/~1pets/post/requestBody/content/application~1json/example`).

- **Specification examples** (request bodies, responses, parameters) are evaluated against their schemas.
- **Collection requests** matched exactly or probably are checked for the content type the operation accepts, a JSON body against its schema, a required body, and required query parameters and headers. A `{{variable}}` is a run time value and never fails a check; a body that holds variables outside strings is not reported as invalid JSON.
- **Bounded evaluation** (`schema.ts`): at most 5,000 schema nodes, 32 levels and 20 errors per value. A result that reached a limit is listed in `truncated` and is never a pass. Patterns that can backtrack heavily are not run.
- **Supported**: `type` (with `nullable` and 3.1 type arrays), `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, length, item and numeric bounds, `uniqueItems`, `multipleOf`, plain `pattern`, `allOf`, `anyOf`, `oneOf` and the `uuid`, `date-time`, `date` and `email` formats.
- **Disclosed, not evaluated**: any other keyword (`not`, `discriminator`, `if`, `patternProperties`, unknown formats, unresolved `$ref`) is listed per operation in `unsupported`, so a result without issues is not read as fully validated.

## Contract and collection change review

`reviewContractChange(before, after, requests, { bindings, context })` (`src/lib/openapi/changeReview.ts`) compares two revisions of a contract together with the collection, in three separate parts so one kind of difference cannot pass for another.

- **`contract`**: operations added and removed, parameters that became required or were added as required, removed parameters, authentication added, removed or changed, and removed servers. Each change says whether it is potentially breaking (a design judgement for existing clients, not a test) and lists the collection requests that matched the operation in the earlier revision. A removed operation therefore appears with the requests that used it.
- **`collection`**: coverage before and after (operations, covered, uncovered, unmatched and ambiguous requests), requests that matched before and match nothing after, and operations that gained or lost coverage.
- **`reading`**: differences in how the two sides were read (format, adapter, policy, ruleset). They are never counted as contract changes, and any of them makes `comparable` false so findings are not compared as if nothing else had moved.

The notice on every result states that this is a comparison of declared designs and says nothing about runtime behavior.

## Contract evidence and Spectral

`locateIssues(report, text, format, file)` (`src/lib/openapi/contractEvidence.ts`) gives every contract issue the original file, the JSON pointer, and the line and column in the YAML or JSON text (`sourcePointer.ts`). It reads block YAML line by line, ignores text inside block scalars, and for a location inside a flow collection (`{a: 1}`) reports the line that holds it. A pointer that cannot be found has no position rather than a made up one. `contractSarif` and `contractMarkdown` write the evidence; every rule id starts with `postscope.contract.` and the SARIF tool is named `PostScope contract checks`. The coverage lines list what was evaluated, what was not (unsupported keywords, schemas that reached their limit) and that style rules are out of scope.

PostScope does not reimplement a specification linter. For naming, descriptions, tags, unused components and the rest of API style governance, run [Spectral](https://github.com/stoplightio/spectral) with `examples/spectral/.spectral.yaml` and keep its report next to PostScope's:

```text
spectral lint openapi.yaml --ruleset examples/spectral/.spectral.yaml --format sarif --output spectral.sarif
```

The two SARIF files can be uploaded side by side as separate runs (`category: spectral` and `category: postscope-contract`). Neither tool renames or merges the other's results, so tool and rule provenance stay distinct, and a rule id tells which tool raised it.

## Web app panel

The web app compares the loaded collection, Postman or Bruno, with an OpenAPI 3.x description. Open it with **Compare with API description** on the overview, and choose a `.yaml`, `.yml` or `.json` file. A file opened before any collection waits and is used once a collection is loaded.

- **Shows**: operation coverage (exact, probable, ambiguous and unmatched requests, and the operations no request reaches), declared authentication drift, checks of the examples in the description, and the lines that were not read.
- **Base URLs**: the panel lists each `{{variable}}` that starts a request URL and asks for its value. Nothing is guessed. An unbound variable is named, and its requests stay unmatched.
- **Local only**: the file is read in the browser. The results are displayed only. Nothing is stored, sent or added to the findings, and the score does not change. After a refresh the panel is empty.
- **Limits**: the 2,000,000 byte limit and the refusals above apply, with the parser's own message. A `$ref` to another file is not resolved in the browser. It is listed as not read, so bundle the description into one file to include it.
- **Not run**: request bodies and parameters against the description are not checked in the panel. The result says that runtime authorization was not tested.
