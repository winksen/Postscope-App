# PostScope: Technical Mindmap

> **Audience:** engineers changing PostScope's code, deployment, or security posture.
> **Companion:** [FUNCTIONAL_MINDMAP.md](FUNCTIONAL_MINDMAP.md) describes *what* the product does. [../ARCHITECTURE.md](../ARCHITECTURE.md) is the shorter architecture reference; [../SECURITY.md](../SECURITY.md) is the threat model.
> **Scope:** reflects the code after release V0.1.25. Each release updates the sections it touches and adds a line to section 10.

---

## Overview

```mermaid
mindmap
  root((PostScope))
    Browser app
      React 18 + Vite 6
      AnalyzeApp orchestrator
      Pages
        Overview / Requests
        Security / Hygiene
        Repair / Score
      Web Worker analysis
      Toasts, masking, rule dialog
      Safe storage wrappers
    Analysis engine src/lib
      parser
        auth inheritance
        scripts, responses
        malformed-input guards
      auditor
        33 rules
        evidence + policy
      jsonBody (templated JSON)
      rawBody (XML / pair scanners)
      descriptions (docs scanner)
      scriptSecrets (script literals)
      environment (env + globals)
      variableUsage (defined / referenced)
      suppressions + baseline + occurrences
      jsonPositions + evidencePointers (SARIF regions)
      htmlReport
      projectConfig (.postscope.json)
      secretPatterns
      scorer
      repairEngine
      redaction
      reportExport
    Node server
      requestPipeline
        security headers
        Basic auth
        rate limits
        API / static
      libraryStore
        UUID ids
        atomic writes
        cache + pruning
      runtimeConfig
      maintenance job
      graceful shutdown
    Tooling
      CLI scan (compiled, folders, globs, junit)
      node:test suite
      GitHub Actions CI
      Docker non-root image (compiled server, no node_modules)
      GitHub Action (action.yml)
      release:check (version sync)
      CHANGELOG + release tags
```

```mermaid
flowchart LR
  subgraph Browser
    UI[AnalyzeApp] -->|raw JSON + rule policy| W[analysis.worker]
    W -->|parseCollection| P[ParsedCollection]
    P -->|runAudit| F[Finding list]
    F --> S[calculateScore]
    F --> R[createRepairPlan]
    F --> X[reportExport]
    UI --> RD[redactCollection]
  end
  subgraph Server
    PL[requestPipeline] --> H[/api/health/]
    PL --> C[/api/config/]
    PL --> L[/api/collections/]
    PL --> ST[static dist/]
    L --> LS[(data/library/*.json)]
  end
  UI -->|fetch with timeout| C
  UI -->|save / list / delete| L
  CLI[cli/postscope.ts] --> P
```

---

## 1. Repository layout

| Path | Contents |
|---|---|
| `src/lib/` | Framework-free analysis engine shared by the browser, the server, and the CLI |
| `src/workers/analysis.worker.ts` | Web Worker entry: `analyze` (`JSON.parse` → `parseCollection` → `runAuditDetailed`) and `audit` messages; keeps the full parsed collection per slot and returns a compact copy |
| `src/lib/iam/` | Identity analysis (V0.2.1): `types.ts` (profile model), `url.ts` (host and normalized path, request parameters), `fingerprints.ts` (platform table), `endpoints.ts` (endpoint classes), `profile.ts` (`buildIdentityProfile`), `signals.ts` (auto-enable check), `report.ts` (JSON section) |
| `src/lib/compare.ts`, `compareReport.ts` | Comparison of two analyzed collections and its text, Markdown and JSON renderers (see 2.8) |
| `src/pages/IdentityPage.tsx` | The Identity page (V0.2.12), a lazy page like the others |
| `src/pages/`, `src/components/` | React UI (pages, layout, shadcn-style primitives in `components/ui`) |
| `server/` | Node HTTP server and Vite dev/preview middleware |
| `cli/postscope.ts`, `cli/inputs.ts` | CI scanner; `inputs.ts` expands folders and globs and finds sibling environment files |
| `action.yml` | Composite GitHub Action (builds the CLI with esbuild, scans, writes SARIF and a job summary) |
| `dist-node/` | Build output of `npm run build:node` (gitignored): `cli.js` and `server.js` |
| `tests/` | `node:test` suites run through `tsx` (`npm test`) |
| `scripts/` | Demo collection generator, test runner, `release-check.mjs`, `bench.mjs` and `bench-baseline.json` (performance budgets) |
| `public/samples/` | Bundled sample collections, including `iam-access-management`, `iam-provisioning-governance` and `iam-privileged-access` (registered in `sampleCollections.ts`; `tests/iamSamples.test.ts` checks the findings each one demonstrates, that hosts are fictional and that sanitizing leaves no critical secret) |
| `docs/` | Architecture, deployment, security, IAM guide (`IAM.md`), design system, mindmaps |
| `mindmap/ROADMAP.md` | Release plan and conventions (one commit per version) |
| `CHANGELOG.md` | Shipped changes per version, newest first |

## 2. Analysis engine (`src/lib`)

All modules are pure TypeScript with relative imports only, so the same code runs in the browser, the Web Worker, Node (server redaction and policy), and the CLI.

### 2.1 Parser (`parser.ts`)

`parseCollection(json) → ParsedCollection`

| Concern | Behavior |
|---|---|
| Validation | Throws `Invalid Postman collection format` unless the root is an object with an `item` array |
| Malformed items | Non-object items, non-array folders, and nesting deeper than 100 levels are skipped and reported in `parseWarnings` (max 25) |
| Request IDs | Unchanged historical scheme: `folder/path/name`, duplicates suffixed `#2`, `#3`, … Findings and the repair engine key on these |
| Auth inheritance | Effective auth = request auth → nearest folder auth → collection auth (`inherit` / missing = defer). Exposes `auth`, `authSource`, `authOwnerPath`, `authFields`, `basicAuth` |
| Auth owners | Collection- and folder-level auth definitions in `authOwners` so leaks are found even when no request inherits them |
| Headers | Array form or raw `Key: value` string block; non-string values coerced. Disabled headers are kept separately in `disabledHeaders` (active `headers` is unchanged for existing consumers) |
| URLs | String or object form; `path` segments may be strings or `{ value }` objects; query from `url.query` (disabled entries go to `disabledQueryParams`) or parsed from raw |
| Bodies | Mode-aware: raw, urlencoded and form-data fields (`bodyFields`, file fields skipped; disabled fields in `disabledBodyFields`), GraphQL query + variables |
| Scripts | Request `event[]` → `scripts.prerequest/test` (disabled events in `scripts.disabledPrerequest/disabledTest`); collection/folder events → `ParsedCollection.scripts` with `disabled: true` when switched off |
| Saved responses | Up to 50 per request; headers, body (first 64 KB), original request headers (`disabledRequestHeaders` for disabled ones)/URL/query (`requestQuery`)/body (`requestBody`, 64 KB)/auth |
| TLS | `protocolProfileBehavior.strictSSL` inherited collection → folder → request (`tlsVerificationDisabled`) |
| Environments | `environment.ts`: `parseEnvironment` reads `values[]` of `*.postman_environment.json` / `*.postman_globals.json` (kind from `_postman_variable_scope` or the file name). `attachEnvironments` adds `ParsedCollection.environments` and `activeEnvironment` (unreadable files become parse warnings). `lookupVariableValue` resolves a key by selected environment, then collection, then globals |
| Descriptions | Collection `info.description`, folder and request descriptions (string or `{ content }`, 64 KB each) in `ParsedCollection.descriptions` with owner, item path and request id |
| Scoped variables | Folder and request `variable[]` in `ParsedCollection.scopedVariables` (scope, owner, item path) |
| Path variables | `url.variable[]` in `ParsedRequest.pathVariables` |
| Variables | `variables.ts`: names may contain dashes/dots/spaces; `{{$dynamic}}` names excluded |

### 2.2 Rule engine (`auditor.ts`, `rules.ts`, `severity.ts`)

- **Rule packs and compliance metadata** (`rulePacks.ts`, `ruleMetadata.ts`): every `RuleDefinition` has a `pack` (`core`, `iam-am`, `iam-iga`, `iam-pam`, `iam-platform`), `tags` and optional `references` (`nist80053`, `iso27001`, `cisV8`, `rfc`). The core metadata lives in `ruleMetadata.ts` so the original rule definitions stay untouched. `AuditOptions.rulePacks` is `{ enabled?, disabled? }`; `resolveEnabledPacks(settings, identityDetected)` runs `core`, every pack forced on, and every optional pack when `detectIdentitySignals` (`iam/signals.ts`: oauth2 helpers, identity hosts and paths) is true, minus packs forced off (off wins). `FindingCollector.build` skips rules of packs that did not run and `AuditResult.packs` lists the packs that ran. Settings come from `AUDIT_RULE_PACKS`, `--packs`, `.postscope.json` `rulePacks` and the Rules dialog (Auto, Always on, Off per pack); `parseRulePacks` parses `iam-am,-iam-pam`, `auto` and `none`.
- **Identity category and score:** `FindingCategory` gains `identity` (after `auth`, before `hygiene`). It counts toward the security score, and `ScoreBreakdown.categories.identity` is present only when at least one identity finding exists, so collections without identity content never show a perfect identity score.
- `rules.ts` is the registry: id, title, description, recommendation, default severity, category, CWE, OWASP. Titles of the original rules are unchanged.
- `runAudit(parsed, options?)` feeds a `FindingCollector`: each rule records affected request IDs and **masked evidence** (`{ requestId?, location, preview }`, de-duplicated, max 100 per finding).
- `build(options)` applies `disabledRules` and `severityOverrides`, then sorts by severity (stable, registry order).
- `Finding.id === Finding.ruleId`: stable and unique per run (the old `Date.now()` suffix was removed).
- `sanitizeAuditOptions` normalizes untrusted policy input (localStorage, server env).
- `KNOWN_SECRET_PATTERN` only reports requests no keyword rule already flagged, to avoid double counting.
- **Disabled entries** (Postman keeps them in the export) go through the same secret rules as active ones; evidence locations end with ` (disabled)`. `MISSING_AUTH`, `EMPTY_HEADERS` and the other hygiene checks only look at active entries, so a disabled `Authorization` header never counts as protection.
- **Variable integrity** (`variableUsage.ts`, `checkVariableIntegrity`): `analyzeVariableUsage` collects references per request and place (URL, headers, path variables, body, auth, `pm.*.get('x')` and `pm.variables.replaceIn('{{x}}')` in request, folder and collection scripts), the definitions (enabled collection variables, folder and request variables visible to the request, the selected environment, globals, `pm.*.set('x', ...)` in any script, `pm.iterationData.get` names) and the unused collection variables. `{{$dynamic}}` names are ignored and disabled entries only count as usage. `UNDEFINED_VARIABLE` (warning) is downgraded to info for the run when no environment is loaded or a script sets variables with computed names, and its description says why; a user severity override still wins (`FindingCollector.setSeverity`). `UNUSED_COLLECTION_VARIABLE` (info, hygiene) skips empty `baseUrl`/`apiKey`/`token` starter placeholders. The Overview variables card uses the same function, so counts match the findings.
- **Occurrences, suppressions and baselines** (`occurrences.ts`, `suppressions.ts`, `baseline.ts`, `projectConfig.ts`, `sha256.ts`): an occurrence is one evidence entry or one affected request without evidence, fingerprinted as `sha256(ruleId | requestId | evidence.location)` (previews are left out so rotating a secret keeps the fingerprint; `sha256.ts` is a small synchronous implementation because the engine also runs in the worker). `splitFindingByOccurrence` splits a finding into kept and matched occurrences, adjusting `affected`, `evidence` and a leading request count in the description. `runAuditDetailed` returns `{ findings, suppressed }`; `runAudit` returns the active findings only, so scoring, `--fail-on`, repair and the pages are unchanged. Suppressions come from `AuditOptions.suppressions` (config) and from `postscope-ignore` lines in collection, folder and request descriptions; they are matched per occurrence, expire at the end of the `expires` day (UTC, clock injectable with `AuditOptions.now`), and expired or malformed ones add `SUPPRESSION_EXPIRED` / `SUPPRESSION_INVALID` (info, hygiene). The baseline (`version: 1`, sorted entries of fingerprint, rule id, request id and location, no values) is applied by the CLI after suppressions.
- **`SECRET_IN_ENVIRONMENT`** (`findLeakedEnvironmentVariables`, critical): same credential test as collection variables (credential-like name, `type: secret`, provider token) for every loaded environment and globals file, including disabled entries (labelled `(disabled)`). Evidence `environment "X" variable key` / `globals "X" variable key`; requests referencing the variable are listed as affected. `resolveLeadingVariable` now goes through `lookupVariableValue`, so `INSECURE_HTTP` follows the selected environment. There is no automatic repair (the secret is not in the collection JSON): the fix is manual and points to the sanitized environment export.
- **Basic tokens** (`checkHeaderList`): an `Authorization: Basic` value is decoded. A variable or placeholder password (for example the base64 of `svc:{{password}}`) is not a leak and raises nothing; a literal password reports `HARDCODED_TOKEN` with `basic credentials for user s••••••` (and `(Mailgun API key)` for `api:key-<32 hex>`). Values that do not decode keep the old behavior. `X-Vault-Token` is now treated like the other token headers.
- **`HIGH_ENTROPY_LITERAL`** (`checkHighEntropy`, runs last): literal values in credential positions (sensitive header names except `Cookie`, sensitive query params, form fields and JSON body fields) that qualify as `isHighEntropyLiteral` and were not already reported at the same location by a secret rule, and that are not provider tokens. Readable Basic tokens are skipped. No repair exists for it (manual review).
- **URL and auth rules** (`urlHostname`, `hasCredentialsOutsideAuthHelper`): `HARDCODED_BASEURL` fires for `http(s)://` URLs whose authority has no `{{variable}}` (a variable later in the URL does not count; any leading variable name counts). `HARDCODED_ENV_URL` tests the hostname only, split on `.` and `-` labels (`prod`, `production`, `stg`, `staging`, `stage`, `dev`, `develop`, `qa`, `uat`, `preprod`, `sandbox`, `test`, `int`) plus `localhost`; path segments such as `/v1/prod/items` are ignored, variables in the path do not suppress it, and the evidence shows the host. `MISSING_AUTH` (mutation method, effective auth `noauth`) is suppressed by an enabled sensitive header (not CSRF/XSRF), a cookie, a credential-like query parameter (literal or variable) or a request, folder or collection pre-request script that sets `Authorization` (`pm.request.headers.add|upsert`, `pm.request.auth =`); its evidence is the route (`POST /v1/users`).
- **Script literals** (`scriptSecrets.ts`): one scanner returns each credential literal with its exact range, so the auditor (`SECRET_IN_SCRIPT` evidence) and redaction (replacement) agree. Covered: `pm.*.set('sensitiveKey', 'literal')`, `const/let/var` assignments and object properties with credential-like names, `Authorization` / `Proxy-Authorization` / `Cookie` literals (value must start with an auth scheme or be a long token; scheme is kept when redacting), `{ key: 'Authorization', value: '...' }` pairs in either order (`pm.request.headers.add|upsert`, `pm.sendRequest` header arrays, `pm.request.auth` bearer entries), `pm.request.headers.add('Name: value')`, `btoa('user:literal')` and `Buffer.from('user:literal').toString('base64')`, plus provider token formats. Template strings with `${...}`, variables, `pm.environment.get(...)` concatenations and non-credential names are ignored. All regexes are linear and line-bounded.
- **Descriptions** (`descriptions.ts`): provider token formats plus `key: value` / `key=value` fragments whose key is credential-like and whose value contains a digit or symbol (so prose such as `token: required` is ignored) and `Authorization: Bearer ...` examples. Provider tokens report as `KNOWN_SECRET_PATTERN`, fragments as `HARDCODED_SECRET`, with location `description (collection)`, `description (folder "X")` or `description` (request). Text over 64 KB is scanned in chunks when sanitizing.
- **Scoped variables** reuse the collection variable test (`findLeakedScopedVariables`) and report under `SECRET_IN_COLLECTION_VARIABLE` as `folder variable key (folder "X")` / `request variable key`. Path variables with credential-like names report under `SECRET_IN_QUERY` as `path variable key`.
- **Saved example requests**: the original request query and body go through the same classifiers as live requests and report under `SECRET_IN_SAVED_RESPONSE` (`original request body password`).
- **Body scanning:** JSON bodies are parsed with `parseTemplatedJson` (`jsonBody.ts`), which swaps unquoted `{{var}}` tokens for quoted `{{token}}` strings, parses, and can `restore` the original tokens after re-serializing (linear, string-aware, tokens limited to 200 chars). Bodies that are not JSON go through `scanRawBodyFields` (`rawBody.ts`): `key=value` pairs, `<password>literal</password>` XML elements (namespaces allowed) and `"key": "value"` fragments. Every candidate is classified by `classifyBodySecret`, so evidence is precise (`raw body Password`). The old whole-body keyword heuristic was removed.
- Shared helpers exported for the repair and redaction engines: `classifyBodySecret`, `isQuerySecret`, `findLeakedCollectionVariables`, `AUTH_HEADER_SCHEME`, `TOKEN_HEADER`, `SESSION_COOKIE`, `plaintextOrigin`, `resolveLeadingVariable`.

| Category | Rules |
|---|---|
| secrets (critical) | `SECRET_IN_ENVIRONMENT`, `HARDCODED_PASSWORD`, `HARDCODED_TOKEN`, `HARDCODED_API_KEY`, `HARDCODED_SECRET`, `HARDCODED_AUTH_CREDENTIAL`, `SECRET_IN_QUERY`, `CREDENTIALS_IN_URL`, `SECRET_IN_SCRIPT`, `SECRET_IN_COLLECTION_VARIABLE`, `SECRET_IN_SAVED_RESPONSE`, `KNOWN_SECRET_PATTERN` |
| secrets (warning) | `SECRET_LOGGED_IN_SCRIPT`, `HIGH_ENTROPY_LITERAL` |
| variables | `HARDCODED_BASEURL`, `HARDCODED_ENV_URL`, `UNDEFINED_VARIABLE` (warning, informational when uncertain), `NO_COLLECTION_VARIABLES` (info) |
| auth | `MISSING_AUTH` (API key, cookie, query credential and auth script aware), `BASIC_AUTH_PLAINTEXT`, `INSECURE_HTTP`, `TLS_VERIFICATION_DISABLED` (warning), `INCONSISTENT_AUTH` (info) |
| identity (`iam-platform`, V0.2.10) | `MIXED_TENANT_ENVIRONMENTS`, `DEPRECATED_IDENTITY_API` (warning); `TENANT_IDENTIFIER_HARDCODED` (info, category variables) |
| identity (`iam-pam`, V0.2.9) | `PRIVILEGED_ROLE_ASSIGNMENT`, `MFA_POLICY_WEAKENING` (warning), `CREDENTIAL_MINTING_ENDPOINT` (info, warning with a saved response) |
| identity (`iam-pam`, V0.2.8) | `PAM_RETRIEVED_SECRET_CAPTURED`, `PAM_VAULT_TOKEN_LITERAL`, `PAM_ROOT_TOKEN_USAGE` (critical), `PAM_RETRIEVAL_WITHOUT_REASON`, `PAM_PRIVILEGED_ACCOUNT_LITERAL` (warning), `PAM_CHECKOUT_WITHOUT_CHECKIN` (info), `PAM_SAFE_ADMIN_CHANGE` (info, warning for full grants) |
| identity (`iam-iga`, V0.2.7) | `PII_IN_SAVED_RESPONSE`, `CERTIFICATION_BULK_APPROVE` (warning), `PII_IN_REQUEST_BODY`, `GOVERNANCE_SELF_APPROVAL` (info) |
| identity (`iam-iga`, V0.2.6) | `JML_LEAVER_NOT_COVERED`, `LEAVER_DELETE_WITHOUT_DISABLE`, `LEAVER_SESSION_NOT_REVOKED` (info) |
| identity (`iam-iga`, V0.2.5) | `SCIM_BULK_DESTRUCTIVE`, `SCIM_PRIVILEGE_PATCH` (warning, info when no admin literal), `SCIM_UNBOUNDED_LIST`, `SCIM_CONTENT_TYPE`, `SCIM_SCHEMA_MISMATCH` (info) |
| identity (`iam-am`, V0.2.2 to V0.2.4) | `OAUTH_TOKEN_ENDPOINT_HTTP`, `OAUTH_TOKEN_IN_URL`, `JWT_ALG_NONE`, `SAML_ASSERTION_CAPTURED` (critical), `JWT_LONG_LIVED`, `JWT_SENSITIVE_CLAIMS`, `ID_TOKEN_AS_BEARER`, `SAML_IDP_METADATA_HTTP` (warning), `JWT_EXPIRED_STORED`, `SESSION_COOKIE_FLAGS`, `TOKEN_REVOCATION_NOT_COVERED` (info), `OAUTH_IMPLICIT_GRANT`, `OAUTH_PASSWORD_GRANT`, `OAUTH_PKCE_MISSING`, `OAUTH_PKCE_PLAIN`, `OAUTH_REDIRECT_URI_UNSAFE`, `OAUTH_BROAD_SCOPE` (warning), `OAUTH_STATE_MISSING`, `OAUTH_CLIENT_SECRET_POST` (info). The other identity packs follow in later releases |
| hygiene (info) | `MISSING_DESCRIPTION`, `EMPTY_HEADERS`, `DUPLICATE_REQUEST_NAMES`, `PLACEHOLDER_REQUEST_NAMES`, `ROOT_LEVEL_REQUESTS`, `DEEP_FOLDER_NESTING`, `GET_WITH_BODY`, `UNUSED_COLLECTION_VARIABLE`, `SUPPRESSION_EXPIRED`, `SUPPRESSION_INVALID` |

