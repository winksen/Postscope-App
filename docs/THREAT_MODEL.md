# Threat model

The trust boundaries PostScope has, what can go wrong at each, what stops it and which test shows that. The scope of
`docs/SECURITY.md` applies. This is the maintainers' own analysis. **No independent security assessment has been done.**

Impact is high when a success exposes another project's data or secrets, runs attacker code, or changes a decision
without trace. A row is `open` when the control is missing or untested. `tests/threatModel.test.ts` fails when a named
test file does not exist or a high impact row is open, which blocks the release.

| ID | Boundary | Owner | Misuse case | Control | Test | Impact | Status |
|---|---|---|---|---|---|---|---|
| T1 | Untrusted collection into the parser | Engine maintainer | A crafted file hangs, crashes or exhausts memory | Size, depth and count limits; worker with cancel | `inputLimits.test.ts`, `analysisLimits.test.ts` | medium | mitigated |
| T2 | Collection text into reports and the page | Engine maintainer | Script or markup in a name executes, or a secret appears in an export | Escaping per format, masking, privacy profiles | `redactionAndReports.test.ts`, `reportPrivacy.test.ts` | high | mitigated |
| T3 | Browser report into the server | Server maintainer | A client submits findings or an approval it invented | Server computes snapshots and digests; CI results carry a trust level | `reviewSnapshot.test.ts`, `ingestTrust.test.ts` | high | mitigated |
| T4 | Identity provider and trusted proxy | Server maintainer | A forged identity header or token signs in as someone else | Header accepted only from listed peers; OIDC checks issuer, audience, signature and nonce | `server.test.ts`, `oidc.test.ts` | high | mitigated |
| T5 | Person to project data | Server maintainer | A member of one project reads or changes another | Deny by default permissions; per project storage | `permissions.test.ts`, `projectIsolation.test.ts` | high | mitigated |
| T6 | CI service token | Server maintainer | A leaked token reads data or forges a verified result | Upload only scope, hashed at rest, rotation, signature trust | `serviceToken.test.ts`, `serviceTokenApi.test.ts`, `scanIngest.test.ts` | high | mitigated |
| T7 | Project rules from a repository | Engine maintainer | A rule runs code, backtracks for ever or lowers a required rule | Declarative rules only, bounded patterns, policy floor | `customRules.test.ts`, `rulePackArtifact.test.ts`, `policyOverlay.test.ts` | high | mitigated |
| T8 | Outgoing webhooks and issue publishing | Server maintainer | A destination reaches an internal service or receives secrets | Address allowlists, pinned connections, minimized events | `webhooks.test.ts`, `integrationEvents.test.ts`, `githubIssues.test.ts` | high | mitigated |
| T9 | Retrieval of OpenAPI references and Postman sources | Server maintainer | A reference points at an internal address or an oversized file | Host allowlist, private address refusal, size and time bounds | `openapiRefs.test.ts`, `postmanFetchHardening.test.ts` | high | mitigated |
| T10 | Administrator and operator | Operator | A privileged person changes or removes history | Audit before change, hash chained export with an outside checkpoint | `server.test.ts`, `auditCoverage.test.ts`, `auditExport.test.ts` | high | accepted |
| T11 | Data at rest | Operator | A copied disk or backup exposes collections and notes | Record and field encryption, keys apart from backups | `libraryEncryption.test.ts`, `fieldEncryption.test.ts`, `backup.test.ts` | medium | mitigated |
| T12 | Shared service availability | Operator | A client floods writes or sign in attempts | Rate limits, body limits, quotas | `security.test.ts`, `server.test.ts` | medium | mitigated |

## Accepted risks

- **T10:** whoever controls the host can rewrite the database and the local audit files. Only a checkpoint kept
  elsewhere shows it. See "Verifiable export" in `docs/DEPLOYMENT.md`.
- A single process serves one data folder. Running two against it is unsupported (see the deployment guide).

## Review

Update the table when a boundary is added. A new row needs an owner role, a misuse case and a test.
