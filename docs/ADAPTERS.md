# Format adapters

PostScope analyzes a normalized collection. An adapter reads one file format and produces that normalized form. Postman is the first adapter; others (OpenAPI, Bruno) are added behind the same contract, and the existing `parseCollection` API is unchanged.

## Contract (`src/lib/formatAdapter.ts`)

- `info`: id, name, the file shapes it reads, and the support it gives to each capability: `requests`, `folders`, `auth`, `headers`, `bodies`, `scripts`, `variables`, `environments`, `savedResponses`, `sourcePointers` and `repair`, each `full`, `partial` or `none`, with a note for anything that is not `full`.
- `detect(json)`: whether the adapter recognizes the document. It must not throw. When several adapters recognize a file the caller asks which was meant instead of guessing.
- `parse(json)`: the normalized collection, the parse warnings in the adapter's words, and the adapter's info. It throws an `Error` with a clear message when the document cannot be read.
- `registerAdapter`: adds an adapter; ids are unique.

## Nothing unsupported is silent

Every capability that is not `full` becomes a line in the coverage of each result made with that adapter (`adapterGaps`), for example `Example format: bodies is not analyzed (request bodies are not parsed)`. A result with such a gap is `partial`, a result with no findings is `clean_with_gaps`, and a run that requires a complete analysis (`--require-complete-analysis`) refuses it. A format can therefore be added with fewer capabilities than Postman without its clean results being mistaken for fully checked ones.

## Compatibility

The Postman adapter states every capability as `full` and returns exactly what `parseCollection` returns (checked against the existing fixtures), so reports, findings and fingerprints for Postman collections do not change.