### 2.3 Secret detection (`secretPatterns.ts`, `authSchemes.ts`)

| Function | Purpose |
|---|---|
| `SECRET_PATTERNS` / `findSecretPatterns` | 32 provider formats: AWS, GitHub, GitLab, Slack token + webhook, Stripe live, Google, Anthropic, OpenAI, SendGrid, Twilio, npm, Azure storage, JWT, private keys, connection strings, plus (V0.1.33) Microsoft Entra ID client secrets (`Q~`), Okta `SSWS` tokens, HashiCorp Vault `hvs.`/`hvb.`/`hvr.` tokens, Postman `PMAK-`, Atlassian `ATATT3`, Shopify `shp*_`, DigitalOcean `do*_v1_`, Docker Hub `dckr_pat_`, Grafana `glsa_`/`glc_`, Hugging Face `hf_`, Databricks `dapi`, PyPI `pypi-AgE`, Square `sq0atp-`/`sq0csp-`/`EAAA`. Linear regexes; inputs over 512 KB scanned partially. Legacy Vault `s.` tokens and Mailgun `key-` values are only recognized in header context (`X-Vault-Token`, Basic `api:key-...`) because the bare shapes are too common |
| `decodeBasicCredentials`, `maskUsername` | Reads `Authorization: Basic <base64>` into `user:password` (UTF-8, URL-safe alphabet accepted) for the header rule and for redaction |
| `shannonEntropy`, `isHighEntropyLiteral` | Bits per character; a literal qualifies at 20+ characters and 3.5+ bits, without whitespace, not a UUID, URL or placeholder, and not pure hex under 32 characters (an auth scheme prefix is ignored) |
| `isSensitiveKey` | Credential-like names (`password`, `client_secret`, `apiKey`, `sessionId`, …) minus false positives (`bypass`, `tokenUrl`, `token_type`, `pageToken`, `passwordPolicy`) |
| `isSensitiveHeader` | Known credential headers plus `isSensitiveKey` |
| `isLikelySecretValue` | Non-empty, not a variable, not a placeholder (`<string>`, `changeme`, `your-…`, `demo-…`) |
| `maskSecret`, `evidencePreview`, `redactSecretsInText` | Display masking (keeps auth scheme, first 4 chars only for long values, length hint) |
| `AUTH_SECRET_FIELDS`, `getAuthEntries` | Secret fields per Postman auth type; reads v2.1 arrays and v2.0 objects |

### 2.4 Scoring (`scorer.ts`, `requestFindings.ts`)

**Scoring model v2** (`scoreModel: 2` in reports; `SCORE_MODEL` in `scorer.ts`):

| Piece | Rule |
|---|---|
| Weights | `critical=20, warning=8, info=2` by default; override with `SCORE_WEIGHTS` (server, sent through `/api/config` and applied with `setActiveScoreWeights`) or CLI `--weights`; each value 0 to 100, invalid entries ignored |
| Penalty per finding | `weight * (1 + log2(affectedCount))`, capped per rule at `weight * 1.75` (critical, 35 by default), `weight * 1.875` (warning, 15) and `weight * 2` (info, 4). `affectedCount` is the number of affected requests; collection-level findings use their evidence count, at least 1 and at most 8 |
| Security score | `100 - sum(penalties)` over the secrets, variables and auth categories, clamped to 0 to 100 |
| Hygiene score | Same formula over the hygiene category only, so hygiene notes can no longer lower the security score |
| Headline `total` | `round(0.85 * security + 0.15 * hygiene)`; grade A at 90, B 75, C 55, D 35, else F |
| Categories | Each category score is `100 - sum(penalties of that category)` |
| `penalties[]` | Every finding with rule id, severity, category, affected count and points, largest first; shown on the Score page and included in the JSON report |
| Per-request health | `requestHealthScore` keeps the flat table (one request is one affected request, each finding costs its weight once) |
| `--min-score` | Compares against the headline `total`; scores differ from model 1, so CI thresholds set before V0.1.36 may need adjusting |

Properties covered by tests: more affected requests never raise the score, scores stay within 0 to 100, weights override the defaults, and hygiene never affects `security`.

### 2.5 Repair engine (`repairEngine.ts`)

- `createRepairPlan` maps each finding to a fix by **rule id** (`KIND_BY_RULE`), falling back to title matching for findings without a rule id.
- `applyRepairPlan` deep-clones the raw collection, runs the selected patchers, ensures referenced collection variables exist, and returns `applied` / `skipped` with reasons.

| Kind | Patch |
|---|---|
| `hardcodedBaseUrl`, `environmentUrl` | Each literal origin → its own collection variable. `buildOriginVariableMap` ranks origins by request count: the most frequent keeps `baseUrl`, the others are named from the first host label (`auth.example.com` → `authBaseUrl`, collisions get `2`, `3`, ...). An existing `baseUrl` variable keeps its meaning (reused only for the origin it points at). The map is stored on the fix (`originVariables`) and listed in its description. URLs are split as written (never through `new URL`), so `{{vars}}` in paths and the `#hash` survive; object URLs get `host` replaced and `protocol`/`port` removed, `path`, `query` and `variable` kept |
| `hardcodedAuthToken` | Authorization (any scheme), token headers, session cookies → variables (disabled headers included) |
| `hardcodedApiKey` | API key headers → `{{apiKey}}` |
| `basicAuthCredentials` | Finds the **effective** auth owner (request/folder/collection) and patches it once |
| `authHelperSecrets` | Walks collection, folder, and request auth; secret fields → `{{token}}`, `{{clientSecret}}`, … |
| `bodySecrets` | Password headers, JSON bodies (indentation preserved, unquoted `{{vars}}` kept), XML/form-like raw bodies (value replaced in place), urlencoded/form fields → `{{fieldName}}` (disabled entries included, they stay disabled) |
| `querySecrets` | Raw URL and `query[]` kept in sync |
| `secretVariables` | Clears leaked collection variable values and leaked folder/request variable values (targeted by item path) |
| `insecureHttp` (high risk) | `http`→`https`, `ws`→`wss`, including the collection variable behind a leading `{{baseUrl}}` |
| `tlsVerification` | Removes `strictSSL: false` along the item chain |
| `emptyHeaders`, `collectionVariables`, `missingDescription` | As before |
| `undefinedVariables` (low risk, not selected) | Adds an empty collection variable for every referenced but undefined name |

#### Identity repairs (`iam/repairs.ts`)

New fix kinds in `repairEngine.ts`: `oauthPkce`, `oauthState`, `tenantVariables` and `scrubCaptured`. `KIND_BY_RULE` maps `OAUTH_PKCE_MISSING` and `OAUTH_PKCE_PLAIN` to `oauthPkce`, `OAUTH_STATE_MISSING` to `oauthState`, `TENANT_IDENTIFIER_HARDCODED` to `tenantVariables`, and the SAML, retrieved secret and JWT rules to `scrubCaptured`. `buildFixForFinding` returns an auto fix only when the repair can work: `oauthPkce` needs an OAuth 2.0 helper on `authorization_code` (or `plain` PKCE) somewhere in the collection (`hasUpgradableOauthHelper`), `tenantVariables` re-derives the identifiers from the affected requests (`tenantReplacementsFor`, because evidence is masked) and plans the variables with their current values, and `scrubCaptured` needs evidence located in a saved example. Everything else falls back to manual: `IDENTITY_GUIDANCE` supplies the migration text for implicit and password grants, broad scopes and request-style PKCE. Patchers: `patchOauthPkce` edits the real helper entry arrays (collection, folder and request level), `patchOauthState` appends to string and object URLs before any fragment and is idempotent, `patchTenantIdentifiers` rewrites `raw`, `host` and `path` of URL objects, `patchCapturedSecrets` runs `scrubCapturedText` (JWTs, `SAMLResponse` values that decode to an assertion, and JSON secret leaves or bare retrieved values) over saved response bodies, response and original request headers and original request bodies. Risk and defaults: PKCE medium and off, state low and off, tenant variables medium and off, captured credentials high and on.

### 2.6 Redaction (`redaction.ts`)

`redactCollection(json) → { json, redactedCount }` returns a sanitized deep copy. Request-side credentials become `{{variables}}` (runnable after setting values); scripts, saved responses, and free text get `{{REDACTED}}`; collection variable values are emptied. `redactedCount` counts each removed secret once (query array entries and their raw URL copy are not double counted; a string URL counts every credential pair). `redactEnvironment` empties credential values in an environment or globals export (names, keys, types and `enabled` flags are kept). Script literals are replaced in place with `{{REDACTED}}` (the exec lines are scanned as one source so multi-line objects are covered; line count is preserved). Raw bodies are edited structurally when they are JSON (indentation and unquoted variables preserved) and field by field otherwise (XML elements, `key=value` pairs). Descriptions (collection, folder, request, URL path variable docs) get `{{REDACTED}}` in place of credentials, folder and request `variable[]` values are emptied like collection variables, and path variable values with credential-like names become `{{name}}`. It is idempotent. Disabled headers, query params, form fields and events are scrubbed like active ones. Used by the "Sanitized copy" export, the CLI `--sanitize`, and server-side `LIBRARY_REDACT_SECRETS`.

### 2.7 Reports (`reportExport.ts`)

Reports receive `suppressed` and `baselined` in `ReportContext`: JSON adds `occurrences` (fingerprints) per finding, a `suppressed` list and `baseline.hiddenOccurrences`; SARIF results carry `postscope/v1` (kept for existing alerts) and `postscope/v2` (occurrence) fingerprints and suppressed results get `suppressions` (`inSource` for inline, `external` for config); Markdown has a Suppressed section.

`buildJsonReport`, `buildSarifReport`, `buildMarkdownReport` and `buildHtmlReport` (`htmlReport.ts`). Only masked evidence is included. `safeFileStem` produces filesystem-safe names.

| Piece | Behavior |
|---|---|
| Identity and compliance | `iam/appendix.ts` turns the profile into `AppendixTable`s (platforms, OAuth clients, scopes, tokens, joiner mover leaver, privileged operations, credential retrievals, SCIM) that the Markdown and HTML builders render, and `buildIdentityInventoryCsv` writes `identity-inventory.csv` (`csvCell` prefixes a quote to cells that start with `=`, `+`, `-`, `@`, tab or CR). `compliance.ts` has `COMPLIANCE_FRAMEWORKS`, `controlsOf`, `groupByControl` (controls in natural order, worst finding first) and `complianceRows`. `ReportContext.compliance` adds a per-control section to Markdown and HTML and the `compliance` object to JSON (schema updated); the SARIF run gets `properties.identity` with platform ids, endpoint, client and privileged operation counts. `ReportFormat` gains `identity-csv`; CLI `--compliance` and `--format identity-csv`; the export menu shows the CSV item when the collection has an identity profile |
| JSON | `reportVersion: 2` (`REPORT_VERSION`), `score` with `scoreModel` and `penalties`, `occurrences` per finding, `suppressed`, `baseline`. The contract is `docs/schemas/postscope-report.v2.schema.json` (draft-07); `tests/reportsV2.test.ts` validates generated reports with the small validator in `tests/schema.ts` and checks that drift is rejected. Add fields only with a version bump or as optional properties |
| Evidence pointers | `ParsedRequest.pointer` is the JSON pointer of the raw item (`/item/0/item/3`). `attachEvidencePointers(rawJson, parsed, findings)` maps each evidence location (`header X`, `query k`, `body field k`, `... script`, `saved response "X"`, descriptions, auth owners, collection variables, ...) to a pointer such as `/item/0/item/3/request/header/1/value`, falling back to the request. It runs at report time on the raw file (CLI and export), not during the audit, and pointers never enter fingerprints |
| `jsonPositions.ts` | `locatePointers(text, wanted)` maps pointers to `{ line, column }` in one pass over the original text. Memory is proportional to nesting depth (subtrees that cannot contain a wanted pointer are skipped), CRLF, LF and CR are handled, columns count UTF-16 code units, and malformed input never throws |
| SARIF 2.1.0 | Rule catalog with `security-severity`; one result per finding and affected request; `region.startLine/startColumn` when `sourceText` and a pointer are available; `columnKind: utf16CodeUnits`; `invocations[0].executionSuccessful`; `automationDetails.id` (`postscope/<collection>/<date>`); a `toolExecutionNotifications` warning when more than 5000 results were dropped; `partialFingerprints` `postscope/v1` and `postscope/v2`; `suppressions` on suppressed results |
| HTML | One document (`renderHtmlReports` accepts several collections): inline CSS with light/dark and print styles, no scripts, no external requests, no event handlers. Every dynamic string goes through `escapeHtml`. Sections: summary cards, findings by severity with score impact, suppressed, environments, parse warnings |

### 2.7.1 Identity profile (`src/lib/iam/`)

`buildIdentityProfile(parsed)` returns `{ platforms, endpoints, oauthClients, scopes, grants, tokens }`. It is static: no network, no signature checks, and nothing in it is a secret (client ids keep four characters, token previews use `maskSecret`). `runAuditDetailed` builds it when `detectIdentitySignals` is true or an identity pack is forced on, and stores it on `parsed.identity` only when it is not empty, so every audit (for example after another environment is selected) starts from fresh hosts. The scorer adds `categories.identity` when the profile or an identity finding exists.

| Piece | Behavior |
|---|---|
| `url.ts` | `splitUrl` resolves a leading `{{variable}}` through the selected environment, collection variables and globals (three levels), returns host, port and a normalized path with variables and `:params` replaced by `*`; an unknown host stays unknown (`hostVariable`). `requestParams` merges query, form and top-level JSON fields by lowercase name (the query wins) |
| `fingerprints.ts` | `PLATFORM_FINGERPRINTS`: 17 platforms (Okta, Entra ID, Auth0, Ping, ForgeRock, Keycloak, SailPoint, Saviynt, One Identity, Omada, CyberArk, BeyondTrust, Delinea, Vault, AWS, Azure and Google Cloud IAM) with host, strong path, path, header, token shape, port, variable name and auth helper signals. Per request the weights are host 0.6, strong path 0.5, header 0.5, token 0.5, path 0.3, auth helper 0.3, port 0.2, variable name 0.15; at least 0.5 is needed. Platform confidence is the best request score plus 0.04 per extra request (max +0.2). Several platforms per collection are normal |
| `endpoints.ts` | `classifyEndpoint(context)` returns one class (`oauth.token`, `oauth.authorize`, `oauth.par`, `oauth.device`, `oauth.introspect`, `oauth.revoke`, `oidc.*`, `saml.*`, `scim.*`, `iga.*`, `admin.*`, `pam.*`, `vault.*`, `cloud-iam.*` or `unknown`) from the method, normalized path, host and parameter names; the first matching rule wins and values are never read. AWS actions come from `Action=` or `X-Amz-Target` |
| `profile.ts` | OAuth clients from oauth2 auth helpers (`grant_type`, `challengeAlgorithm`, `client_authentication`, `scope`, `redirect_uri`, token and auth URLs; inherited helpers are one client per owner) and from authorize, token, PAR and device requests (`response_type`, `grant_type`, `client_id`, `client_secret`, `client_assertion`, `code_challenge(_method)`, `code_verifier`, `redirect_uri`, `scope`). Authorize and token requests with the same client id merge. `pkce` is `S256`, `plain` (a challenge without a method is plain, RFC 7636), `present`, `absent` or `not-applicable`. Literal tokens in `Authorization`, `X-Vault-Token`, auth helpers and collection variables are inventoried by kind (`jwt`, `okta-ssws`, `vault-token`, `ps-auth`, `entra-client-secret`, `bearer-opaque`) with masked previews |
| JSON report | `identityReportSection` adds an `identity` object (platforms, endpoint counts and list, OAuth clients, scopes, grants, token previews) described by the schema; it is absent when the profile is empty |

### 2.7.2 Identity rules (`iam/rules.ts`, `iam/ruleIds.ts`, `iam/checks.ts`, `iam/oauth.ts`)

Identity rule definitions live in `iam/rules.ts` and their ids in `iam/ruleIds.ts` (`IAM_RULE_IDS`), which `rules.ts` folds into `RuleId`, so the registry and the `RuleId` type stay in step (a test checks both lists). `runIdentityChecks(parsed, profile, out, packs)` runs after the core checks and only when the audit built a profile; each pack's checks only read the profile and the requests, through the small `FindingSink` interface that `FindingCollector` implements. Every identity rule uses category `identity`, has a pack, tags, CWE and OWASP where one applies, and NIST SP 800-53, ISO/IEC 27001 and RFC references.

| Rule | How it decides |
|---|---|
| `OAUTH_IMPLICIT_GRANT`, `OAUTH_PASSWORD_GRANT` | OAuth client grant from `response_type` (`token`, or `id_token` without `code`) or `grant_type`, and from the oauth2 helper (`implicit`, `password_credentials`) |
| `OAUTH_PKCE_MISSING` | Authorization code client with PKCE `absent` and client authentication `none` (no secret). A merged authorize and token pair with `code_verifier` counts as protected; confidential clients are skipped |
| `OAUTH_PKCE_PLAIN` | `code_challenge_method=plain`, a challenge without a method (RFC 7636 default), or helper `challengeAlgorithm: plain` |
| `OAUTH_REDIRECT_URI_UNSAFE` | `unsafeRedirectReason`: wildcard, user info, `http:` to a non-local host (`isLocalHost` now lives in `localHost.ts`), or a URL in `url`, `redirect`, `next`, `return`, `continue`, `dest`, `target`, `goto` parameters. Evidence drops the query string |
| `OAUTH_STATE_MISSING` | Authorize or PAR request with `response_type` but no `state`, no `code_challenge` and no OpenID `nonce` |
| `OAUTH_TOKEN_ENDPOINT_HTTP` | `oauth.token`, `oauth.introspect`, `oauth.revoke` endpoints whose resolved scheme is `http` and host is not local. It adds to `INSECURE_HTTP` for the same request |
| `OAUTH_TOKEN_IN_URL` | `access_token`, `id_token` or `code` with a literal value in the query or fragment of a request URL or a saved example's original request; skipped when `SECRET_IN_QUERY` already reported the same location |
| `OAUTH_BROAD_SCOPE` | `broadScopeReason`: generic wildcard and `admin`, `:admin`, `.manage` endings, Entra, Okta, Auth0 and Google catalogs, `*.ReadWrite.All`, and `.default` on clients without a secret |
| `OAUTH_CLIENT_SECRET_POST` | Client authentication `client_secret_post` (a `client_secret` body field, or helper `client_authentication: body`) |

Request-level clients report their requests as affected. A helper defined on the collection or a folder is collection-level evidence (`oauth2 helper grant (collection)`) so one inherited helper does not mark every request. Clients are merged by platform, client id and grant, so the same client id used with two flows stays two clients. `detectIdentitySignals` also looks at OAuth parameters in URLs and form bodies, and the audit attaches the profile whenever identity is detected, even when it is empty.

### 2.7.3 JWT inspection (`iam/jwt.ts`, `iam/jwtChecks.ts`, `components/TokenInspector.tsx`)

`inspectJwt(token, now)` base64url-decodes the header and payload (`atob` plus `TextDecoder`, so it runs in the browser, the worker and Node), refuses tokens over 16 KB, never verifies a signature and returns only derived data: algorithm, type, masked key id, issuer host, expiry, lifetime, whether the token looks like an ID token (`nonce`, `at_hash`, `c_hash` or `typ` ID) or a refresh token (`typ` Refresh or Offline), the personal and privilege claim names, and every claim with a masked preview (`maskClaim`: emails `j•••@•••`, phone numbers keep two digits, arrays `[N values]`, identifiers four characters, scopes listed because they are metadata). `collectJwts(parsed)` finds JWT-shaped values (at most five per value, 200 per collection) in request headers (including disabled ones), request-level auth helpers, query, form and raw bodies, saved examples (body, headers, original request headers and auth), folder and collection auth helpers (scanned once, not per request) and variables.

| Rule | Decision |
|---|---|
| `JWT_ALG_NONE` (critical) | Header `alg` is `none` in any case |
| `JWT_LONG_LIVED` (warning) | No `exp`, or `exp - iat` over 24 hours; ID tokens and refresh tokens are skipped because their lifetime is a different matter |
| `JWT_SENSITIVE_CLAIMS` (warning) | Any personal claim (`email`, `name`, `phone_number`, `address`, `upn`, ...) or privilege claim (`roles`, `groups`, `wids`, `entitlements`, `permissions`, `realm_access`, ...). `scp` and `scope` are shown in the inspector but do not raise the rule |
| `ID_TOKEN_AS_BEARER` (warning) | An ID-token-shaped JWT in an `Authorization: Bearer` header or bearer auth helper of a request that is not an `oidc.userinfo` endpoint |
| `JWT_EXPIRED_STORED` (info) | `exp` is before `AuditOptions.now` (default now) |

`runIdentityChecks` now takes a context with the clock. A JWT in a header or auth helper is also an identity signal, so the packs switch on for collections that only store a token. The request details dialog adds Details and Token tabs only when the request holds a JWT.

### 2.7.4 SAML, sessions and revocation (`iam/saml.ts`, `iam/revocation.ts`)

