# Input format compatibility

PostScope analyzes one normalized collection. Each input format is read by an adapter (see ADAPTERS.md) that states what it understands. A capability that is not full is listed as a gap in every result made with that format, so a clean result for a format that reads less than Postman is never scored as if it had been fully checked.

The table below is generated from the adapters' own declarations (`src/lib/compatibility.ts`) and a test fails when this file differs from it.

<!-- compatibility:start -->
| Capability | Postman collection | Bruno collection | OpenAPI description |
|---|---|---|---|
| requests | Full | Full | Partial |
| folders | Full | Full | No |
| auth | Full | Partial | Partial |
| headers | Full | Full | No |
| bodies | Full | Partial | No |
| scripts | Full | Partial | No |
| variables | Full | Partial | No |
| environments | Full | Partial | No |
| savedResponses | Full | No | No |
| sourcePointers | Full | Full | Full |
| repair | Full | Partial | No |

### Versions

- **Postman collection**: Collection v2.0 and v2.1; environments and globals exports
- **Bruno collection**: .bru files with bruno.json version "1"
- **OpenAPI description**: 3.0.x and 3.1.x (JSON and YAML), local files only

### Round trip

- **Postman collection**: Repairs rewrite the exported JSON; unrelated content is preserved and every change is verified.
- **Bruno collection**: Files are never rewritten by the Postman repair engine. Only a header or auth value can become a variable, as a verified single line edit; other fixes are manual.
- **OpenAPI description**: Read only. Never rewritten.

### Gaps

- **Postman collection**: none
- **Bruno collection**, auth (partial): bearer, basic and apikey are read; oauth2, digest, awsv4 and other modes are not
- **Bruno collection**, bodies (partial): json, text, xml, form-urlencoded and multipart-form are read; graphql is not
- **Bruno collection**, scripts (partial): scripts are read as text for secret checks and are never run
- **Bruno collection**, variables (partial): request variables are read; secret provider values are never resolved
- **Bruno collection**, environments (partial): nonsecret values are read; secret provider values are unknown and never resolved
- **Bruno collection**, savedResponses (none): example responses are not read
- **Bruno collection**, repair (partial): only a value on a header or auth line can become a variable, as a verified text edit; every other fix is manual guidance and files are never rewritten by the Postman repair engine
- **OpenAPI description**, requests (partial): a contract, not requests: compared with a collection for matching, auth drift and example checks
- **OpenAPI description**, folders (none): not read
- **OpenAPI description**, auth (partial): declared security is compared with the collection configuration
- **OpenAPI description**, headers (none): not read
- **OpenAPI description**, bodies (none): schemas are used for example checks only
- **OpenAPI description**, scripts (none): not read
- **OpenAPI description**, variables (none): not read
- **OpenAPI description**, environments (none): not read
- **OpenAPI description**, savedResponses (none): not read
- **OpenAPI description**, repair (none): not read
<!-- compatibility:end -->

## Cross-format corpus

`tests/fixtures/corpus/` holds the same billing collection as Postman JSON and as a Bruno folder. The tests check that both give the same secret findings (hardcoded API key, bearer credential, body password and basic auth password), with the same evidence counts, and that the Bruno result lists its own gaps instead of reporting a clean pass.

## Choosing a file

`detectFile` and `detectFolder` (`src/lib/formatDetect.ts`) say what a file is. A file that is not supported gets a plain message naming what it looks like (an Insomnia export, a HAR capture, a Hoppscotch collection, a Swagger 2 description, a Postman v1 collection, one Bruno request) and what to do, followed by the supported formats, rather than a parse error.
