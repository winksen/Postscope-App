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