| Rule | Decision |
|---|---|
| `SAML_ASSERTION_CAPTURED` (critical) | `findSamlAssertions(request)` reads `SAMLResponse` from body fields, query parameters, the raw body (`SAMLResponse=...`, JSON or HTML `<input name="SAMLResponse" value="...">`) and saved examples (response body, original request body and URL). The value is URL-decoded, base64-decoded (first 256 KB at most) and must contain an `Assertion` element; a response that carries only an error status is not reported. Evidence is `SAML assertion (N characters), issuer host`, nothing from the assertion itself. HTTP-Redirect (deflate) bindings are not inflated |
| `SAML_IDP_METADATA_HTTP` (warning) | `saml.sso` or `saml.acs` endpoints (now including `/adfs/ls`, `/FederationMetadata/` and `/<tenant>/saml2`) whose resolved scheme is `http` and host is not local |
| `SESSION_COOKIE_FLAGS` (info) | `Set-Cookie` headers and Postman `cookie` entries of saved examples whose name looks like a session or token cookie (`session`, `sess`, `sid`, `token`, `auth`, `jwt`) and that lack `Secure`, `HttpOnly` or `SameSite`. The parser keeps only the cookie name and flags (`ParsedSavedResponse.cookies`), never the value |
| `TOKEN_REVOCATION_NOT_COVERED` (info) | `checkRevocationCoverage(profile)`: platforms with an `oauth.token` endpoint and no `oauth.revoke`, `oidc.logout` or `session.terminate` endpoint. An endpoint with no detected platform covers every platform. Collection-level evidence per platform (`token requests for Okta Workforce Identity`); nothing is reported when no token endpoint exists |

New endpoint class `session.terminate`: `DELETE` on `/sessions` or `/users/{id}/sessions`, `revokeSignInSessions`, `revokeSessions` and `/users/{id}/logout` (also used by the leaver checks in V0.2.6). A `SAMLResponse` parameter is an identity signal.

### 2.7.5 SCIM provisioning (`iam/scim.ts`)

`checkScim` runs for the `iam-iga` pack over the `scim.*` endpoints of the profile. Bodies are read with `parseTemplatedJson`, so unquoted `{{variables}}` still parse, and nothing from a body is copied into evidence except operation names, attribute names and counts. `addToScimInventory` fills `IdentityProfile.scim` (one `ScimTarget` per host or host variable: resources, request count per method, request ids) while the profile is built; the JSON report has the same list under `identity.scim`.

| Rule | Decision |
|---|---|
| `SCIM_BULK_DESTRUCTIVE` (warning) | A `/Bulk` body with any `DELETE` operation, or 20 or more operations and no `failOnErrors` |
| `SCIM_UNBOUNDED_LIST` (info) | `GET` on a path ending in `/Users` or `/Groups` with no `filter`, `count` or `startIndex` parameter |
| `SCIM_PRIVILEGE_PATCH` (warning or info) | `PATCH` operations whose `path` (filters and URN prefixes stripped) or value keys are `roles`, `entitlements`, `groups`, `members` or `active`. The rule is a warning for the run when a non-`remove` operation carries a literal value that names an administrative role or group (`admin`, `administrator`, `owner`, `root`, `superuser`, `privileged`, plural forms included), otherwise info (`FindingCollector.setSeverity`; a user override still wins) |
| `SCIM_CONTENT_TYPE` (info) | `POST`, `PUT` and `PATCH` with a body and a Content-Type that is missing or not `application/scim+json` |
| `SCIM_SCHEMA_MISMATCH` (info) | JSON body whose `schemas` lacks the User, Group, PatchOp or BulkRequest URN (case-insensitive). Paths under `/scim/v1` are skipped because SCIM 1.1 uses other URNs |

`detectIdentitySignals` and the profile now resolve a leading `{{variable}}` first, so `{{scimBase}}/Users` with `scimBase` set to a `/scim/v2` URL counts as SCIM.

### 2.7.6 Joiner, mover, leaver (`iam/lifecycle.ts`)

`classifyLifecycle(context, request)` returns a stage and an action: `joiner/create`, `mover/attribute-update|group-change|role-change`, `leaver/disable|remove-access|revoke|delete`. It only applies to requests that belong to an identity platform or a SCIM endpoint, so an ordinary `DELETE /users/{id}` is ignored. Revocations come from the endpoint classes (`session.terminate`, `oauth.revoke`, `oidc.logout`) and Okta `clear_sessions`. Disabling is read from the method and body: `bodyDisablesAccount` recognizes `active: false`, `accountEnabled: false`, `enabled: false`, `blocked: true`, a disabled `status` and SCIM PatchOp `path: active, value: false`. Supported shapes: SCIM `/Users` and `/Groups`, Okta users, lifecycle, groups and roles, Graph users, `revokeSignInSessions` and role assignments, Keycloak users, groups, role mappings and logout, Auth0 users, Saviynt `createUser` and `updateUser`. Entries are stored in `IdentityProfile.lifecycle`; `buildLifecycleMatrix` turns them into one `LifecycleRow` per platform (`unspecified` for requests without a detected platform), which the JSON report publishes as `identity.lifecycle`.

| Rule | Decision |
|---|---|
| `JML_LEAVER_NOT_COVERED` (info) | A platform has joiner requests and no `disable` entry. A request without a platform counts for every platform |
| `LEAVER_DELETE_WITHOUT_DISABLE` (info) | A `delete` with no earlier `disable` (request order) in the same folder or in a sibling folder with the same parent |
| `LEAVER_SESSION_NOT_REVOKED` (info) | A `disable` while no `revoke` exists for the platform (or without a platform) |

### 2.7.7 Governance and personal data (`iam/governance.ts`, `iam/pii.ts`)

`scanPiiText` and `scanPiiValue(key, value)` return `PiiMatch` (kind, offsets, masked preview). Free text is matched for emails (documentation domains `example.com|org|net` and `*.example|test|invalid|localhost` are skipped), IBANs (`validIban`, ISO 13616 mod 97), card numbers (Visa, Mastercard, Amex, Discover, JCB, Diners prefixes and Luhn; `findCard` tries every group boundary of a digit run), US SSN (dashed form, invalid ranges excluded), French NIR (key `97 - (first 13 digits mod 97)`, computed with BigInt), Spanish DNI and NIE (letter mod 23) and phone numbers that start with `+` and have 8 to 15 digits. Field names add dates of birth (`dob`, `dateOfBirth`, ...), employee ids and phone numbers (`phone`, `mobile`, `msisdn`, ...). Variables and empty values never match. `scanPiiJson` reports the path of each value (`users[0].profile.dateOfBirth`); `scrubPiiText` and `scrubPiiJson` replace values with a replacer function.

| Rule | Decision |
|---|---|
| `PII_IN_SAVED_RESPONSE` (warning) | PII in a saved example's body or original request body (JSON by path, other text by span) |
| `PII_IN_REQUEST_BODY` (info) | PII in the raw body (JSON, templated JSON or text) or form fields of a request |
| `GOVERNANCE_SELF_APPROVAL` (info) | `iga.access-request` or `iga.certification` body where a literal under an approver key (`approver`, `approvedBy`, `reviewer`, `decisionBy`, `certifier`, ...) equals a literal under a requester key (`requester`, `requestedBy`, `requestedFor`, `recipient`, `beneficiary`, ...); objects such as `{ "id": "u1" }` are read through `id`, `value`, `name`, `email`, `username` |
| `CERTIFICATION_BULK_APPROVE` (warning) | Non-GET `iga.certification` call with 5 or more approving decisions (`approve`, `certify`, `keep`, `accept`) in `decisions`, `items`, `certificationItems`, `reviewItems` or a root array, or a path such as `bulk-approve` or `approve-all` |

Redaction: `redactCollection(json, { scrubPii: true })` runs after the credential pass. Request bodies (raw JSON with unquoted variables restored, urlencoded and form-data fields) get `PII_VARIABLES` (`{{email}}`, `{{phoneNumber}}`, `{{iban}}`, `{{cardNumber}}`, `{{nationalId}}`, `{{dateOfBirth}}`, `{{employeeId}}`); saved example bodies and their original requests get `{{REDACTED}}`. A second pass changes nothing. CLI `--redact-pii` (needs `--sanitize`) and the header export item "Sanitized copy (remove personal data)" use it.

### 2.7.8 PAM and secrets vaults (`iam/pam.ts`)

`checkPam` runs for the `iam-pam` pack. It reads the endpoint classes `pam.retrieve`, `pam.checkout`, `pam.checkin`, `pam.admin` and `vault.read` (plus `admin.policy` on `/sys/polic...`) and the profile's token inventory.

| Rule | Decision |
|---|---|
| `PAM_RETRIEVED_SECRET_CAPTURED` (critical) | A saved example of a `pam.retrieve` or `vault.read` request whose body holds a secret: a bare JSON string or plain text (CyberArk, BeyondTrust, Delinea) or a non-placeholder string under `content`, `password`, `secret`, `secretString`, `value`, `key`, `token`, `data` and similar keys at any depth (Vault KV v1 and v2, AWS, Azure, GCP). Metadata-only bodies and variables do not count. Evidence is `evidencePreview(secret)` |
| `PAM_VAULT_TOKEN_LITERAL` (critical) | Profile tokens of kind `vault-token` and `ps-auth`, plus a literal `Authorization` of 16 or more characters on a request fingerprinted as CyberArk or Delinea (CyberArk logon tokens have no scheme) |
| `PAM_ROOT_TOKEN_USAGE` (critical) | A path under `/sys/generate-root`, or an `X-Vault-Token` that is `root`, `myroot`, `dev-only-token`, or mentions root and token |
| `PAM_RETRIEVAL_WITHOUT_REASON` (warning) | `pam.retrieve` and `pam.checkout` without a `reason`, `comment`, `justification` or `ticket*` field in query, form or JSON body (nested keys count). BeyondTrust retrievals are skipped because the reason belongs on the request that opens access |
| `PAM_CHECKOUT_WITHOUT_CHECKIN` (info) | Platforms with `pam.checkout` and no `pam.checkin`; a check-in without a platform covers all |
| `PAM_PRIVILEGED_ACCOUNT_LITERAL` (warning) | Literal `administrator`, `admin`, `root`, `sa`, `krbtgt`, `sysadmin`, `superuser`, `domaindmin` or break-glass, fire-call and emergency account names in the Basic auth username, form fields or top-level JSON keys such as `username`, `user`, `login`, `account` and in `X-OpenAM-Username` |
| `PAM_SAFE_ADMIN_CHANGE` (info, warning for full grants) | Non-GET `pam.admin` and Vault policy requests. `grantsFullPermissions` is true for 10 or more enabled flags in one object, `manageSafe` with `manageSafeMembers`, `permission: Owner`, `capabilities` with `sudo`, or a `path "*"` policy |

`detectIdentitySignals` also uses `hasStrongPlatformSignal` (hosts, platform-specific paths and headers, token shapes and the Vault port) so a collection with only vault or PAM calls switches the packs on, while generic paths such as `/api/v1/users` do not.

### 2.7.9 Admin plane (`iam/admin.ts`)

`privilegedOperation(endpoint, request)` turns admin and PAM endpoint classes into the inventory entries of `IdentityProfile.privileged` (`role-assignment`, `policy-change`, `credential-mint`, `safe-admin`, `secret-retrieval`, `secret-write`). `danger` is true for every non-GET operation and for secret retrievals and checkouts, and `topTier` carries the role label of a literal top-tier assignment. `groupPrivileged` groups entries per platform with the danger zone first; the JSON report publishes the groups as `identity.privileged`.

| Rule | Decision |
|---|---|
| `PRIVILEGED_ROLE_ASSIGNMENT` (warning) | Non-GET `admin.role-assignment` whose URL, raw body or form fields (variables removed first) contain `SUPER_ADMIN`, `ORG_ADMIN`, the Global Administrator (`62e90394-...`) or Privileged Role Administrator (`e8611ab8-...`) template id, `realm-admin`, `AdministratorAccess`, or the Azure Owner (`8e3af657-...`) or User Access Administrator (`18d7d88d-...`) role id; Auth0 requests also match admin role names |
| `MFA_POLICY_WEAKENING` (warning) | Non-GET `admin.policy` body where `weakensMfa` finds `requireFactor` or `requireMfa` false, a disabled factor, `state` or `status` inactive on an MFA or conditional access policy, enforcement `none`, `excludeUsers` or `excludeGroups` containing `All`, an empty grant control list, or an empty Auth0 `guardian/policies` list |
| `CREDENTIAL_MINTING_ENDPOINT` (info, warning with a saved response) | `admin.credential-mint` requests (Entra `addPassword` and `addKey`, Okta app `credentials/secrets` and `api-tokens`, Keycloak `client-secret`, AWS `CreateAccessKey`, Google `serviceAccounts/*/keys`); the run becomes a warning when any of them has a saved response body |

### 2.7.10 Platform profiles (`iam/platforms/`)

Each platform module exports a `PlatformProfile`: its `fingerprint` (moved out of `fingerprints.ts`, which now builds `PLATFORM_FINGERPRINTS` from the profiles plus the platforms that follow in V0.2.11), `tokenFormats`, `expectedVariables` (`oktaDomain`, `tenantId`, `auth0Domain`, `envId`, `tenantFqdn`, `realm`, ...), a `recommendation`, optional `endpointRules` that `classifyEndpoint` tries after the shared rules (PingFederate `/pf-admin-api/v*/oauth/clients` and Keycloak `POST /admin/realms/{realm}/clients` are `admin.credential-mint`), `tenantIdentifiers(url)`, `environmentOf(url)` (`preview`, `production`, `development`) and `deprecated(request, url)`. `checkPlatforms` (pack `iam-platform`) visits each request once per detected platform.

| Rule | Decision |
|---|---|
| `TENANT_IDENTIFIER_HARDCODED` (info, category variables) | The same identifier text, written in the request URL itself (a variable that resolves to it does not count), appears in 3 or more requests. Evidence masks it (`acme••••`) and names the variable to use. Entra tenants come from the first path segment of `login.microsoftonline.com` (GUID or verified domain, never `common`, `organizations` or `consumers`) |
| `MIXED_TENANT_ENVIRONMENTS` (warning) | A platform whose hosts are both production and preview or development (Okta `oktapreview.com`; Auth0 and ForgeRock tenant labels such as `dev`, `test`, `stg`, `qa`, `uat`, `sandbox`), or more than one Entra tenant id. Hosts are the resolved ones, so two variables for two tenants still count |
| `DEPRECATED_IDENTITY_API` (warning) | `deprecated()` of the profile: `graph.windows.net`, Entra `/{tenant}/oauth2/(token|authorize|logout)` without `/v2.0`, Keycloak `/auth/realms` and `/auth/admin`, Okta `/api/v1/authn`, Auth0 `/oauth/ro`, `/delegation`, `/tokeninfo` |

#### Governance, PAM and cloud IAM profiles (V0.2.11)

`PLATFORM_PROFILES` now holds all 17 platforms and `PLATFORM_FINGERPRINTS` is built from it. SailPoint (`*.api.identitynow.com`), Saviynt, Omada, CyberArk Privilege Cloud and Delinea Cloud expose their tenant host as an `org-domain` identifier (`sailpointTenant`, `saviyntHost`, `omadaHost`, `pvwaUrl`, `delineaUrl`), so `TENANT_IDENTIFIER_HARDCODED` covers them. One Identity, BeyondTrust, Vault and the three cloud profiles have no tenant identifier. Legacy API detection feeds `DEPRECATED_IDENTITY_API`: SailPoint `/cc/api/` and `/v2/` on a tenant host, CyberArk `/PasswordVault/WebServices/`, and Vault KV mismatches (`deprecated(request, url)` reads the JSON body of a `POST` or `PUT` to a `secret` or `kv*` mount: a `data` envelope without `/data/` in the path means KV v2 data sent to a KV v1 style path, and a flat body on a `/data/` path means the reverse). The cloud profiles describe the rest of V0.2.11 through the shared classification: AWS IAM and STS actions (`Action=AssumeRole`, `CreateAccessKey`, `AttachUserPolicy`, from the query, body or `X-Amz-Target`), the `awsv4` auth helper as a fingerprint signal, Azure `roleAssignments` with the Owner and User Access Administrator ids, and Google `serviceAccounts/*/keys` as credential minting.

#### Identity page (V0.2.12)

`PAGE_IDS` and `NavId` gain `identity`. `AnalyzeApp` passes `showIdentity` (`!isEmptyProfile(parsed.identity)` or any pack forced on in `auditOptions.rulePacks.enabled`) and `identityCount` (findings with category `identity`) to `DashboardShell` and `AppSidebar`, which hides the item otherwise unless the page is open. `IdentityPage` is lazy (`lazyPage`) and reads only `parsed.identity` and the findings: `groupPrivileged`, `buildLifecycleMatrix`, `broadScopeReason` and `profileOf` give it its data, request and finding links go through `onLocationChange` (`requests/{id}` and `security?rule=...`). The Compare page and the sample app do not use it. `e2e/smoke.spec.ts` checks that the item exists for `secrets-auth` and not for `default`.

### 2.8 Comparison (`compare.ts`, `compareReport.ts`)

`compareCollections(before, after)` takes `{ parsed, findings, score? }` for each side and returns a `Comparison` (no secret values, deterministic order).

| Piece | Behavior |
|---|---|
| Request matching | Pass 1 pairs requests with the same id (`folder/name`, `#n` for duplicates). Pass 2 pairs the rest by `METHOD + normalizeRequestUrl(url)` (query, fragment and trailing slash removed, scheme and host lower-cased, variables kept as written); several candidates with one key are paired in order of appearance. Unpaired requests are `added` or `removed`; paired ones with differing name, folder, method, url, auth, body, headers or scripts are `changed` with the list of fields, otherwise `unchanged` |
| Finding matching | Every finding becomes occurrences (`findingOccurrences`, V0.1.37). The key of an occurrence is its fingerprint computed with the OLDER request id (`idMap` translates ids of matched requests), so a renamed request keeps its keys and its findings are `unchanged`, not new plus resolved. `added` = keys only in the new side, `resolved` = keys only in the old side. Sorted by severity, rule, request, location |
| Score | `scoreDelta` is `after - before` for total, security and hygiene (positive is better), using each side's own findings and the active weights |
| Hosts and auth | `newHosts`/`removedHosts` (via `urlHostname(resolveLeadingVariable(url))`) and `newAuthTypes`/`removedAuthTypes` (`parsed.authTypes`) |
| Privacy | Requests are described by id, name, method, folder and the URL without query string. Evidence previews and bodies are never copied |
| `newFindingsAtOrAbove(comparison, level)` | The CLI failure condition for `--fail-on-new` |
| Reports | `buildComparisonText`, `buildComparisonMarkdown` (escaped, capped at 50 rows per list) and `buildComparisonJson` (`reportVersion: 1`, `kind: "comparison"`) |

CLI: `postscope diff <old> <new>` (`runDiff` in `cli/postscope.ts`) reuses `analyzeFile`, so project config, severity overrides, library records and evidence handling behave as for `scan`. Exit codes 0, 1 (new findings at or above `--fail-on-new`, default critical) and 2.

## 3. Browser application

### 3.1 Bootstrap and routing

`main.tsx` → `ThemeProvider` → `TooltipProvider` → `ToastProvider` → `App`. `App` fetches `/api/config` (8 s timeout; on failure it falls back to privacy-first defaults) and routes according to `publicLandingPage`: with the landing page, `/` is the landing page, `/analyze/*` the analyzer and `/samples` the samples; without it, `/samples` and everything else (`/*`) is the analyzer and `/analyze/*` redirects to `/`. `AnalyzeApp` gets `basePath` (`/analyze` or empty).

**Addresses (`appRoutes.ts`).** `parseAppLocation(pathname, search, basePath)` returns `{ page, requestId?, severity?, category?, rule?, finding?, view? }` or null; `buildAppPath(basePath, location)` is its inverse. Pages: overview (the base path), `requests`, `security`, `hygiene`, `repair`, `score`, `compare`. `/requests/<encodeURIComponent(id)>` selects a request (ids contain `/`, spaces and dots). Filters are only read on `security` (severity, category, rule, finding, `view=suppressed`) and `hygiene` (severity, rule, finding); unknown or malformed values are ignored, rule ids must match `^[A-Z][A-Z0-9_]{1,63}$`. The active page is derived from `useLocation()` (the former `active` state is gone); `goTo(location, replace?)` navigates through a ref to `navigate` so its identity is stable. Page changes, request selection and opening a finding push history entries; filter changes and closing a finding replace. A session restore keeps the page in the address, a new import goes to the dashboard, an invalid address redirects to the dashboard. `SamplesApp` keeps the same page props with local state.

**Server fallback.** `serveStatic` serves `index.html` for browser navigations (`Accept: text/html`) to any path that is not a file, including paths whose last segment looks like a file name (`/analyze/requests/v1.2%2FGet%20item`); other requests for unknown files (scripts, data, API) still return 404.

### 3.2 `AnalyzeApp` state

| State | Notes |
|---|---|
| `parsed`, `findings`, `rawJson`, `originalRawJson` | Current analysis; original kept for repair reset |
| `analysisSeq` (ref) | Incremented per analysis; stale worker results are discarded (fast consecutive imports, "New collection") |
| `userAuditPrefs` / `auditOptions` | Browser rule policy over the server `auditPolicy`; changes re-run `runAudit` without re-parsing |
| `restoreAttempted` (ref) | Session restore runs exactly once on mount |
| `score`, `repairAutoFixCount` | `useMemo` (previously recomputed, including a full `JSON.parse`, on every render) |
| `referenceRaw`, `reference`, `referenceLoading` | Older version for the Compare page (file, library entry or the first of two dropped files). Analyzed in the worker with the current `auditOptions` and re-analyzed when they change; never saved to the library or the session |
| Library, search, nav, consent, storage mode | As before |

Imports: size guard (50 MB), `File.text()`, `analyzeCollectionText` (worker with main-thread fallback, 120 s timeout that recycles the worker), errors mapped by `describeAnalysisError` into toasts.

### 3.2.1 Environments in the browser

