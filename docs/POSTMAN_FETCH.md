# Fetching a Postman collection

`postscope fetch postman` downloads one collection from the Postman API so it can be scanned offline afterwards. It is the only PostScope command that makes a network request, and it never runs unless you call it. `scan`, `diff`, `summarize`, `repair` and `doctor` work from local files only; a test runs them with sockets and `fetch` blocked and checks that nothing is attempted, and another checks that no other file in `cli/` can reach the network.

```powershell
$env:POSTMAN_API_KEY = '<your key>'
postscope fetch postman --collection <id> --output collections/api.postman_collection.json
postscope scan collections/api.postman_collection.json
```

## What it does

- Requests `GET https://api.getpostman.com/collections/<id>` (or `api.eu.postman.com` with `--region eu`) with the key in the `X-API-Key` header. The endpoint is never taken from user input: only those two hosts, over https on the standard port, with no credentials in the address, are ever contacted.
- Up to 3 redirects are followed, and each destination is checked the same way before it is requested. A redirect to loopback, a private or link local address (including the cloud metadata address), a `.local`, `.internal` or `localhost` name, plain http or any host that is not an approved Postman endpoint is refused and no second request is made. The key is sent only to the host it was first sent to.
- The request times out after 20 seconds, and a response larger than 10 MB is cut off while it is read (a declared length over the cap is refused before reading).
- Writes the collection as a Postman export to `--output` and the source information to `<output>.fetch.json` (or `--metadata`): the id requested, the SHA-256 digest of the bytes received, the collection's `updatedAt` revision when it has one, the time of the fetch and the size. An unchanged source gives the same digest on every retry.

## The key

- It is read from an environment variable (`POSTMAN_API_KEY`, or the one named by `--key-env`) or from a protected file (`--key-file`: not a link, at most 4 KB, only the key, and where permissions exist not readable by other users), never from an argument: `--key`, `--api-key` and `--token` are refused because arguments appear in shell history and process lists.
- It is never written to the collection or the metadata, and it is removed from any error text before it is printed.
- Use a key with the least access that can read the collection, and keep it in your CI's secret store, not in the repository.

## Errors

A refused key, a missing collection, rate limiting, a server error, a redirect, a body that is not a collection, an oversized response and a timeout each get a plain message and exit code 2 with nothing written.

## Debug output

`--verbose` prints one line per step to stderr (`GET api.getpostman.com/collections/[id]`, `status 200`). The collection id is masked and the key is removed from every line, as it is from every error.

## Source provenance and freshness

`<output>.fetch.json` is the record of where the file came from: the source and collection id, the digest of the bytes received, the digest of the file as written (`fileDigest`), the collection's revision, when it was fetched, and when it was last checked.

`postscope fetch status <file>` (offline) answers three separate questions and exits 0 only when the file is `current`:

- **locally modified**: the file differs from what was downloaded. It is described as a locally modified copy, never as the source.
- **stale**: the last check is older than `--max-age-hours` (default 24). The report says to fetch again before relying on the scan.
- **unverified**: the record has no file digest (an older record), so nothing can be proven.

Fetching again does not invent revisions. If the content digest is the same as before, the file and the earlier fetch time and revision are kept and only `lastCheckedAt` moves ("Unchanged since ..."), so retries and scheduled re-checks do not look like new content. If the content differs, the output says the source changed. A fetch is refused before any request when the output file was edited after it was downloaded or exists without a record, unless `--overwrite` is given, so local edits are never replaced by accident.