`DropZone` accepts several files; `AnalyzeApp.handleFiles` reads them, classifies each with `detectEnvironmentKind` / `isCollectionJson` and imports exactly one collection with the raw environment texts (`environmentTexts`). The worker receives `environments: string[]` and calls `attachEnvironments`. `handleSelectEnvironment` swaps `activeEnvironment` with `withActiveEnvironment` and re-runs only the audit. The header shows the environment name or a selector (`AppHeader` `environments` prop); Export gains "Sanitized environments" when files are loaded. `CollectionSession` stores the raw environment texts and the selected index (included in the 4.5 MB limit). Library saves and library opens deal with collections only.

### 3.3 Components added in the hardening pass

| Component | Role |
|---|---|
| `ui/toaster.tsx` | Notification stack (`role=status/alert`, auto-dismiss) replacing `alert()` |
| `SecretValue`, `MaskedText` | Masked header/query/body values with reveal toggle |
| `FindingEvidence` | Evidence list + rule/CWE/OWASP badges in Security and Hygiene dialogs |
| `RuleSettingsDialog` | Enable/disable rules, severity overrides, reset to team defaults |
| `app-header` | Export menu (Markdown, JSON, SARIF, sanitized copy) and Rules button |

### 3.3.1 Keyboard and accessibility

| Piece | Behavior |
|---|---|
| `keyboard.ts` | `isSearchShortcut(event, dialogOpen)`: Ctrl/Cmd+K anywhere, `/` outside inputs, textareas, selects, contenteditable and when a dialog is open |
| Request tree | `handleTreeKeyDown` (`RequestsPage.tsx`) on the `role="group"` container; items carry `data-tree-item="folder|request"`, folders `aria-expanded` and `data-tree-folder`; closed folder content is `inert` |
| Search dialog | Combobox pattern: the input has `role="combobox"` with `aria-activedescendant`, rows are `role="option"` (no nested buttons), the list scrolls in a focusable region |
| Shell | Skip link to `#main-content`, `nav` labeled "Pages" with `aria-current="page"`, import page wrapped in `main` with a polite live region for progress |
| Tokens | `--success-text`, `--warning-text`, `--destructive-text` (text on tints) and a base `:focus-visible` outline in `index.css`; method and protocol badges use the 700 shades; `CardTitle` is an `h2` (`as` prop); `ScrollArea` takes `focusable`; charts are `aria-hidden` with a `sr-only` summary |
| Verification | Manual axe-core 4.10 pass (light and dark) on the import page, Dashboard, Requests (with a selection), Security, Hygiene, Repair, Score and Compare, and on the search, finding and rules dialogs: zero serious or critical violations. V0.1.44 automates it |

### 3.3.2 Performance

| Piece | Behavior |
|---|---|
| Code splitting | `App.tsx` lazy-loads `AnalyzeApp` and `SamplesApp`; `AnalyzeApp` lazy-loads every page with `lazyPage` inside one `Suspense` (`PageFallback`). `vite.config.ts` has a single manual chunk (`react`); Recharts and framer-motion land in the chunks that import them, so the landing page downloads neither the parser, the audit engine nor the dashboard. Measured gzip: landing about 123 KB, analyzer about 257 KB, first dashboard view about 377 KB (before: one 697 KB entry plus preloaded charts and motion chunks) |
| Worker protocol | `analyze` (raw text, options, environments, optional `activeEnvironment`, `slot`) parses, audits, caches the full parsed collection per slot (`main`, `reference` for the Compare page) and replies with a compact copy; `audit` (options, optional `activeEnvironment`, `slot`) re-audits the cached collection. A restarted worker answers `cacheMiss` and `auditAgain` resolves to null, so `AnalyzeApp.reaudit` analyzes the text again. Without Worker support the same contract runs on the main thread (`fallbackFull`). The page no longer runs the audit itself: rule changes, environment selection, imports and repairs all go through the worker |
| Compact result (`compactResult.ts`) | Request bodies over 64 KB (`MAX_DISPLAY_BODY`) are cut to 64 KB in the copy sent to the page and flagged (`bodyTruncated`, `bodySize`); folders are rebuilt to reference the compact requests so large strings are not cloned twice. Findings always come from the full text. Main-thread statistics that read bodies (the Dashboard variable counts, the repair plan's undefined-variable suggestions) see the 64 KB prefix; comparison treats a size change as a body change |
| `VirtualList` and the request tree | `virtualWindow.ts` (`computeWindow`, `scrollTopForRow`, threshold 300) and `VirtualList.tsx` (absolute rows in a full-height spacer, `ResizeObserver`, rAF-throttled scroll, `scrollToIndex`). `requestTree.ts` builds, filters and flattens the tree (`TreeRow` with `level`, `posInSet`, `setSize`, `parentIndex`, stable keys `f:<path>` and `r:<id>`); `RequestTreeView` renders an ARIA `tree` with a roving tabindex and index-based arrow-key handling; `RequestsPage` owns the set of open folders, opens the ancestors of a request chosen from the address and scrolls it into view. 6400 rows render about 30 DOM rows |
| Other lists | Finding and repair lists are bounded by the rule catalog, search results are capped at 50, comparison tables at 200 and the Dashboard structure tree at 100 branches per level, so they are not virtualized |

### 3.4 Browser storage

`safeStorage.ts` wraps `localStorage`/`sessionStorage` so private modes and quota errors never crash the app. Keys: `postscope-theme`, `postscope:storage-mode`, `postscope:upload-risk-accepted`, `postscope:audit-rules`, and session key `postscope:collection-session`.

## 4. Node server (`server/`)

### 4.1 Request pipeline (`requestPipeline.ts`)

Shared by `index.ts` (production, serves `dist/`) and `vite-plugin.ts` (dev/preview, hands non-API requests to Vite):

1. Parse target safely (`parseRequestUrl`; `//host` targets cannot change the authority)
2. API responses get `X-Request-Id`; security headers (CSP only in production)
3. `GET /api/health` (no auth)
4. Optional Basic auth (`checkBasicAuth`, constant-time compare, 15-minute lockout per IP)
5. API: read rate limit → `/api/config` → `/api/collections` → JSON 404
6. Static: `serveStatic` (production) or `next()` (dev)
7. Optional access log (`ACCESS_LOG=true`; method, path, status, duration, IP; never bodies)

### 4.2 Endpoints

| Method + path | Behavior |
|---|---|
| `GET /api/health` | `{ status, version, uptimeSeconds, storage }`; 503 when storage is unwritable |
| `GET /api/config` | Deployment config: logging mode, landing page, links, `maxCollectionBytes`, `libraryAllowDelete`, `libraryRedactSecrets`, `auditPolicy` |
| `GET /api/collections` | Metadata list (empty in `off` mode) |
| `GET /api/collections/:id` | Full record; 400 for non-UUID ids, 404 when missing |
| `POST /api/collections` | JSON only, same-origin, write rate limit, size-capped, validated, de-duplicated (200) or created (201) |
| `DELETE /api/collections/:id` | Same-origin, write rate limit, 403 when `LIBRARY_ALLOW_DELETE=false` |

### 4.3 Modules

| Module | Responsibility |
|---|---|
| `runtimeConfig.ts` | Validated, lazily-read settings (invalid values warn once and fall back) |
| `security.ts` | Headers/CSP, client IP (`TRUST_PROXY` + `TRUST_PROXY_HOPS`, validated with `net.isIP`, socket fallback), `RateLimiter`, `AuthFailureTracker` (bounded, never evicts locked addresses, global back-off), Basic auth, same-origin check |
| `http.ts` | `HttpError`, `sendJson`, bounded `readJsonBody` (415/413/400), safe URL parsing |
| `staticFiles.ts` | Traversal-safe path resolution, MIME map, ETag/304, immutable caching for `assets/`, in-memory gzip cache |
| `libraryStore.ts` | Storage engine (below) |
| `libraryCrypto.ts` | AES-256-GCM envelope (`v`, `alg`, `kid`, `iv`, `tag`, `data`), key parsing (64 hex or base64), key ids, previous keys, keyed hash. The record id is the AAD |
| `libraryMaintenance.ts`, `libraryCli.ts` | `status` and `encrypt` (migration and rotation) for `DATA_DIR/library`, compiled to `dist-node/library.js` (`npm run library:status`, `npm run library:encrypt`) |
| `auditLog.ts` | Append-only JSONL audit trail in `DATA_DIR/audit` (queued appends, monthly files, mode `0600`) |
| `apiHandlers.ts` | Config, health, library handlers; generic 500s with request id |
| `logger.ts` | Leveled text/JSON logs to stdout/stderr |
| `loadEnv.ts`, `loggingConfig.ts`, `landingConfig.ts`, `externalLinksConfig.ts`, `appVersion.ts` | Environment loading and existing settings |

### 4.4 Library store

- Files: `DATA_DIR/library/<uuid>.json`, mode `0600`, directory `0700`.
- Writes are **atomic** (temp file + rename) and **serialized** through a promise queue (saves, deletes, pruning).
- **Metadata cache**: listing reconciles cached metadata with `readdir` names; record contents are parsed once per new file (records are immutable). Corrupt files are remembered and skipped.
- **De-duplication** by SHA-256 of the stored content; request count computed server-side (client value ignored).
- **Limits**: `MAX_COLLECTION_MB`, `LIBRARY_MAX_TOTAL_MB` (507 when full), `LIBRARY_MAX_ITEMS` and `LIBRARY_RETENTION_DAYS` (pruning after each save and in the background).
- Optional `transform` hook used for server-side redaction.
- **Encryption at rest**: with `LIBRARY_ENCRYPTION_KEY[_FILE]` the whole record (name, metadata, rawJson) is sealed into one envelope per file; reads accept both envelopes and legacy plaintext records. The deduplication hash is `HMAC-SHA256(key, content)` while encryption is on. An unusable key makes saves fail with 500 (never plaintext); an encrypted record without a matching key, or one that fails authentication, is logged and skipped like a corrupt file. `libraryEncryptionStatus()` feeds the startup banner and `libraryEncrypted` in `/api/config`.
- **Identity and audit**: `getProxyUser(req)` (`security.ts`) returns the sanitized `TRUSTED_USER_HEADER` value only when `TRUST_PROXY=true`; saves store it as `savedBy` and `apiHandlers.ts` records `save`, `open` and `delete` through `recordAudit` with the client IP (trusted hops) and request id.

## 5. Background processes

| Process | Where | What it does |
|---|---|---|
| Analysis worker | Browser | Parses and audits off the main thread; timeout recycles the worker; falls back to main thread if workers are unavailable |
| Stale-result guard | Browser | `analysisSeq` discards superseded analyses |
| Maintenance job | Server, every 10 min (+ at startup) | Sweeps expired rate-limit and auth-failure windows, prunes the library, removes orphaned temp files older than 1 h |
| Graceful shutdown | Server | On SIGTERM/SIGINT: stop accepting, close idle sockets, flush queued library writes, exit (10 s hard limit) |
| Health probe | Server / Docker | `HEALTHCHECK` calls `/api/health` every 30 s |
| Crash safety | Server | `unhandledRejection` logged; `uncaughtException` logged then exit (container restarts) |

## 6. Configuration reference

| Variable | Default | Purpose |
|---|---|---|
| `PORT`, `HOST` | `3010`, all interfaces | Listen address |
| `LOGGING_MODE` | `off` | `off`, `hybrid`, `on` |
| `PUBLIC_LANDING_PAGE` | `false` | Marketing page at `/` |
| `SHOW_GITHUB_LINK`, `SHOW_FEEDBACK_LINK`, `FEEDBACK_URL` | `true`, `true`, GitHub issues | Sidebar links (http(s) only) |
| `APP_VERSION` | `package.json` next to the server | Reported by config/health; the env value wins, otherwise the version is read relative to the module, never from the working directory |
| `DATA_DIR` | `./data` | Library root |
| `MAX_COLLECTION_MB` | `15` | Largest stored collection (≤ 100) |
| `LIBRARY_MAX_ITEMS`, `LIBRARY_RETENTION_DAYS`, `LIBRARY_MAX_TOTAL_MB` | `0` (unlimited) | Retention and quotas |
| `LIBRARY_ALLOW_DELETE` | `true` | Allow removal |
| `LIBRARY_REDACT_SECRETS` | `false` | Server-side redaction before storing |
| `LIBRARY_ENCRYPTION_KEY`, `LIBRARY_ENCRYPTION_KEY_FILE` | unset | 32 byte key (64 hex or base64) enabling encryption at rest; the file wins over the variable |
| `LIBRARY_ENCRYPTION_KEY_PREVIOUS`, `LIBRARY_ENCRYPTION_KEY_PREVIOUS_FILE` | unset | Retired keys that may still decrypt records during rotation |
| `LIBRARY_AUDIT_LOG` | `true` | Audit log of library saves, opens and removals |
| `TRUSTED_USER_HEADER` | unset | Proxy header carrying the signed-in user (needs `TRUST_PROXY=true`) |
| `TRUSTED_PROXY_PEERS` | unset | Socket addresses (IP or CIDR) of proxies allowed to assert the user header; required with `TRUSTED_USER_HEADER` |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD` | unset | Enable Basic auth (both required; one alone fails startup, and `hybrid` or `on` mode requires them unless `ALLOW_UNAUTHENTICATED_TEAM_STORAGE=true`) |
| `RATE_LIMIT_WRITES_PER_MIN`, `RATE_LIMIT_READS_PER_MIN`, `RATE_LIMIT_AUTH_FAILURES` | `30`, `600`, `20` per 15 min | Abuse limits (0 disables read/write limits) |
| `TRUST_PROXY`, `ALLOWED_ORIGINS`, `ENABLE_HSTS` | `false`, empty, `false` | Reverse proxy / TLS |
| `TRUST_PROXY_HOPS` | `1` | Trusted proxies in front of the app; the client IP is `X-Forwarded-For[length - hops]` (1 to 10). Fewer entries than hops, or an invalid entry, fall back to the socket address |
| `HEALTH_EXPOSE_VERSION` | `true` | `false` removes `version` from `/api/health` (public endpoint) |
| `AUDIT_DISABLED_RULES`, `AUDIT_SEVERITY_OVERRIDES` | empty | Team rule policy |
| `SCORE_WEIGHTS` | `critical=20,warning=8,info=2` | Points per severity for the score (any subset, 0 to 100 each) |
| `AUDIT_RULE_PACKS` | `auto` | Rule packs: `auto`, `none`, or a list such as `iam-am,-iam-pam` |
| `LOG_LEVEL`, `LOG_FORMAT`, `ACCESS_LOG` | `info`, `text`, `false` | Logging |

## 7. Tooling

| Tool | Command | Notes |
|---|---|---|
| Dev server | `npm run dev` | Vite on 3010 with the same API pipeline (no CSP) |
| Typecheck | `npm run typecheck` | `tsconfig.json` (browser) + `tsconfig.server.json` (server, CLI, tests, Vite config) |
| Styles | `src/index.css` | Tailwind 4, CSS first: `@import 'tailwindcss'`, `@import 'tw-animate-css'`, `@custom-variant dark`, and one `@theme` block that maps every HSL token (`--color-*: hsl(var(--token))`), the radii, the font families, the animations and the rem line heights. The Vite plugin is `@tailwindcss/vite` (no PostCSS config, no `tailwind.config.ts`, no autoprefixer). The migration used `@tailwindcss/upgrade`, then fixed what it cannot see: `CardHeader` uses `gap` instead of `space-y`, `StatCard` details margin, a landing paragraph line height, a `sr-only` live region that sat first in a `space-y` container, and a Badge variant name the tool renamed by mistake. Verified with `npm run test:visual` (30 screenshots, light and dark) against V0.1.44 |
| Visual comparison | `npm run test:visual` | `playwright.visual.config.ts` and `visual/`: import page, every page, main dialogs, landing and samples, both themes; snapshots are local (not committed), take them on the base commit with `--update-snapshots` |
| Build | `npm run build` | Typecheck + Vite build; one vendor chunk `react`, everything else split by dynamic imports (analyzer, samples, one chunk per page, Recharts with the Dashboard); worker emitted separately |
| Performance budgets | `npm run bench` | `scripts/bench.mjs`: fastest of 9 runs of parse and audit on the sample `messy-large` collection repeated to about 6000 requests, divided by a fixed CPU calibration loop (so the ratio holds across machines), plus gzip sizes of the JavaScript the landing page, the analyzer and the first dashboard view download (static import closure from `dist/index.html`), the worker and the CSS. `--check` fails above +20 percent of `scripts/bench-baseline.json`; `--update` rewrites it (slowest of three passes); `--report` writes JSON. CI runs it on Node 20 and uploads `bench-report.json`. Since V0.3.13 it also runs the corpus in `scripts/benchCorpus.mjs` (small, 6000 requests, IAM-heavy, 95-level folders, 40 KB bodies, 150 environment files) and prints one row per case with bytes, requests, packs, rules executed and parse and audit time; `--only id` measures one case and `--no-corpus` skips them |
| Tests | `npm test` | `scripts/run-tests.mjs` → `node --import tsx --test tests/*.test.ts` |
| Compile | `npm run build:node` | `scripts/build-node.mjs` bundles `cli/postscope.ts` (shebang, executable) and `server/index.ts` with esbuild to ESM for Node 22. Both bundles import only `node:` modules, so they run with no `node_modules`, no tsx and no sources; `bin.postscope` points at `dist-node/cli.js`. The version comes from `../package.json` next to `dist-node/`, then `APP_VERSION`. `server/loadEnv.ts` parses `.env` files itself (it used Vite's `loadEnv`, which dragged a dev tool into the runtime) |
| CLI | `npm run scan -- file.json` | See the functional mindmap (`-e/--environment`, `--globals` for environment files). `--version` reads `package.json` relative to the module (works from any directory), then `APP_VERSION` |
| Release check | `npm run release:check` | `scripts/release-check.mjs` fails when `package.json`, `package-lock.json`, `Dockerfile` `ARG APP_VERSION`, `compose.yaml` default and the newest `CHANGELOG.md` heading disagree |
| Lint | `npm run lint` | `eslint.config.js` (flat config): `@eslint/js` and typescript-eslint recommended, `consistent-type-imports`, `eqeqeq`, `no-console` (except `error` and `warn`, off for Node code), react-hooks (`rules-of-hooks`, `exhaustive-deps`) and jsx-a11y recommended for `src/`. `--max-warnings 0`. The few intentional exceptions carry a comment with the reason (the request tree rows keep keyboard handling on the tree, the search options follow the combobox pattern) |
| Formatting | `npm run format:check`, `npm run format` | Prettier 3 with `.prettierrc.json` (no semicolons, single quotes, 140 columns, ES5 trailing commas). Markdown, `public/`, the lock file and workflow files are ignored (`.prettierignore`). V0.1.44 reformatted the code base once; the rest of the history is unchanged in behavior |
| Style rules | `npm run check:style` | `scripts/check-style.mjs`: no em dash character in any tracked file (docs/VISUAL_STYLE.md); builds the character from its code point; `STYLE_CHECK_ROOT` points it at another folder for tests |
| Browser tests | `npm run test:e2e` | Playwright (`playwright.config.ts`, `e2e/`) against `node dist-node/server.js` with `LOGGING_MODE=off`: `smoke.spec.ts` (every sample, every page, every export format, no console errors, no secret in the DOM until revealed), `navigation.spec.ts` (addresses, back and forward, filters, keyboard tree, search shortcuts, re-audit), `a11y.spec.ts` (`@axe-core/playwright`, light and dark, zero serious or critical violations on every page and dialog), `large.spec.ts` (6000 requests, virtualized tree). Chromium comes from Playwright or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`; `package.json` pins `playwright-core` through `overrides` so axe and the test runner share one version |
| Dependency audit | `npm run audit:deps` | Runtime dependencies, high severity; blocking in CI |
| CI | `.github/workflows/ci.yml` | Node 22 and 24: install, release check, lint, format check, style check, test, build, performance budgets (Node 22) with report artifact, compile (`build:node`), CLI smoke scans, browser tests (Node 22, report uploaded on failure), blocking dependency audit. A second job builds the Docker image, checks it runs as a non-root user and reports the package version, starts it and polls `/api/health`, and requests a deep link. `codeql.yml` runs CodeQL with security-extended queries (push, pull request, weekly); `dependabot.yml` covers npm (dev tools and runtime grouped), GitHub Actions and the Docker base image |
| Docker | `docker build` / `compose.yaml` | Multi-stage: build installs dependencies, builds `dist/` and `dist-node/`; runtime copies only those and `package.json`, runs `node dist-node/server.js` as the `node` user. Healthcheck, `no-new-privileges`, all capabilities dropped |

### Test suites

| File | Covers |
|---|---|
| `parser.test.ts` | Validation, malformed input, ID scheme, inheritance, headers/query/body/scripts/responses, depth guard |
| `scriptSecrets.test.ts` | Header, `pm.sendRequest`, `pm.request.auth` and `btoa` literals, near-misses, scrubbing and audit/sanitize round trip |
| `descriptions.test.ts` | Description scanner (prose false positives, large text), parser output for descriptions/scoped/path variables, audit, sanitize and repair of them |
| `jsonBody.test.ts` | Templated JSON parse/restore, hostile input, indentation, raw body scanner ranges |
| `secretPatterns.test.ts` | Provider patterns (one positive and one near miss per pattern, built at runtime), Basic decoding, entropy, sensitive keys, placeholders, masking, variable helpers |
| `auditor.test.ts` | Every rule family, stable ids, ordering, masked evidence, false-positive guards, policy options |
| `repairEngine.test.ts` | Plan defaults, applying fixes, inherited auth, body/query/variable/HTTPS/TLS patches |
| `redactionAndReports.test.ts` | Sanitized copies, idempotence, SARIF/JSON/Markdown validity, no secret leakage |
| `security.test.ts` | Client IP resolution (hops, spoofed headers, IPv4-mapped, ports), failure tracker eviction and global back-off |
| `compare.test.ts` | Identical collections, new and resolved findings, rename matched by URL, request/host/auth changes, URL normalization, deterministic and secret-free output, CLI `diff` exit codes, formats and usage errors |
| `appRoutes.test.ts` | Page and filter parsing with and without a base path, rejection of foreign addresses, request id round trips (slashes, spaces, dots, percent signs), build/parse inverse, search shortcut rules |
| `requestTree.test.ts` | Window math and scroll targets, tree flattening with ARIA numbering, folder keys, search filtering, 6000-request flattening speed |
| `compactResult.test.ts` | Body truncation and flags, shared request objects, findings from the full body, size reduction, comparison of truncated bodies |
| `analysisPipeline.test.ts` | `auditAgain` with new rules, separate `main` and `reference` slots, environment selection from the cache, no secrets in results |
| `benchCorpus.test.ts` | The corpus has the intended cases, builds the same bytes twice, switches on the packs it declares and holds no whole provider token in its source |
| `bench.test.ts` | Baseline completeness, CI runs the budget check, pages and the analyzer are lazy and the shell does not import charts or animation |
| `tooling.test.ts` | Style check finds an em dash (file and line) and ignores `node_modules`, the repository passes it, scripts and workflows cover lint, formatting, style, browser tests, Docker and CodeQL, Dependabot ecosystems, no `continue-on-error`, Playwright config and specs exist |
| `iamSamples.test.ts` | The three IAM samples are registered, use fictional hosts, produce the findings they demonstrate on the platforms they target, and hold no real credential |
| `iamRepair.test.ts` | PKCE upgrade and plain to S256, request-style flows as guidance, migration guidance for implicit, password and broad scope, state added to string and object URLs and idempotent, tenant variables for Okta and Entra with host and path rewriting, captured credential removal that keeps the rest of the example, manual fallback outside saved examples, selection of repairs |
| `iamReports.test.ts` | Identity appendix and compliance tables in Markdown and HTML, absent for plain collections, grouping by control for each framework, schema-valid JSON, SARIF identity summary, CSV content, masking, formula protection and CLI flags |
| `iamPlatforms.test.ts` | Profile completeness for all 17 platforms, legacy SailPoint, CyberArk and Vault KV checks, repeated tenant identifiers per platform with masking and variable guards, mixed environments including variable-resolved hosts, retired API table with current counterparts, platform endpoint rules, pack gating |
| `iamAdmin.test.ts` | Top-tier role assignments for Okta, Entra, Keycloak, AWS and Azure with safe and variable counterparts, MFA weakening shapes and their negatives, credential minting severity switch, privileged inventory with danger marks and grouping, schema-valid report section, pack gating |
| `iamPam.test.ts` | Captured secrets for CyberArk, Vault, AWS, Azure and Delinea with metadata and placeholder guards, vault and PAM token literals, root token usage, reason and ticket fields per platform, checkout and check-in coverage, privileged account names, safe and policy changes with full-permission detection, pack independence, no secret in evidence |
| `iamGovernance.test.ts` | Detection and masking per kind with runtime-built IBAN, card, NIR and DNI values, checksum and placeholder false-positive guards, field-name kinds, JSON paths, saved examples versus request bodies, self-approval and bulk approval, governance endpoint classes, pack gating, PII scrubbing in sanitized copies (idempotent, input untouched) and the CLI flag |
| `iamLifecycle.test.ts` | Stage and action table for SCIM, Okta, Entra ID, Keycloak, Auth0 and Saviynt with non-identity guards, account-disabling body shapes, coverage matrix counts, the three leaver rules including folder sequences and per-platform revocation, report section and pack gating |
| `iamScim.test.ts` | Bulk deletes and unguarded bulks, unbounded lists, privilege PATCH with admin and variable values, severity switch and override, content type and schema URN checks including templated bodies and SCIM 1.1, SCIM inventory and its report section, pack independence |
| `iamSaml.test.ts` | Assertions in fields, queries, raw bodies and saved examples, error responses and bad base64, bounded decoding, SAML endpoints over http, cookie flags from headers and stored cookies, revocation coverage per platform, session termination classes, pack switch, no assertion content in findings |
| `iamJwt.test.ts` | Decoding and masking, oversized and malformed tokens, bounded matches, one fixture per JWT rule with safe counterparts, tokens in helpers, variables, saved examples and disabled headers, collection helper scanned once, identity signal, clock option, pack and severity settings, no token or personal value in findings |
| `iamOAuth.test.ts` | One fixture per OAuth rule with safe counterparts (code flow with S256, confidential clients, localhost redirects, variables), helpers at collection, folder and request level, scope catalog, redirect reasons, no duplicate with `SECRET_IN_QUERY`, pack, override and score behavior, no secrets in identity findings |
| `iamProfile.test.ts` | Platform recognition for all 17 platforms, false-positive guards, variable and environment host resolution, endpoint classification table, URL normalization, OAuth clients (helper and requests, PKCE states, merging, masking), token inventory without secrets, empty profile for non-identity collections, profile and identity score in the audit, schema-valid JSON identity section, hostile input |
| `rulePacks.test.ts` | Pack parsing and resolution, identity signal detection, pack settings in config, server policy and CLI, compliance references on every security rule, identity score omission, pack and framework tags in JSON and SARIF reports |
| `scorer.test.ts` | Penalty formula and caps, collection-level counts, monotonicity, security/hygiene split, weights, breakdown |
| `libraryEncryption.test.ts` | Key parsing and resolution, envelope round trip and tamper rejection, encrypted store behavior, keyed dedupe hash, migration and rotation, proxy user, audit entries |
| `server.test.ts` | Traversal, deep-link navigations get the app shell, headers/CSP, gzip/ETag, config/health, id validation, CSRF, size limits, dedupe, redaction, public mode, rate limit, Basic auth lockout |
| `libraryStore.test.ts` | Atomic saves, dedupe, cache reconciliation, corrupt files, pruning, quota, concurrency, name sanitization, security helpers |
| `inputs.test.ts` | Glob compilation, folder search (skips node_modules and .git), duplicates, sibling environments |
| `compiled.test.ts` | Builds `dist-node` into a temp folder and runs the compiled CLI (folders, globs, junit, html, sarif, `--auto-env`) and the compiled server (starts with no node_modules, health, config, `.env`) |
| `loadEnv.test.ts` | `.env` parsing and file precedence without Vite |
| `jsonPositions.test.ts` | Pointer to line and column mapping (pretty, minified, tabs, CRLF, CR, unicode, escapes, large files, malformed input) |
| `reportsV2.test.ts` | JSON schema validation, evidence pointers, SARIF regions, truncation note, HTML safety and escaping |
| `suppressions.test.ts` | sha256, fingerprints, globs, config and inline suppressions, expiry, reports, baselines, project config validation |
| `cli.test.ts` | Exit codes, flags, SARIF/sanitize output, multi-file JSON, usage errors, environment and globals flags, sanitized environment files, folders/globs, `--auto-env`, JUnit shape, config, baselines, scoring flags |
| `environment.test.ts` | Environment parsing and detection, `SECRET_IN_ENVIRONMENT`, URL resolution through the selected environment, variable precedence, `redactEnvironment`, report sections |
| `variableUsage.test.ts` | Reference and definition scopes, script gets/sets, environments, severity downgrade, unused variables, repair |
| `collectionSession.test.ts` | Session restore with environments, backward compatibility, size limit |
| `release.test.ts` | Version agreement across release files, drift detection, CLI version from another directory |

## 8. Extension guide

**Add an audit rule**
1. Add the id and metadata to `src/lib/rules.ts` (severity, category, CWE/OWASP).
2. Emit hits in `src/lib/auditor.ts` with `out.add(ruleId, requestId, { location, preview: evidencePreview(value) })`. Never put raw secrets in evidence.
3. Optional: map it to a fix in `KIND_BY_RULE` (`repairEngine.ts`) and/or extend `redaction.ts`.
4. Add tests in `tests/auditor.test.ts` (positive and false-positive cases).

**Add a server setting**: add a validated getter in `server/runtimeConfig.ts`, document it in `.env.example`, `docs/DEPLOYMENT.md`, and section 6 above. Expose it through `/api/config` only if the browser needs it (never secrets).

**Add an export format**: add a builder in `reportExport.ts`, a menu item in `app-header.tsx`, a branch in `AnalyzeApp.handleExport`, and a CLI `--format` value.

## 9. Known limitations and follow-ups

- Rule detection is regex/heuristic based; there is no entropy scoring or secret validity check.
- Rate limits and auth lockouts are per process and in memory (reset on restart; not shared across replicas). The failure table is capped at 50,000 addresses; when it is full of locked addresses new addresses are only counted by the global back-off ceiling.
- Basic auth is a single shared credential; per-user identity needs a proxy/SSO in front.
- Build tooling is current (Tailwind 4, Vite 6.4, no open `npm audit` findings in V0.1.45). Majors that were left on purpose: React 18 (React 19 changes types and several Radix and Recharts internals), Recharts 2, Vite 7 and later, TypeScript 5.6 (the compiler and `typescript-eslint` move together), ESLint 9 (`eslint-plugin-jsx-a11y` does not list ESLint 10 yet), and Playwright pinned to 1.63 (it must match the Chromium that is preinstalled on the development image; `overrides` keeps `playwright-core` on the same version for axe).
- Page code is split and loaded on demand (V0.1.43), but the Dashboard chunk still carries Recharts (about 120 KB gzipped); a lighter chart library would shrink the first dashboard view further.

## 10. Versioning and releases

| Topic | Rule |
|---|---|
| Source of truth | `package.json` `version`. `package-lock.json`, `Dockerfile` (`ARG APP_VERSION`), `compose.yaml` (`POSTSCOPE_VERSION` default) and the newest `CHANGELOG.md` heading must match; `npm run release:check` enforces it locally and in CI |
| Runtime version | Server: `APP_VERSION` env, else `server/appVersion.ts` `readPackageVersion()`. CLI: `readPackageVersion()`, else `APP_VERSION`, else `unknown` |
| Commit | One commit per release: `Update V<version>` plus short past-tense bullets, identical to the `CHANGELOG.md` entry |
| Tag | Annotated tag `v<version>` on the release commit (starts at `v0.1.25`) |
| Plan | `mindmap/ROADMAP.md` section 2 records the commit hash of each shipped release |

### Release log

| Version | Change |
|---|---|
| V0.1.25 | Version alignment (`0.1.25`), changelog, `release:check`, module-relative version lookup, README and architecture refresh |
| V0.1.26 | Disabled headers, query params, form fields, scripts and saved request headers are audited, repaired and sanitized; Requests page shows them with a Disabled badge |
| V0.1.27 | `jsonBody.ts` (templated JSON parse/restore) and `rawBody.ts` (XML, pair and fragment scanners) used by the auditor, redaction and repair; raw body keyword heuristic removed |
| V0.1.28 | `descriptions.ts` scanner; parser reads descriptions, folder/request variables, path variables and saved request bodies/queries; audited, sanitized and repaired |
| V0.1.29 | `HARDCODED_BASEURL` and `HARDCODED_ENV_URL` look at the URL host only (more environment labels, host evidence); `MISSING_AUTH` respects API key headers, cookies, query credentials and auth scripts and shows the route |
| V0.1.30 | `scriptSecrets.ts` shared scanner: header/`pm.sendRequest`/`pm.request.auth`/`btoa` literals detected and scrubbed in place; auth header regexes moved to `secretPatterns.ts` |
| V0.1.31 | Client IP from trusted proxy hops only (`TRUST_PROXY_HOPS`), lockout table can no longer be flushed, global sign-in back-off, `HEALTH_EXPOSE_VERSION` |
| V0.1.32 | Base URL repair maps each host to its own variable, keeps path variables and ports clean; sanitized export counts query secrets; Markdown report without emoji |
| V0.1.33 | 16 more provider token patterns, `Authorization: Basic` decoding (no false positives on variables), `X-Vault-Token`, new rule `HIGH_ENTROPY_LITERAL` (28 rules) |
| V0.1.34 | Environment and globals support: `environment.ts`, `SECRET_IN_ENVIRONMENT` (29 rules), URL resolution through the selected environment, multi-file import with environment selector and session restore, CLI `--environment`/`--globals`, sanitized environment exports |
| V0.1.35 | `variableUsage.ts`; rules `UNDEFINED_VARIABLE` and `UNUSED_COLLECTION_VARIABLE` (31 rules), placeholder repair, Overview variables card shows defined, referenced and undefined counts |
| V0.1.36 | Scoring model v2: request-scaled capped penalties, separate security and hygiene scores (`total = 0.85 * security + 0.15 * hygiene`), `SCORE_WEIGHTS` and `--weights`, penalty breakdown on the Score page |
| V0.1.37 | `.postscope.json` project config, occurrence fingerprints, baselines (`--baseline`, `--write-baseline`), config and inline suppressions with mandatory reason and expiry (33 rules), Suppressed view |
| V0.1.38 | `jsonPositions.ts`, evidence pointers and SARIF line/column regions; JSON report v2 with schema; self-contained HTML report (UI export and CLI `--format html`) |
| V0.1.39 | Compiled server and CLI (`npm run build:node`, `bin.postscope`), folder/glob input, `--auto-env`, `--format junit`, GitHub composite action, `docs/CI.md`, Docker runtime image without node_modules; server no longer depends on Vite at run time |
| V0.1.40 | Library encryption at rest (AES-256-GCM, keyed dedupe hash, migration and rotation tool `library.js`), append-only audit log, proxy user identity (`TRUSTED_USER_HEADER`, `savedBy`), `libraryEncrypted` in config |
| V0.1.41 | `compare.ts` and `compareReport.ts` (request matching by id then method and URL, finding matching by occurrence fingerprint, score delta, hosts and auth types), Compare page (file or library, also two dropped files), `postscope diff` with `--fail-on-new` |
| V0.1.42 | `appRoutes.ts` (pages, request ids and filters in the address, back and forward), `keyboard.ts` and request tree arrow keys, `/` search shortcut, server SPA fallback for navigations, accessibility pass (text color tokens, labels, landmarks, inert collapsed folders, live regions, axe zero serious violations) |
| V0.1.43 | Page-level code splitting (`lazyPage`, one `react` vendor chunk), `VirtualList` and a flat ARIA request tree (`requestTree.ts`, `RequestTreeView`), worker `audit` messages with a per-slot cache and compact results (`compactResult.ts`), `scripts/bench.mjs` with `bench-baseline.json` and a CI budget step |
| V0.1.44 | ESLint flat config and Prettier (one-time reformat), `check:style` em dash check, Playwright smoke, navigation, accessibility and large-collection tests (`e2e/`), CI: lint, format, style, browser tests, blocking runtime audit, Docker build and `/api/health` smoke job, CodeQL, Dependabot |
| V0.1.45 | Tailwind CSS 4 (CSS-first `@theme`, `@tailwindcss/vite`, `tw-animate-css`; `tailwind.config.ts`, PostCSS, autoprefixer and `tailwindcss-animate` removed), dependency refresh (Radix, framer-motion, Recharts 2.15, tailwind-merge, Vite 6.4.5, tsx, types), unused `avatar` and `collapsible` wrappers and packages removed, CSP without `blob:` sources, `npm run test:visual`, performance baseline updated (CSS 10 KB to 14 KB gzip) |

| V0.2.0 | Rule packs (`rulePacks.ts`, `AUDIT_RULE_PACKS`, `--packs`, `.postscope.json` `rulePacks`, pack toggles in the Rules dialog), `identity` finding category and optional identity score, tags and compliance references (NIST SP 800-53, ISO/IEC 27001, CIS v8, RFC) on every security rule, pack and references in JSON reports and SARIF tags, identity signal detection (`iam/signals.ts`) |
| V0.2.1 | Identity module `src/lib/iam/` (platform fingerprints for 17 platforms, endpoint classification, OAuth client, scope, grant and token inventories with masked values), profile attached to `parsed.identity` by the audit, identity score present when a profile exists, `identity` section in the JSON report and schema |
| V0.2.2 | `iam-am` OAuth 2.0 and OpenID Connect rules (`iam/oauth.ts`: implicit and password grants, PKCE missing and plain, unsafe redirect URIs, missing state, token endpoints over http, tokens and codes in URLs, broad scopes, client secret in the body), identity rule registry (`iam/rules.ts`, `iam/ruleIds.ts`, `iam/checks.ts`, `FindingSink`), `localHost.ts`, identity signals from OAuth parameters, performance baseline updated (the identity profile adds about 50% to parse and audit time on the OAuth-heavy 6000-request benchmark and 12 KB gzip to the worker; collections without identity signals skip it) |
| V0.2.3 | JWT inspection (`iam/jwt.ts`, `iam/jwtChecks.ts`: `JWT_ALG_NONE`, `JWT_LONG_LIVED`, `JWT_SENSITIVE_CLAIMS`, `ID_TOKEN_AS_BEARER`, `JWT_EXPIRED_STORED`), masked claims, `TokenInspector` and the Token tab in the request details, stored JWTs as identity signal, clock in the identity check context |
| V0.2.4 | SAML assertion capture (`iam/saml.ts`), SAML endpoints over http, session cookie flags (saved cookie names and flags in `ParsedSavedResponse.cookies`), token revocation coverage (`iam/revocation.ts`), `session.terminate` endpoint class |
| V0.2.5 | `iam-iga` SCIM rules (`iam/scim.ts`: bulk, unbounded list, privilege PATCH, content type, schema URN), SCIM target inventory in the profile and JSON report, identity signals and profile through leading variables (`resolveUrlText`) |
| V0.2.6 | Joiner, mover, leaver classification and coverage matrix (`iam/lifecycle.ts`, `identity.lifecycle` in the report), `JML_LEAVER_NOT_COVERED`, `LEAVER_DELETE_WITHOUT_DISABLE`, `LEAVER_SESSION_NOT_REVOKED`, performance baseline updated (the analysis worker grew from 36 KB to 45 KB gzip with the identity rule packs of V0.2.3 to V0.2.6) |
| V0.2.7 | Personal data detection (`iam/pii.ts`) and governance checks (`iam/governance.ts`: `PII_IN_SAVED_RESPONSE`, `PII_IN_REQUEST_BODY`, `GOVERNANCE_SELF_APPROVAL`, `CERTIFICATION_BULK_APPROVE`), `redactCollection` `scrubPii` option, CLI `--redact-pii`, export item "Sanitized copy (remove personal data)" |
| V0.2.8 | `iam-pam` rules (`iam/pam.ts`: retrieved secrets, vault and PAM tokens, root tokens, reason and ticket fields, checkout and check-in, privileged account literals, safe and policy changes), strong platform signals for identity detection (`hasStrongPlatformSignal`) |
| V0.2.9 | Admin plane checks and privileged operations inventory (`iam/admin.ts`: `PRIVILEGED_ROLE_ASSIGNMENT`, `MFA_POLICY_WEAKENING`, `CREDENTIAL_MINTING_ENDPOINT`, `identity.privileged` in the report) |
| V0.2.10 | Platform profiles for Okta, Entra ID, Auth0, Ping, ForgeRock and Keycloak (`iam/platforms/`: fingerprints, token formats, expected variables, endpoint rules, tenant identifiers, environments, retired APIs), `iam-platform` rules `TENANT_IDENTIFIER_HARDCODED`, `MIXED_TENANT_ENVIRONMENTS`, `DEPRECATED_IDENTITY_API`, performance baseline updated (analysis worker 45 KB to 56 KB gzip with the PAM, admin plane and platform profile rules) |
| V0.2.11 | Profiles for SailPoint, Saviynt, One Identity, Omada, CyberArk, BeyondTrust, Delinea, Vault, AWS IAM, Azure IAM and Google Cloud IAM (all 17 platforms in `PLATFORM_PROFILES`), legacy governance and vault API detection (SailPoint `/cc/api` and `/v2`, CyberArk WebServices, Vault KV v1 and v2 mismatches) |
| V0.2.12 | Identity page (`IdentityPage.tsx`: platform cards, OAuth clients, scopes, tokens, joiner mover leaver matrix, privileged operations, SCIM targets, identity findings), `identity` address and sidebar item with identity finding badge, e2e coverage |
| V0.2.13 | Identity appendix in Markdown and HTML, `identity` and `compliance` in JSON, SARIF identity summary, compliance mapping tables and `--compliance` grouping (`compliance.ts`), `identity-inventory.csv` export (`--format identity-csv`, export menu) |
| V0.2.14 | Identity repairs (`iam/repairs.ts`: PKCE with S256, authorize state, tenant identifier variables, removal of captured tokens, assertions and retrieved secrets from saved examples) and manual migration guidance for implicit and password grants and broad scopes |
| V0.2.15 | IAM samples (`iam-access-management`, `iam-provisioning-governance`, `iam-privileged-access`), IAM guide `docs/IAM.md`, README, SECURITY and mindmap updates; Track B (V0.2.0 to V0.2.15) is complete: 77 rules in five packs, identity profile, Identity page, reports, compliance mapping, repairs |
| V0.3.0 | Supported runtime: minimum Node 22 (`engines`, esbuild `node22`, action default), container image on Node 24 LTS, CI matrix Node 22 and 24 (budgets and browser tests on 22); Node 20 is no longer advertised anywhere |
| V0.3.1 | Fail-closed startup: `server/startupValidation.ts` (`validateRuntimeSettings`) runs before `listen` and exits 1 for a partial Basic auth pair (`BASIC_AUTH_PARTIAL`), `hybrid` or `on` storage without Basic auth (`TEAM_STORAGE_UNAUTHENTICATED`, overridable with `ALLOW_UNAUTHENTICATED_TEAM_STORAGE=true`, which logs a warning) and an invalid `PORT` (`PORT_INVALID`); static mode needs no credentials; `compose.yaml` defaults to `LOGGING_MODE=off`; covered by `startupValidation.test.ts` and the compiled-server test |
| V0.3.2 | Identity boundary: `security.ts` `resolveProxyActor` believes `TRUSTED_USER_HEADER` only when `TRUST_PROXY` is on and the socket peer matches `TRUSTED_PROXY_PEERS` (`net.BlockList`, IPv4, IPv6, CIDR, mapped IPv4); the value must be single, comma free, control and bidi free, at most 200 characters; `requestPipeline.ts` answers 403 for an unlisted peer and 401 for a missing or malformed actor on `/api` in `hybrid` or `on` mode (health stays open); startup adds `PROXY_PEERS_MISSING` and `PROXY_PEERS_INVALID`, and a complete proxy identity setup counts as authentication for team storage |
| V0.3.3 | Import data handling summary: `src/lib/dataHandling.ts` (`describeDataHandling`) derives the analysis, collection, environment file and refresh statements from `canSaveToAppStorage` and `shouldPersistSession`, and adds the server redaction and encryption state from `/api/config`; `DropZone` renders it as `data-testid=data-handling` with `data-uploads` and `data-session`; `dataHandling.test.ts` covers the mode matrix and `e2e/dataHandling.spec.ts` checks all four mode and storage combinations against the real upload request and session storage write, including that environment files are never sent; the confetti instance in `ScoreGauge` now sets `useWorker: false` so it respects `worker-src 'self'` |
| V0.3.4 | Session retention: `collectionSession.ts` keeps a copy only after the `postscope:keep-session` opt-in, with a 60 minute `expiresAt` (`SESSION_TTL_MS`); `loadCollectionSession` removes expired and legacy copies without an expiry; `setSessionRetention(false)` removes the copy; `shouldPersistSession` takes the opt-in as a third argument; `AnalyzeApp` clears the copy at expiry with a timer, on Forget and on New collection, and shows `Kept until` and `Forget` in `AppHeader`; a kept copy is restored in `on` and `hybrid` modes, never in `off`; `collectionSession.test.ts` and `e2e/dataHandling.spec.ts` check that a sentinel is gone from app storage after forget, opt-out and expiry and that disabled retention is not restored after reload |
| V0.3.5 | Consent binding: `uploadConsent.ts` stores `{origin, digest}` under `postscope:upload-risk-accepted` where the digest (`uploadPolicyDigest`, FNV-1a over mode, credential removal, encryption and retention days) comes from `/api/config` (now with `libraryRetentionDays`); `getUploadConsentState` returns accepted, none or stale (old plain flag, other origin or changed policy), `AnalyzeApp` recomputes it when the policy changes and `DropZone` shows `consent-stale`; `on` mode renders an operator policy notice without a checkbox; covered by `uploadConsent.test.ts` and `e2e/uploadConsent.spec.ts` |
| V0.3.6 | Sharing profiles: `reportPrivacy.ts` (`applyReportProfile`) post-processes a finished report in every format when `ReportContext.privacy.profile` is `external`: configured internal identifiers, collection, folder, request, environment and source names, literal hosts and endpoint paths and OAuth client ids become stable placeholders (matched as written, JSON, HTML, Markdown and CSV escaped), remaining URLs lose host and path unless the host is documentation named in the rule text, quoted names in parse warnings are removed and `redactSecretsInText` runs last; rule vocabulary is never treated as an identifier; `buildJsonReport`, `buildSarifReport`, `buildMarkdownReport` and `buildReport` (html, identity-csv) apply it; CLI `--profile`, `--internal-identifier` and `.postscope.json` `privacy` also cover text and junit; the export menu has Share outside the organization; the server publishes `PRIVACY_INTERNAL_IDENTIFIERS` as `internalIdentifiers`; `reportPrivacy.test.ts` and `e2e/externalExport.spec.ts` check that seeded secrets, names, hosts, paths and identifiers are absent |
| V0.3.7 | Deployment diagnostics: `server/doctor.ts` (`inspectDeployment`, `formatDoctorReport`) builds on `validateRuntimeSettings` and reports the deployment kind (browser-only, isolated-team, authenticated-team), the non-secret effective settings (secrets only as set or a count) and warnings (`PASSWORD_IS_EXAMPLE`, `PASSWORD_SHORT`, `ENCRYPTION_OFF`, `ENCRYPTION_KEY_IS_EXAMPLE`, `REDACTION_OFF`, `RETENTION_UNLIMITED`, `HSTS_OFF`, `AUDIT_LOG_OFF`, `RATE_LIMIT_OFF`, `ALLOWED_ORIGINS_MISSING`, `LISTENING_ON_ALL_INTERFACES`); `postscope doctor [--json] [--strict]` exits 1 on errors; `doctor.test.ts` runs each documented recipe, the unsafe cases and a leakage check, and `compiled.test.ts` runs the compiled CLI |
| V0.3.8 | Shared input limits: `src/lib/inputLimits.ts` (`INPUT_LIMITS` 50 MB collection, 10 MB environment, 256 JSON levels; `utf8ByteLength`, `jsonNestingDepth` that stops at the limit, `checkInputBytes`, `checkInputText`, `InputLimitError` with codes `INPUT_EMPTY`, `INPUT_TOO_LARGE`, `INPUT_TOO_DEEP`) is used by the browser file, paste and reference paths, `analyzeCollectionText` (before the worker), the CLI (`readInput` checks `statSync` first, environment files too) and `libraryStore.saveCollection` (bytes and depth); `parser.ts` stops at 100000 items with an `Unsupported size` warning besides the 100 level folder limit; covered by `inputLimits.test.ts` and a server test with two byte characters |
| V0.3.9 | Bounded fallback: `analyzeCollectionText` still falls back to the main thread when no worker can start, but only up to `FALLBACK_MAX_BYTES` (2 MB, UTF-8); a larger input throws `AnalysisNeedsWorkerError` before any parsing, with guidance mentioning `postscope scan`, and `describeAnalysisError` shows it; the 120 s timeout is documented as worker-only; `inputLimits.test.ts` covers the Node runtime without a Worker and `e2e/workerFallback.spec.ts` removes `window.Worker`, checks a 3 MB file is refused promptly and that a small file then analyzes |
| V0.3.10 | Cancellation and progress: `analyzeCollection.ts` keeps one worker per slot (`workers` map), `analyzeCollectionText` takes `signal` and `onProgress`, reports `parse`, `audit` and `score` (the worker posts the last two as `progress` messages), aborting terminates only that slot's worker and rejects with `AnalysisCancelledError` (`isAnalysisCancelled`), the timeout replaces only its own slot; `AnalyzeApp` keeps an `AbortController` per import, a `handleCancelAnalysis`, an `importCounter` so older imports cannot clear newer loading state and stays quiet for cancelled imports; `DropZone` shows `analysis-progress` with the stage and Cancel; covered by `analysisCancel.test.ts` (fallback path) and `e2e/cancel.spec.ts` (cancel within one second, no stale result) |
| V0.3.11 | Result isolation in `AnalyzeApp`: `analysisSeq` (imports and repairs) plus `viewGeneration` (every import, repair, rule change and environment choice); `refreshView` is the single path that re-audits with the latest `auditOptionsRef` and `selectedEnvironmentRef` and applies a result only when both counters are unchanged; the environment select shows `selectedEnvironment` immediately and repairs reuse it; the reference slot uses one `AbortController` per input and rule settings and tags its result with the `options` it used, so Compare shows it only when they match the current settings; `e2e/isolation.spec.ts` switches environments A, B, A, B, A quickly and changes rules right after a choice |
| V0.3.12 | Disposal: `analyzeCollection.ts` `disposeAnalysis(slots?)` cancels jobs, terminates the slot workers (dropping `parsedBySlot`) and clears `fallbackFull`; `analysisCacheStatus()` is the retention probe; `AnalyzeApp` calls it on New collection and Forget (also aborting the import controller), when the older version is closed and on unmount, and later logout and project switch will call the same function; `analysisDisposal.test.ts` checks that audits find nothing cached afterwards, that one slot can be disposed alone and, with a forced GC and a `WeakRef`, that the parsed collection is held before disposal and collectable after it |
| V0.3.13 | Performance corpus: `scripts/benchCorpus.mjs` generates six deterministic cases (`build(scale)`, tokens assembled at run time), `bench.mjs` measures each on its own (`measureCase`: fastest of the configured runs after a warm-up, bytes including environment files, packs and rules run from `RULE_LIST`), prints a table with the slowest case named and fails when a case runs different packs than it declares; `--only` and `--no-corpus` flags; `benchCorpus.test.ts` checks determinism and pack coverage at a small scale |
| V0.3.14 | Budgets: `scripts/benchStats.mjs` (`median`, `percentile` nearest rank, `compareToBaseline`, `TOLERANCES` default 20 %, p95 50 %, memory 30 %); `bench.mjs` records `medianRatio`, `p95Ratio`, `peakRssMB`, `peakHeapMB`, `transferKB` (V8 serialization of the compact result, the worker transfer) and a `profile` (samples, warm-up runs, warm state, CPU, memory, platform, Node) printed with the table; with 9 samples p95 is the slowest run and the output says so; baseline holds the slowest of three passes; `benchStats.test.ts` checks the budget decision on deliberately worse numbers | |
| V0.3.15 | Test runner: `scripts/runBounded.mjs` (`runBounded` kills a child and its process tree on timeout and returns `timedOut` with a diagnostic naming platform, Node and limit; `childEnv` keeps PATH, SystemRoot, TEMP and friends and nothing else); `run-tests.mjs` uses it with `--test-concurrency` (at most 4, half the CPUs), `--test-timeout` (`TEST_TIMEOUT_MS`, 120 s) and a whole-run limit (`TEST_RUN_TIMEOUT_MS`, 20 min, exit 124); the compiled CLI and server tests use `childEnv`; the executable bit and owner-only mode assertions run on POSIX only (Windows has no such bits); `runBounded.test.ts` covers a hung child, normal exit codes and the environment filter | |
| V0.3.16 | Identity contract: `server/identity.ts` (`Actor` with `id` = `act_` + 24 hex of SHA-256 over source and lower-cased subject, `subject`, `groups`; `parseGroupsClaim` bounds 50 groups of 100 characters and rejects a mangled claim whole; `resolveActor` wraps `resolveProxyActor` plus `TRUSTED_GROUPS_HEADER`; `setRequestActor`/`requestActor` carry it through the request; `createSessionStore` with absolute and idle expiry, `revoke`, `revokeActor`, `sweep` and a size cap); `requestPipeline.ts` resolves the actor for team API requests; `GET /api/me`; `/api/config` reports `teamIdentity`; covered by `identity.test.ts` and a `server.test.ts` scenario (missing, malformed and stable ids, 404 without team identity) | |
| V0.3.17 | OIDC: `server/oidc.ts` on `openid-client` (`discovery`, `buildAuthorizationUrl` with S256 PKCE, state and nonce, `authorizationCodeGrant` with `idTokenExpected`); `OIDC_*` settings validated by `oidcSettingsProblems` into the `OIDC_INVALID` startup error (https only, loopback exempt, no mix with `TRUSTED_USER_HEADER`); single-use `pending` login records bound to the browser by the `ps_login` cookie; sessions from `createSessionStore` behind `ps_session` (`__Host-` and Secure over https); `hasValidCsrf` on every state changing API call and `/auth/logout`; `handleOidcRoutes` for `/auth/login`, `/auth/callback`, `/auth/logout` runs before Basic auth; the pipeline answers 401 with `loginUrl`; `collectionLibrary.ts` sends the token and records `signInRequired`; `oidc.test.ts` plays a local identity provider (jose keys) through login, CSRF, replay, forged state, issuer, audience, nonce, expiry, group claim, logout and revocation | |
| V0.3.18 | Projects: `server/projectStore.ts` (`Project`, `Membership` with roles viewer, contributor, reviewer, admin, `TeamState` v1 in `DATA_DIR/team/projects.json`, serialized `mutate` with temporary file and rename, `claimBootstrap`, `createProject`, `projectsFor`, `visibleProject`); `server/projectApi.ts` serves `GET/POST /api/projects`, `GET /api/projects/:id` and `GET/POST /api/bootstrap` (timing safe `X-Bootstrap-Token`); `TEAM_ADMINS` and `BOOTSTRAP_TOKEN` in `runtimeConfig.ts`; `projects.test.ts` covers privacy, identical 404s, uniqueness, simultaneous claims, restart persistence and the configured-admin switch | |
| V0.3.19 | Roles: `server/permissions.ts` (`ACTIONS`, `PERMISSION_MATRIX`, `can`, `authorize` returns the role, 404 for a non member and 403 for a missing action, `projectsInUse`); `apiHandlers.ts` authorizes every library call by `?project=` once a project exists (before that the library behaves as before, until V0.3.20 isolates storage); `projectApi.ts` checks `project.read` and `membership.read`; `setMembership` in `projectStore.ts`; `permissions.test.ts` checks the matrix and every role against direct upload, list, read and delete calls, including an organization administrator without membership | |
| V0.3.20 | Isolation: `libraryStore.ts` keeps one cache per directory (`caches`) and `withLibraryScope(projectId, task)` (`AsyncLocalStorage`, project id pattern `prj_` + 16 hex) selects `library/projects/<id>`; `getCollection`, `listCollections`, `saveCollection`, `deleteCollection`, `cleanupTempFiles` and `pruneLibrary` (which also walks the project directories) use `currentDir()`; `handleLibraryApi` authorizes and then runs the real handler inside the scope; `auditLog.ts` adds `project`; `projectIsolation.test.ts` covers guessed ids, cross-project dedupe, counts, delete, storage layout, audit and path-like project ids | |
| V0.3.21 | Access administration: `projectStore.ts` memberships match by actor id, lower-case subject or `group` (`membershipApplies`, strongest role wins), `setMembership` and `removeMembership` take a `Principal` and keep one administrator; `projectApi.ts` `handleMembers` serves `/api/projects/:id/members` behind `membership.read` and `membership.write` and records `member.set` and `member.remove` in the audit log (`AuditEntry.target`, `role`, `actor`); `src/pages/TeamPage.tsx` at `/team` with `src/lib/teamApi.ts` (sign-in redirect on 401); `membership.test.ts` | |
| V0.3.22 | Revocation: `createSessionStore().revokeSubject`; `projectApi.ts` ends the subject's OIDC sessions when a person is removed; `oidc.ts` stores `claimsAt` and `OIDC_CLAIMS_MAX_AGE_MINUTES` (default 15, 1 to 240) turns an old session into `{status: 'refresh'}` which the pipeline answers with 401 `reason: refresh` and the login URL; `/api/config` publishes `claimsMaxAgeMinutes`; `collectionLibrary.request` on 401 clears the kept session copy and CSRF token and dispatches `postscope:access-lost`; covered in `oidc.test.ts` and `identity.test.ts` | |
| V0.3.23 | Recipes: `docs/IDP_RECIPES.md` (shared settings block, Keycloak and Entra ID setup, first administrator, verification steps including removal and deprovisioning, troubleshooting table); `idpRecipes.test.ts` runs the settings block through `oidcSettingsProblems` and checks the recipes cover both providers and hold no secret-like values; the flow itself is exercised against a local identity provider in `oidc.test.ts`, the provider specific screens were written from the providers' documented settings and have not been run against live Keycloak or Entra tenants | |
| V0.3.24 | Metadata store: `server/metadataStore.ts` (`openMetadataStore(file, migrations)` on `node:sqlite`, `MIGRATIONS` v1 with `meta`, `org_admins`, `projects` (unique name ignoring case), `memberships` (role check, cascade), `Tx` with `run`, `get`, `all`, `transaction` as `BEGIN IMMEDIATE` with rollback, migration plus `user_version` in one transaction, `SchemaError` before any write for a future version, WAL and `busy_timeout`); `projectStore.ts` reads the whole team state into memory, applies each change to a draft and writes it back in one transaction (`readState`/`writeState`), imports `team/projects.json` once as `.migrated`; `resetProjectStore` closes the database; `metadataStore.test.ts` is the adapter contract (commit and rollback, ordered and resumable migrations, byte-identical file for a future schema, constraints) and `legacyTeamState.test.ts` the import | |
| V0.3.25 | Legacy migration: `server/libraryMigration.ts` `migrateLegacyLibrary` (inventory of plaintext, encrypted and unreadable records, `--dry-run`, project and owner through `ensureProject` and `setMembership`, backup to `library-backup/<time>` with `manifest.json`, byte-for-byte copy to `library/projects/<id>` with temporary file and rename, `library/migration.json` journal for resuming, hash verification and read-back through `withLibraryScope`, conflict detection, `--finalize` moves originals to `library/legacy-migrated`); `libraryCli.ts migrate`, `npm run library:migrate`; `libraryMigration.test.ts` uses a plaintext plus encrypted fixture library, an interrupted run, an unreadable file, a conflict and the CLI | |
| V0.3.26 | Revisions: schema v2 (`collections`, `revisions` with `UNIQUE (collection_id, seq)`); `server/revisions.ts` (`parseProvenance` validates source and environment digests, `recordRevision`, `revisionOf`, `revisionsOfCollection`, `renameLogicalCollection`, `forgetRevision`); the revision id is the record id so payload files are unchanged; `apiHandlers.ts` takes `collectionId`, `source`, `environments` on `POST`, adds `GET /api/collections/:id/revisions` and `PATCH /api/collections/:id`, and attaches `revision` to a read; `writeState` updates projects in place so the cascade never removes revisions; `revisions.test.ts` | |
| V0.3.27 | Paging: `libraryStore.ts` `listCollectionsPage` (sort `saved`, `name` or `size`, order, case-insensitive name search, limit 1 to 100, keyset cursor of the last record `{sort, order, key, id}` that is refused for another sort, `total` of matches inside the scope); `GET /api/collections` pages when `limit`, `cursor`, `q`, `sort` or `order` is given and otherwise returns the old list capped at 500 (`truncated`, `total`) with `Deprecation: true` and a `Link` header; `libraryPaging.test.ts` checks every sort and order, inserts and deletes between pages, search and totals per project, clamping, cursor and sort validation and the endpoint | |
| V0.3.28 | Project library page at /library (search, tag filter, latest-only, revision history, keyboard navigation); collection_tags in schema v3; PUT /api/collections/:id/tags; PATCH and PUT now require collection.upload |
| V0.3.29 | Optimistic concurrency: `server/concurrency.ts` (`ifMatch`, `etag`, `tokenOf`); schema v4 adds `collections.version`, bumped in the same transaction as every rename or tag change (`revisions.ts` `guarded`, `collectionState`, result `ok`, `missing` or `conflict`); member list token `membersToken` (hash of members and roles) checked inside the serialized `mutate` (`ConflictError`); `GET` returns `ETag`, writes accept `If-Match` and answer 409 with `code: conflict` and `current`; a write without `If-Match` stays unconditional; library tags and team page show reload or apply again; policy changes will reuse the helper |
| V0.3.30 | Backup and restore: `server/backup.ts` (`createBackup` snapshots metadata with `VACUUM INTO` while the service runs, copies records and audit files byte for byte, writes `manifest.json` with sizes, SHA-256, schema version, counts, key ids and its own integrity hash; `verifyBackup`; `restoreBackup` checks hashes, path safety, snapshot integrity and counts, requires keys that decrypt every encrypted record, copies to a temporary folder, verifies again and renames into a new or empty target); `libraryCli.ts` `backup`, `verify`, `restore [--dry-run]`; scripts `library:backup`, `library:verify`, `library:restore`; `backup.test.ts` uses a schema v2 plus plaintext and encrypted fixture, corrupt manifests, tampered and missing files, wrong and missing keys, live database and the command line |
| V0.3.31 | Readiness: `server/readiness.ts` (`readiness`, checks `schema`, `encryption`, `storage`, `capacity`, `audit`; each bounded to 2 seconds, cached 2 seconds with one shared run, reason codes only; state change logged once); `/api/health` is liveness only (no I/O); `/api/ready` returns 200 or 503; Docker `HEALTHCHECK` uses it; `STORAGE_MIN_FREE_MB`; saves refuse low space (507) and map `ENOSPC`, `EROFS`, `EACCES` to actionable messages; `readiness.test.ts` covers invalid key, unwritable library and audit folders, low space, newer schema, timeout, shared run and write failures |
| V0.3.32 | Policy model: `src/lib/policy.ts` (`resolvePolicy` layers deployment, project, local and minimums, floors for severity and pack states, `replacesDefaults` for the rules dialog; `migratePolicyDocument`, `POLICY_VERSION` 1, version 0 for unversioned files); `projectConfig.ts` `policyVersion`, `parseDeploymentPolicy`; browser `effectiveAuditOptions` and the CLI use the same resolution; CLI `--deployment-policy` and `POSTSCOPE_DEPLOYMENT_POLICY`, `Policy:` notice when a minimum overrules a setting; `policy.test.ts` compares browser and CLI findings for the same layers |
| V0.3.33 | Scan provenance: `src/lib/provenance.ts` (`buildProvenance`, `rulesetDigest`, `policyDigest`, `canonicalJson`, `provenanceSummary`); `ReportContext.provenance` is written to JSON (`provenance`, optional in the v2 schema), SARIF run properties, Markdown and HTML; the CLI computes it from the effective policy and `AuditResult.packs` and prints `Scan:`; the browser export builds it from the active options and weights; environments appear as name, kind, variable count and a digest of the names only; `provenance.test.ts` covers stable digests, reproduction, differing policies and environments, no values in any format, schema validity and CLI parity |
| V0.3.34 | Governed policy: `PolicyMode` (`open`, `governed`, `preview`) from `resolvePolicy`, `requiredRules` minimum, `AUDIT_POLICY_MODE` and `AUDIT_REQUIRED_RULES` published as `policyMode` and `requiredRules` in `/api/config`; `resolveAuditPolicy` returns `governedAudit` so browser storage never changes the governed result; header badge for previews; provenance records `policy.mode` and `run.origin` and `gateRefusal` allows only governed results from `ci` runs; CLI `--require-governed`; deployment policy `minimums.requiredRules`; tests for tampered browser storage, previews, gate refusal and the CLI gate |
| V0.3.35 | Project policy: schema v5 (`project_policy`, `policy_history`); `server/projectPolicy.ts` (`getProjectPolicy`, `setProjectPolicy` validates with `parseProjectConfig`, `PolicyInvalidError` lists every reason, `If-Match` version check, history); `GET/PUT /api/projects/:id/policy` (`policy.read`, `policy.write`, audit `policy.set`); `src/pages/PolicyPage.tsx` at `/policy` (structured rules, severities and packs, locked inherited settings, import and export, change summary, finding impact); `src/lib/policyDiff.ts`; the analyzer uses the selected project's published policy as the project layer; `projectPolicy.test.ts` and an e2e test |
| V0.3.36 | Input manifest: `src/lib/inputManifest.ts` (`buildInputManifest`, `selectEnvironment` never falls back, `parseManifestFile`, `manifestLines`); provenance gains `manifest` (inputs, selection `how`, `unresolved`, digest; labels excluded from the digest) and `gateRefusal` refuses unresolved inputs; CLI `--manifest` with sha256 pins and `--use-environment`; schema, Markdown, HTML and text report lines; `CompareSide.environment`; `inputManifest.test.ts` |
| V0.3.37 | Environment matrix: `src/lib/environmentMatrix.ts` (`runEnvironmentMatrix` per-environment rows, `differences`, worst row decides `overall`, `unknownVariables`, `MAX_MATRIX_ENVIRONMENTS` 8, named but missing environments are unresolved); CLI `--matrix`; `matrix` in JSON (schema), Markdown, HTML and text; `environmentMatrix.test.ts` |
| V0.3.38 | Baseline binding: `src/lib/baseline.ts` v2 `binding` (sources, policy digests, engine ruleset), `checkBaseline` (refusal for other collection or changed policy, warning for ruleset or unbound legacy), `baselineDelta`; CLI `--rebase-baseline`, JSON `baseline.binding`; tests in `cli.test.ts` |
| V0.3.39 | Team foundation acceptance: `tests/teamAcceptance.test.ts` (sign-in, two projects, two revisions, isolation, policy publish and conflict, governed CI gate, unresolved environment, backup verify and restore) and `docs/TEAM_FOUNDATION_ACCEPTANCE.md` (operator steps and C milestone evidence) |
| V0.4.0 | Finding occurrences: schema v6 `finding_occurrences`; `src/lib/occurrenceReconcile.ts` (`workflowId` scheme `fo1`, `reconcileOccurrences`); `server/occurrenceStore.ts` (`parseSeenOccurrences` accepts identifiers only, `reconcileRevision` refuses older revisions); `GET/POST /api/collections/:id/occurrences`; `occurrences.test.ts` |
| V0.4.1 | Finding lifecycle: `src/lib/findingLifecycle.ts` (statuses, allowed human transitions, `statusAfterScan`); schema v7 (`status` columns, `finding_status_history`); `POST /api/collections/:id/occurrences/status` with `expectedStatus` guard; counts keep accepted and in-progress occurrences in security totals; `findingLifecycle.test.ts`, `occurrences.test.ts` |
| V0.4.2 | Finding owners: `src/lib/findingOwner.ts` (owner and due date validation, `ownerState`, overdue); schema v8 (`owner_*`, `due_date`, `finding_assignment_history`); `POST /api/collections/:id/occurrences/owner` (member check); `GET /api/projects/:id/assigned`; list responses carry `ownerState` and `overdue`; tests in `occurrences.test.ts` |
| V0.4.3 | Ownership rules: `src/lib/ownershipRules.ts` (glob patterns over collection, folder, request; priority then specificity, ties between owners are ambiguous; `previewOwnership`); schema v9 (`ownership_rules`, `source_path`, `owner_source`); `GET/PUT /api/projects/:id/ownership`, `POST .../ownership/preview` and `/apply`; manual owners are never overridden; `ownershipRules.test.ts`, `occurrences.test.ts` |
| V0.4.4 | Triage inbox: `src/lib/inboxQuery.ts` (validated query, deep link params, `staleParts`); `server/inboxStore.ts` (`runInbox` server side filters and presets, saved views in schema v10 `saved_views`, private or shared); `GET /api/projects/:id/inbox` (`view=` re-runs a view under the caller's rights), `GET/POST/DELETE /api/projects/:id/views`; `inbox.test.ts`, `occurrences.test.ts` |
| V0.4.5 | Bulk triage: `server/bulkTriage.ts` (`bulkTriage` per item recheck of project, expected status and revision, `dryRun`, `MAX_BULK` 200, result with reasons and retry list); `POST /api/projects/:id/bulk` (role checked, audited as `bulk.triage`); tests in `occurrences.test.ts` |
| V0.4.6 | Notes and references: `src/lib/remediationNote.ts` (`sanitizeNote` rejects active content and redacts secrets, `parseReference` https only, strips query and fragment); schema v11 `finding_notes`; `server/findingNotes.ts`; `GET/POST /api/collections/:id/occurrences/notes` (add, remove by author or administrator); `remediationNote.test.ts`, `occurrences.test.ts` |
| V0.4.7 | Finding timeline: `src/lib/findingTimeline.ts` (entry types, kind observation or decision, stable ordering); `server/findingTimeline.ts` (first seen, not found and reopened by scans, status, owner and note history, project scoped, no evidence values); `GET /api/collections/:id/occurrences/timeline`; test in `occurrences.test.ts` |
| V0.4.8 | Exception requests: `src/lib/exceptionRequest.ts` (`validateExceptionRequest` lists every problem, scope of at most 20 workflow ids, expiry 1 to 365 days, `exceptionInForce`); schema v12 `finding_exceptions` and `finding_exception_scope`; `server/exceptionStore.ts` (explicit UTC clock, no double request, withdraw by requester); `GET/POST/DELETE /api/projects/:id/exceptions` (audited `exception.request`); `exceptionRequest.test.ts`, `occurrences.test.ts` |
| V0.4.9 | Exception approval: `exception.decide` action (reviewer, admin); `decideException` (separation via `EXCEPTION_REQUIRE_SEPARATION`, reason for refusal and revocation, approving sets accepted risk and keeps `present`, revoking reopens); `POST /api/projects/:id/exceptions/decision` (audited `exception.decide`); status and bulk calls can no longer grant or clear accepted risk; tests in `occurrences.test.ts` |
| V0.4.10 | Exception expiry: `sweepExpired` (server UTC clock, idempotent, reopens by actor `clock`), `exceptionNotices` and `GET /api/projects/:id/notifications`; scope change in `reconcileRevision` ends the exception and reopens (actor `rereview`); CLI `--now` and `POSTSCOPE_NOW`; `EXCEPTION_REQUIRE_SEPARATION` documented; tests in `occurrences.test.ts` and `cli.test.ts` |
| V0.4.11 | Baseline review: `src/lib/baselineReview.ts` (`compareBaselines`, blanket detection, review lines); schema v13 (`project_baselines`, `baseline_proposals`, `baseline_removed`); `server/baselineStore.ts` (server computed summary, separation, version conflict, admin only for blanket); `GET/POST /api/projects/:id/baseline`, `POST .../baseline/decision` (audited); CLI review lines and governed CI refusal; `baselineReview.test.ts`, `occurrences.test.ts`, `cli.test.ts` |
| V0.4.12 | Policy drafts: schema v14 (`policy_drafts`, review columns on `policy_history`); `server/policyDrafts.ts` (`createDraft`, `decideDraft`, `rollbackPolicy`, server computed summary and sample delta, separation, 409 on stale base); `GET/POST /api/projects/:id/policy/drafts`, `.../drafts/decision`, `.../policy/rollback` (audited `policy.decide`); `occurrences.test.ts` |
| V0.4.13 | Coverage: `src/lib/coverage.ts` (`buildCoverage`, `coverageLines`, `noFindingsText`, verdict clean, clean_with_gaps, findings); `provenance.coverage`; CLI text, Markdown, HTML and overview qualify an empty result; `coverage.test.ts`, `cli.test.ts` |
| V0.4.14 | Review snapshots: `src/lib/reviewSnapshot.ts` (`ReviewSnapshot`, `snapshotDigest`, `staleReasons`, `reviewGate`); schema v15 (`review_records`, update trigger); `server/reviewStore.ts` (server taken snapshot, ordered decisions); `GET/POST /api/collections/:id/reviews`, `GET .../reviews/gate` (audited `review.decide`); `reviewSnapshot.test.ts`, `occurrences.test.ts` |
| V0.4.15 | Governance acceptance: `tests/governanceAcceptance.test.ts` and `docs/GOVERNANCE_ACCEPTANCE.md` (closure, overrides, separation, revoke, expiry, recurrence, revoked membership, stale approval); `server/decisionEvidence.ts` and `GET /api/projects/:id/evidence` |
| V0.4.16 | Repair simulation: `src/lib/repairSimulation.ts` (`simulateRepair`, occurrence level, partial and uncertain findings); `narrowFix` and `RequestExclusions` in `repairEngine.ts`, `applyRepairPlan` takes exclusions; RepairPage per request selection, active weights and estimate notes; `repairSimulation.test.ts` |
| V0.4.17 | Repair preview worker: `src/workers/repair.worker.ts`, `src/lib/repairPreview.ts`, `src/lib/repairJobs.ts` (timeout, abort terminates worker, main thread fallback), `src/lib/versionedJobs.ts` (`createVersionedJobs`, `StaleJobError`), `useRepairPlan` hook, RepairPage prepares the plan asynchronously; `versionedJobs.test.ts` |
| V0.4.18 | Repair diff: `src/lib/repairDiff.ts` (`buildRepairDiff`, `maskDiffValue`, `repairDiffReport`; pointer, operation, risk, masked values, per fix variables, auth and environments); RepairPage "Review field changes" panel with copy and download; `repairDiff.test.ts` |
| V0.4.19 | Repair conflicts: `src/lib/repairConflicts.ts` (`detectRepairConflicts` measures overlapping JSON edits and order dependence, exclusive auth fixes, variable collisions; `applyCheckedRepairs`, `RepairConflictError`, `orderedPlan`); RepairPage lists conflicts and blocks apply until resolved; `repairConflicts.test.ts` |
| V0.4.20 | Repair round trip: `src/lib/repairInvariants.ts` (`REPAIR_SUPPORT` per fix kind, `SUPPORTED_SCHEMAS`, `verifyRepair` for item counts, top-level keys, info, stable JSON and undeclared regions); `applyCheckedRepairs` returns `invariants`, RepairPage reports violations; `repairRoundTrip.test.ts` with extension, id, script and disabled field fixtures |
| V0.4.21 | Post-repair verification: `src/lib/repairVerification.ts` (`verifyRepairedCollection` rescans with the same policy, classifies fixed, remaining, introduced, unverified; `findResidualSecrets` independent of the auditor, pointers and lengths only; verdict verified, incomplete, failed); RepairPage shows it after applying; `repairVerification.test.ts` |
| V0.4.22 | Repair plan and CLI: `src/lib/repairPlanFile.ts` (`createRepairPlanFile`, `applyRepairPlanFile`, `postscope-repair-plan` v1 with input sha256 and policy digest preconditions, nonsecret masked changes, verification before output); `postscope repair` dry run, `--plan`, `--apply --output`, `--force`, `--in-place`; docs/CI.md; `repairCli.test.ts` |
| V0.4.23 | Repair revisions: `POST /api/collections/:id/repairs` saves a repaired collection as a new revision (`source.kind` repair with `repairFrom` and plan sha256; 409 when made from an older revision or identical to an existing one; earlier revisions never change); `saveRepairedRevision` client helper; AnalyzeApp undo stack and RepairPage "Undo last repair", failed applies keep history and selection; `occurrences.test.ts` |
| V0.4.24 | Rule explanations: `src/lib/ruleExplanations.ts` (`explainRule`, basis literal, structure, pattern, absence, confidence, applicability, limits, remediation for all 77 rules); confidence in JSON, Markdown, HTML reports and the finding dialog; report schema `confidence` and `basis`; `ruleExplanations.test.ts` |
| V0.4.25 | Detection corpus: `tests/corpus/cases.ts` (27 synthetic labelled cases by input location and IAM platform, negatives with rationale), `tests/corpus.test.ts` (precision and recall by rule family, floors against regression), `npm run corpus`, `docs/DETECTION_QUALITY.md` (results describe the corpus only) |
| V0.4.26 | Partial analysis: `src/lib/analysisLimits.ts` (parser warnings, partly supported protocols, dynamic scripts, unresolved hosts); coverage gains `analysis` complete or partial and `limits`, a partial result is never clean; CLI `--require-complete-analysis` (reason `incomplete analysis`); report schema; `analysisLimits.test.ts` |
| V0.4.27 | Script analysis: `src/lib/scriptConstants.ts` (bounded constant propagation over const/let/var, concatenation, templates, computed keys; budgets 200 KB, 300 bindings, 24 terms; never executes), wired into `findScriptSecrets`; unresolved values never reported; corpus cases for aliases and dynamic false positives; `scriptConstants.test.ts` |
| V0.4.28 | Allowlists: `src/lib/allowlists.ts` (host, path, placeholder kinds; linear `*` glob, no regex; reason, expiry and scope; 50 entries, 120 characters, 4 literal characters minimum), `allowlists` in `.postscope.json` and policy layers, applied by the suppression engine with source `allowlist`, included in the policy digest; `allowlists.test.ts` |
| V0.4.29 | IAM context overrides: `src/lib/iam/context.ts` (`identityContext` with declared platforms by host glob and workflows handled elsewhere for disable or revoke; reason, place and optional expiry); declared platforms labelled in the profile; the four lifecycle and revocation absence rules honor declarations and list them as `declared context` gaps; secret and transport rules unchanged; `identityContext.test.ts` |
| V0.4.30 | Quality pack: optional `quality` rule pack (`src/lib/qualityRules.ts`, `src/lib/qualityChecks.ts`; five info rules for thin descriptions, error, pagination and idempotency examples, version metadata); never on under `auto`; saved response status code parsed; explained as absence with low confidence; report schema pack enum; `qualityPack.test.ts` |
| V0.4.31 | Rule maintenance: `src/lib/ruleGovernance.ts` (`PACK_MAINTENANCE` per pack with maintainer, sources, review date, fixture requirement; rule contract of id, title, severity, pack), `tests/ruleContract.snapshot.json` and `npm run rules:snapshot -- --note`, baselines record the contract and warn on incompatible changes, `docs/RULE_MAINTENANCE.md`, `ruleGovernance.test.ts`, `hygieneRules.test.ts` (evidence for four hygiene rules) |
| V0.4.32 | Guided first finding: `src/lib/walkthrough.ts` (sample marker, step state, events), `GuidedWalkthrough` panel in the dashboard shell (privacy, evidence, manual rotation, repaired copy), real imports clear the sample marker; `docs/FIRST_FINDING.md`; `walkthrough.test.ts` |
| V0.4.33 | Accessible journeys: `ConfirmDialog` (alert dialog, starts on Cancel, focus returns) guards Reset repairs; polite live region announces apply, undo, reset and download; static checks in `accessibilityJourneys.test.ts` (dialog titles, headings incl. Identity, icon-only names); e2e axe for identity page and discard confirmation with keyboard focus return; `docs/ACCESSIBILITY_JOURNEYS.md` |
| V0.4.34 | Dense evidence: `src/lib/evidenceView.ts` (first page 12, expand step 25, render budget 200, stable opaque anchors, explicit notice of hidden and unrecorded evidence, request context without query strings), `FindingEvidence` expansion, wrapping control and focus handling; `docs/EVIDENCE_REVIEW.md`; `evidenceView.test.ts` |
| V0.4.35 | Review links: `src/lib/reviewLinks.ts` (opaque project and revision ids plus an optional rule id, nothing else), `/review/...` route and `ReviewLinkPage` (sign in, open revision, uniform recovery page), `GET /api/projects/:id/review-link/:revisionId` (membership check, identical 404 for every unavailable cause); `docs/REVIEW_LINKS.md`; `reviewLinks.test.ts`, `reviewLinkApi.test.ts` |
| V0.4.36 | Comparison: duplicate method and URL requests are ambiguous and never paired by position, a person mapping resolves them (`options.mapping`, Compare page choices); `comparability` reports policy, ruleset, environment and input differences with notes; text, Markdown and JSON reports; `docs/COMPARISON.md`; `compareAmbiguity.test.ts` |
| V0.4.37 | Team review report: `src/lib/teamReport.ts` (unresolved occurrences, owners, due dates, accepted risks with approved exceptions, approval validity, freshness, provenance, next actions; external profile drops people and names), `GET /api/projects/:id/team-report` (JSON or Markdown), `docs/TEAM_REVIEW_REPORT.md`; `teamReport.test.ts`, `teamReportApi.test.ts` |
| V0.4.38 | Secret rotation handoff: `src/lib/rotationGuide.ts` (credential rules, provider guidance and console links, record validation that refuses credentials), `server/rotationStore.ts` and `GET/POST /api/projects/:id/rotation`, append-only `rotation_records` table (metadata schema v16), rotation state in the team review report and decision evidence; `docs/SECRET_ROTATION.md`; `rotationGuide.test.ts`, `rotationApi.test.ts` |
| V0.4.39 | Pilot checkpoint (milestone D5 close): `tests/pilotWorkflow.test.ts` rehearses import, assign, exception, rescan and shared review end to end; `docs/PILOT_CHECKPOINT.md` holds the moderated pilot protocol, consent and privacy rules and an empty results sheet (no participant result recorded yet) |
| V0.5.0 | Service tokens: `src/lib/serviceToken.ts` (token format, scopes, lifetime rules), `server/serviceTokens.ts` (digest-only storage, create, rotate with grace, revoke, constant-time verify, last use), `/api/projects/:id/service-tokens` for administrators, `/api/ingest/*` authenticated by token alone (`GET /api/ingest/self`), uniform 401 and failure throttling, audit actions, metadata schema v17; `docs/SERVICE_TOKENS.md`; `serviceToken.test.ts`, `serviceTokenApi.test.ts` |
| V0.5.1 | Scan ingestion schema: `src/lib/scanIngest.ts` strict validator (size, version, unknown and credential-bearing fields, HTML-safe text, identifiers, enums, project scope) and `docs/schemas/postscope-ingest.v1.schema.json`; `POST /api/ingest/validate` (token, dry run, nothing stored); `readJsonText` in `server/http.ts`; `docs/INGEST_SCHEMA.md`; `scanIngest.test.ts`, `ingestValidateApi.test.ts` |
| V0.5.2 | CI ingestion: `POST /api/ingest/scans` (service token, required `Idempotency-Key`, one scan per run, 409 on a changed document), `server/ciScans.ts` and `ci_scans` table (metadata schema v18, summaries only, latest 500 per project), `src/lib/ciTrust.ts` (token-only results are `unverified` and cannot satisfy a trusted gate), `GET /api/projects/:id/ci-scans`, audit action; `docs/INGEST_SCHEMA.md`; `ciScans.test.ts` |
| V0.5.3 | Trusted gate provenance: `src/lib/ciTrust.ts` (`evaluateTrust`, binding validation, 24 hour window), HMAC-SHA256 signature check with operator-controlled `INGEST_SIGNING_KEYS` (`server/ingestTrust.ts`), `GET/PUT /api/projects/:id/ingest-trust` (`ingest_trust` table, schema v19), scans stored `verified` only when signed, from the configured source, current and under the published policy; a wrong signature is refused; optional `run.workflow`; `docs/CI_TRUST.md` with assurance limits; `ingestTrust.test.ts` |
| V0.5.4 | Single-pass reports: repeatable `--report <format>=<file>` in `cli/postscope.ts` (one analysis, same input and policy digest in every file, exit codes kept, unwritable or duplicate targets exit 2), `action.yml` now scans once and writes SARIF, the job summary and optional `junit-output` and `json-output`; `docs/CI.md`; `cli.test.ts` |
| V0.5.5 | Changed-file scanning: `--changed-since <rev>` with `--include`, `--exclude` and `--scope-report` (`cli/changeScope.ts`: deterministic plan, read-only Git without hooks, shared policy/baseline/manifest/environment changes rescan affected collections, deleted and no-match cases explicit, file hashes in the scope report); `docs/CI.md`; `changeScope.test.ts` |
| V0.5.6 | Fork-safe pull request reporting: untrusted scan and trusted summary workflow templates (`examples/ci/`), `postscope summarize` and `src/lib/prSummary.ts` (uploaded report treated as data, bounded and escaped output, never run or re-scanned), action input `profile`; `docs/CI.md`; `prSummary.test.ts` (including static checks of both workflows) |
| V0.5.7 | CI templates: `examples/ci/` GitHub, GitLab, Azure DevOps and plain shell templates (one scan, release tag pinned, reports kept after failure, exit code kept); `docs/CI.md`; `ciTemplates.test.ts` runs the shared command on a clean collection, a new critical finding and an approved exception |
| V0.5.8 | Format adapter contract: `src/lib/formatAdapter.ts` (capabilities, detect, parse, registry; Postman adapter returns exactly what `parseCollection` returns), `adapterGaps` in coverage so an adapter with unsupported capabilities makes the analysis partial; `docs/ADAPTERS.md`; `formatAdapter.test.ts` |
| V0.5.9 | OpenAPI input: `src/lib/openapi/parse.ts` (JSON and YAML core schema via `js-yaml`, 2 MB limit, version validation, expanded-size and depth limits, circular alias and network `$ref` rejected) and `normalize.ts` (stable operations); `js-yaml` is now a direct dependency; `docs/OPENAPI_INPUT.md`; `openapiParse.test.ts` with JSON and YAML fixtures |
| V0.5.10 | Local reference resolution: `server/openapiRefs.ts` (relative and internal `$ref` under an approved real-path root; network, traversal and symlink escape refused; cycle, depth, file, byte and reference limits; unresolved refs kept with a diagnostic); `parseStructuredText` shared with the parser; `docs/OPENAPI_INPUT.md`; `openapiRefs.test.ts` |
| V0.5.11 | Operation matching: `src/lib/openapi/match.ts` (method and normalized path, explicit base URL bindings and server checks; exact, probable, ambiguous and unmatched with reasons; uncovered operations and clarifications); `docs/OPENAPI_INPUT.md`; `openapiMatch.test.ts` |
| V0.5.12 | Declared auth drift: `src/lib/openapi/authDrift.ts` (operation and inherited security alternatives, optional auth and multiple schemes against the configured auth; missing, mismatch, location, partial, undeclared and unknown kinds; always a declared-contract mismatch with a runtime-not-tested notice); `normalize.ts` keeps security alternatives and scheme details; `openapiAuthDrift.test.ts` |
| V0.5.13 | Contract checks: `src/lib/openapi/schema.ts` (bounded JSON Schema subset, nullable and composed schemas, run-time variables accepted, unsupported keywords disclosed) and `contract.ts` (spec examples and matched requests: content type, body, required parameters; issues carry the spec JSON pointer); `openapiContract.test.ts` |
| V0.5.14 | Contract change review: `src/lib/openapi/changeReview.ts` (added, removed and potentially breaking operations, parameters, auth and servers with the affected collection requests; coverage before and after; reading differences for format, adapter and policy kept separate, with a runtime-not-described notice); `openapiChangeReview.test.ts` |
| V0.5.15 | Contract evidence: `src/lib/openapi/sourcePointer.ts` (JSON pointer to line and column in YAML and JSON), `contractEvidence.ts` (located issues, SARIF and Markdown under the `postscope.contract.*` rule ids and tool name, coverage lines); `examples/spectral/.spectral.yaml` and a Spectral recipe in `docs/OPENAPI_INPUT.md`; `openapiEvidence.test.ts` |
| V0.5.16 | Bruno static import: `src/lib/bruno/parse.ts` (pinned `.bru` subset, never executes scripts) and `collection.ts` (Bruno to the shared normalized collection, source map to file and line, adapter with capabilities and explicit unsupported-syntax warnings), `server/brunoReader.ts` (bounded, root-contained folder read); fixtures; `docs/BRUNO.md`; `brunoParse.test.ts` |
| V0.5.17 | Bruno folder and environment semantics: `collection.bru` and `folder.bru` (headers, auth, variables, order), `auth: inherit` resolved by the shared analysis, request variables applied, `environments/*.bru` read as nonsecret manifests with secret names unknown, selectable by name, per-collection isolation; `brunoSemantics.test.ts` |
| V0.5.18 | Bruno evidence and repair boundaries: `src/lib/bruno/evidence.ts` (findings to file and line, masked previews; one verified text-preserving edit for header and auth values; everything else manual guidance) and `canUsePostmanRepair` refusing the Postman repair engine for non-Postman files; `brunoEvidence.test.ts` |
| V0.5.19 | Adapter compatibility corpus: `src/lib/compatibility.ts` (support table generated from adapter capabilities, versions, round-trip guarantees, gaps) with `docs/COMPATIBILITY.md` kept in sync by a test, `src/lib/formatDetect.ts` (file and folder detection with plain unsupported-file messages), Postman and Bruno corpus fixtures that agree on secret checks; `adapterCorpus.test.ts` |
| V0.5.20 | Opt-in Postman retrieval: `cli/postmanFetch.ts` and `postscope fetch postman` (one GET with the key from an environment variable only, redirects refused, timeout and size cap, source id, digest, revision and time recorded, key scrubbed from errors); offline commands verified free of network calls; `docs/POSTMAN_FETCH.md`; `postmanFetch.test.ts` |
| V0.5.21 | Bounded retrieval: only the two Postman API hosts over https, redirects validated (loopback, private, metadata and unapproved hosts refused, key not carried to another host, 3 hops), streamed 10 MB cap, `--key-file` with link and permission checks, `--region`, token-free `--verbose`; `postmanFetchHardening.test.ts`; `docs/POSTMAN_FETCH.md` |
| V0.5.22 | Source provenance: `src/lib/sourceProvenance.ts` (record, freshness, locally-modified and unverified states, retry reconciliation that keeps the revision when content is unchanged), `fetchPostmanCollection` records the file digest, `postscope fetch status`, fetch refused before any request over an edited or unrecorded output unless `--overwrite`; `sourceProvenance.test.ts` |
| V0.5.23 | Scheduled recipe: `examples/ci/scheduled-fetch.sh`, `scheduled-fetch.yml` and `scheduled-fetch.gitlab-ci.yml` (CI-owned schedule, single-job key scope, reports only, fetch exit codes 10 to 14, retry of rate limit and unavailable source then fail, freshness check before scan); `docs/CI.md`; `scheduledFetch.test.ts` |
| V0.5.24 | Integration event contract v1: `src/lib/integrationEvents.ts` (closed schema, event types for finding and review changes, stable event ids from type, project and source change, canonical bytes, 4 KB cap, secret detectors and credential field names refused, unsupported versions refused), `docs/schemas/postscope-event.v1.schema.json`, `docs/INTEGRATIONS.md`; `integrationEvents.test.ts` |
| V0.5.25 | Durable outbox: schema v20 `outbox` table, `server/outboxStore.ts` (event queued in the transaction of the change, one row per project, destination and event id, lease based claim, attempt counted when taken, completion ignored for a lost lease, dead-letter listing, requeue, prune, 5000 backlog cap) and `src/lib/outboxPolicy.ts` (transient or permanent classification, exponential backoff capped at 6 hours with key-derived jitter, 8 attempt cap); `outbox.test.ts` |
| V0.5.26 | Signed webhooks: `server/webhooks.ts` (`t=,k=,v1=` HMAC-SHA256 over timestamp and body, receiver `verifyWebhook` and `ReplayGuard`, 300 s tolerance, https only, `WEBHOOK_ALLOWED_HOSTS` allowlist, name resolved once and the connection pinned to the checked address, mixed or private answers refused, no redirects, `WEBHOOK_INTERNAL_HOSTS` internal policy), `WEBHOOK_SECRETS` scoped per project and destination, shared `src/lib/networkAddress.ts`, `refused` outcome in the outbox; `docs/WEBHOOKS.md`; `webhooks.test.ts` |
| V0.5.27 | Integration administration: schema v21 `integration_destinations`, `server/integrations.ts` and `src/lib/integrationAdmin.ts`, `/api/projects/:id/integrations` (administrators only: save, remove, pause, resume, rotate among operator-configured keys, synthetic `integration.test` event that reads no project data and is not queued, key health with actions for missing, expiring and expired keys, host-only address and reason-only failures, 10 destination cap, audit entries); `integrations.test.ts` |
| V0.5.28 | GitHub issue handoff: schema v22 `issue_links`, `src/lib/issueHandoff.ts` (redacted catalog-only body, hidden marker, preview digest) and `server/githubIssues.ts` (api.github.com only, no redirects, `GITHUB_ISSUE_REPOS` allowlist, per project and repository token in `GITHUB_ISSUE_TOKENS`, preview then publish with 409 on drift, one issue per finding, lost response adopted by marker, closed or deleted issues left alone, rate limit, denial and outage stop the run, findings never changed), `/api/projects/:id/issues` for administrators; `docs/GITHUB_ISSUES.md`; `githubIssues.test.ts` |
| V0.5.29 | GitLab issue handoff: provider-neutral `server/issuePublisher.ts` (GitHub moved onto it), `server/gitlabIssues.ts` (`host/group/project`, `GITLAB_ISSUE_TARGETS` per project with project access token, iid addressing, rate limit with Retry-After, lost response adopted by marker) and `server/pinnedHttp.ts` (https, configured host only, public addresses unless named in `WEBHOOK_INTERNAL_HOSTS`, rebinding-safe pinned connection, no redirects, size cap); API `provider` field; `docs/GITLAB_ISSUES.md`; `gitlabIssues.test.ts` |
| V0.5.30 | Notification preferences and digests: schema v23 (`notification_preferences`, `notification_ledger`, `notification_project_settings`), `src/lib/notificationRules.ts` and `server/notifications.ts` (owner mentions, new critical for reviewers and administrators, expiring exceptions, delivery failures for administrators; per-member categories, quiet hours across midnight, daily or weekly digest held and delivered once per project; dedupe by category, subject and state so unchanged scans repeat nothing; role checked at evaluation so a revoked member gets nothing; audit log untouched), project webhook event type routing with `emitProjectEvent`, `examples/receivers/chat-relay.mjs` for Slack and Teams; `docs/NOTIFICATIONS.md`; `notifications.test.ts`, `chatRelay.test.ts` |
| V0.5.31 | Connector acceptance and outage drill: `tests/connectorDrill.test.ts` (rejected key then rotate and replay, 429 and 5xx backoff, unreachable receiver to dead letter then replay, redirects not followed, removed destination, lost acknowledgement delivered once, replay and tamper checks, and a search of every outgoing byte for credentials and collection content), `server/deliveryWorker.ts` started from `server/index.ts` while webhooks are allowed, `POST /integrations/:id/replay` for administrators with audit, receivers keep event ids 48 hours; `docs/INTEGRATION_RECOVERY.md` |
| V0.5.32 | Declarative custom rule schema: `src/lib/customRules.ts` (closed vocabulary of 13 selectors and 10 operations, the single action `report`, `CUSTOM_` ids, `where` by method and folder, whole-or-nothing validation, `checkPattern` refusing lookarounds, backreferences, repeated groups and long repeats, bounded evaluation with clipped values, per rule finding caps and a step budget, findings carry locations and never values), `customRules` key in `.postscope.json`; `docs/CUSTOM_RULES.md`; `customRules.test.ts` |
| V0.5.33 | Custom rule preview and fixtures: `src/lib/ruleWorkbench.ts` (examples with `report` or `pass`, matches and accepted requests, preview-only switches), `src/lib/deadlineWorker.ts` and `src/workers/ruleWorkbench.worker.ts` (worker ended after 3 s), `/rules` page `RuleWorkbenchPage.tsx` (never saves or publishes); script secret scanner no longer repeats an auth scheme literal; `ruleWorkbench.test.ts` |
| V0.5.34 | Versioned rule pack distribution: `src/lib/rulePackArtifact.ts` (canonical sha256 digest, `minVersion`, examples must pass, relative paths only, no download), `pinnedRulePacks` in `.postscope.json`, `cli/teamRules.ts` (inline and packed rules in the scan, counted by `--fail-on`, `teamRules` in the JSON report with pack digests); `rulePackArtifact.test.ts` |
| V0.5.35 | Organization policy overlays: `src/lib/policyOverlay.ts` (`resolveWithOverlays`, source per setting), `extends` in `.postscope.json`, `cli/policyOverlays.ts`, `postscope policy explain [--json]`; `resolvePolicy` now reads severities as written, so default-valued minimums hold; `policyOverlay.test.ts` |
| V0.5.36 | Editor diagnostics: `cli/diagnostics.ts` (`file:line:column: severity RULE: message`, `--json`, project policy applied) for Postman exports, OpenAPI example checks and Bruno folders; `docs/EDITOR_DIAGNOSTICS.md` (VS Code task); `diagnostics.test.ts` |
| V0.5.37 | Pack author guide: `docs/CONTRIBUTING_RULES.md` (rules, adapter checklist, fixtures, licenses, budgets), `examples/rule-packs/starter.json`, `scripts/seal-pack.ts`; `starterPack.test.ts` |
| V0.5.38 | Onboarding: `src/lib/onboarding.ts` (GitHub, GitLab, Azure; names only, never secret values), `cli/init.ts` (preview, `--write` never replaces), `/setup` page `SetupPage.tsx`, `html-output` in `action.yml`; `onboarding.test.ts` |
| V0.5.39 | Integration pilot checkpoint: `docs/INTEGRATION_PILOT.md` (protocol; real pilots not run), `tests/integrationPilot.test.ts` (init, gate on clean and risky input, Bruno and OpenAPI diagnostics) |
| V0.6.0 | Performance profile: `scripts/profile.ts` (`npm run profile`; json, parse, audit, score, evidence, transfer, repair, export), `docs/PERFORMANCE_PROFILE.md` (audit and export dominate; Node timings, not browser); `profile.test.ts` |
| V0.6.1 | Indexed lookups: `src/lib/lookupIndex.ts` (requests by id, findings by request, affected sets, one per list in a `WeakMap`) used by `findingsForRequest`, `requestLabelById` and repair planning; same order as a full scan; `lookupIndex.test.ts` |
| V0.6.2 | Bounded rendering: `src/lib/pageWindow.ts` and `src/components/Paged.tsx` on the identity client and token tables and repair request choices (50 rows per step, total announced); `pageWindow.test.ts` |
| V0.6.3 | Less duplication: `findingImpact` audits shallow copies instead of `structuredClone` (about 18 MB and 40 ms saved per preview on the long-bodies case); input left unchanged; `policyDiffCopy.test.ts`. Repair and redaction still clone the raw file, which they edit |
| V0.6.4 | Batch CLI: `cli/batch.ts` (`postscope batch`, one child process per file, `--concurrency` 1 to 8, `--timeout`, SIGINT cancel, output capped and printed in input order, exit 2 over 1 over 0); `batch.test.ts` |
| V0.6.5 | Large reports: `MAX_SARIF_RESULT_BYTES` (8 MB) in `reportExport.ts`, least severe results dropped first with a run notice; the gate is unaffected because it reads findings, not the report; `sarifLimits.test.ts`. CLI streaming and browser export in a worker are not done |
| V0.6.6 | Comparison scaling: request groups in `compare.ts` are appended in place and mapped targets checked through a set; ambiguous groups stay unpaired; `compareScaling.test.ts` (16 000 requests with one URL) |
| V0.6.7 | User visible budgets: `scripts/budgets.ts` and `scripts/budgets.json` (`npm run budgets -- --check`, in CI with a report artifact), `docs/PERFORMANCE_BUDGETS.md` (p50, p95, memory, fixtures, machine; Node timings, not browser rendering); `budgets.test.ts` |
| V0.6.8 | Durable audit: `auditLog.ts` fsyncs each line, writes an attempt line (`attempts-YYYY-MM.jsonl`) before changes and fails closed with 503 (library, project and ingest APIs); one event per request key; fault tests in `server.test.ts` |
| V0.6.9 | Audit coverage: `denied` recorded in `permissions.authorize`, `retention.prune` before removal in `libraryStore.ts`, events for bootstrap, project, ownership, webhooks, preferences and exports in `projectApi.ts`; `auditCoverage.test.ts` |
| V0.6.10 | Audit integrity: `server/auditExport.ts` and `library audit-export` / `audit-verify` (sequence and hash chain per event, checkpoint, offline verify; a retained external checkpoint is what shows a full rewrite); `auditExport.test.ts` |
| V0.6.11 | Field encryption: `server/fieldCrypto.ts` (library keys, column and row bound, fails closed; `resealFields` in `library encrypt`, resumable); classification table in `docs/DEPLOYMENT.md`; review and rotation records stay plain because they are immutable; `fieldEncryption.test.ts` |
| V0.6.12 | Retention: `server/retention.ts` and `/api/projects/:id/retention` (preview with digest, apply exactly that; approved and latest versions protected, also from library limits; audit files untouched; API only, no screen yet) |
| V0.6.13 | Project lifecycle: `server/projectLifecycle.ts` (`export`, `deletion`, `deletion/purge`; `PROJECT_LEGAL_HOLD`, `PROJECT_DELETION_GRACE_DAYS`, `BACKUP_RETENTION_DAYS`; no promise of physical erasure; API only) |
| V0.6.14 | Integrity: `server/integrity.ts` and `library check [--quarantine]` (database check, corrupt, key unavailable, missing and orphan records; only corrupt files move, nothing is deleted); `integrity.test.ts` |
| V0.6.15 | Recovery drill: `scripts/recoveryDrill.ts` (`npm run drill:recovery`), `docs/RECOVERY.md` (RPO is the backup interval, RTO 15 min on the reference set, measured locally, unrecoverable cases); `recoveryDrill.test.ts` |
| V0.6.16 | Threat model: `docs/THREAT_MODEL.md` (12 boundaries, owner role, control, test, one accepted risk for a privileged operator; no independent assessment); `threatModel.test.ts` fails on a missing test or an open high threat |
| V0.6.17 | Authorization matrix: `server/routeCatalog.ts` lists every route and its access; `authorizationMatrix.test.ts` calls each project route as outsider and lacking roles and fails when routing changes without the catalogue |
| V0.6.18 | Fuzzing: `tests/fuzz.test.ts` (seeded, `FUZZ_SEED` and `FUZZ_ROUNDS`, time budget per input); fixes in `safeText.ts`, `secretFieldsFor`, `secretPatterns.ts`, `scriptSecrets.ts` and `jwt.ts` |
| V0.6.19 | Export corpus: `tests/exportCorpus.test.ts` (markup, links, formulas, forged XML, bidi, secret canaries and external profile across HTML, Markdown, SARIF, JSON, JUnit, CSV, comparison); `src/lib/bidi.ts`; JSON and SARIF keep characters as data. Viewers were not tested by opening files |
| V0.6.20 | HTTP abuse: `server/serverLimits.ts` (header and request timeouts enforced every 5 s), `httpAbuse.test.ts` (413, 415, bad bytes, giant headers, slow headers and body, forged X-Forwarded-For, nothing sensitive logged); cookie flags and token revocation stay in the OIDC and token tests |
| V0.6.21 | Dependencies: `scripts/auditCheck.mjs`, `docs/advisory-exceptions.json`, CycloneDX list in CI, actions pinned by commit, `supplyChain.test.ts` (no development code in the image bundle). The base image is not scanned here |
| V0.6.22 | Assessment package: `docs/SECURITY_ASSESSMENT.md`, `scripts/assessmentTarget.ts`, `assessment.test.ts` (project isolation, matrix matches the code). Gate unmet: no independent review |
| V0.6.23 | Finding register: `docs/SECURITY_FINDINGS.md`, evidence files checked by `assessment.test.ts`. Gate unmet: no independent review, so no independent finding has been closed |
| V0.6.24 | Metrics: `server/metrics.ts` (Prometheus text, fixed labels, `METRICS_TOKEN`), `metrics.test.ts` (off by default, canaries absent, series count fixed) |
| V0.6.25 | Errors: `server/errorCodes.ts`, reference shown by the web app for 5xx and 413 (`errorReference.ts`), `X-Request-Id` on every API answer, job ids on failed background runs, redacted `errorFields`, `errorCorrelation.test.ts` |
| V0.6.26 | Runbooks: `docs/RUNBOOKS.md` (alert rules for identity, disk, keys, audit, schema, delivery queue; integrations never fail readiness), `postscope_check_ok`, `postscope_delivery_overdue_seconds`, `runbooks.test.ts`. Alert rules not tried against a real Prometheus |
| V0.6.27 | Support bundle: `server/supportBundle.ts` via `library support-bundle` (preview, `--exclude`, `--out`, `--log`), fixed file list and fixed log messages, `supportBundle.test.ts` with canaries |
| V0.6.28 | Trends: `src/lib/trends.ts`, `server/trends.ts`, `trends` route (collection.list); cohorts break on policy, rules or trust change and partial scans resolve nothing; `trends.test.ts`. API only, no screen |
| V0.6.29 | Portfolio: `server/portfolio.ts`, `/api/portfolio` (memberships only, `staleDays`), scan and workflow ids for traceability, `portfolio.test.ts`. API only, no screen |
| V0.6.30 | Delivery health: `server/deliveryHealth.ts` (state, oldest waiting, next retry, dead letters; incident after 30 min, in memory), `postscope_delivery_incidents`, `deliveryHealth.test.ts`. API, log and metrics only, no screen |
| V0.6.31 | Objectives: `docs/SERVICE_OBJECTIVES.md` (proposed targets, capacity defaults, unsupported workloads), `serviceObjectives.test.ts`. No pilot data: availability and concurrent load unmeasured |
| V0.6.32 | Writer lock: `server/dataLock.ts` (SQLite exclusive transaction on `writer.lock.db`), taken by the server with team storage and by `library encrypt`, `migrate`, `check --quarantine`; `dataLock.test.ts`. Local volumes only |
| V0.6.33 | Compose: `deploy/compose.prod.yaml`, `BASIC_AUTH_PASSWORD_FILE`, `METRICS_TOKEN_FILE`, `composeProfile.test.ts`, release check covers its version. Sign in, save, backup, verify and upgrade run on Docker Desktop; TLS service and a Linux host not tried |
| V0.6.34 | Samples: `SamplesApp.tsx` renders `IdentityPage` when the identity profile is not empty |
| V0.6.35 | Web: `importSelection.ts`, `loadedInput.ts`, `bruno/browserReader.ts`, `openapi/browserContract.ts`; Bruno stays in the browser, Postman-only features are gated |
