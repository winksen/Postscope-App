# Fetching a Postman collection

`postscope fetch postman` downloads one collection from the Postman API so it can be scanned offline afterwards. It is the only PostScope command that makes a network request, and it never runs unless you call it. `scan`, `diff`, `summarize`, `repair` and `doctor` work from local files only; a test runs them with sockets and `fetch` blocked and checks that nothing is attempted, and another checks that no other file in `cli/` can reach the network.

```powershell
$env:POSTMAN_API_KEY = '<your key>'
postscope fetch postman --collection <id> --output collections/api.postman_collection.json
postscope scan collections/api.postman_collection.json
```

## What it does

- Requests `GET https://api.getpostman.com/collections/<id>` once, with the key in the `X-API-Key` header. Redirects are not followed (they are an error), the request times out after 20 seconds, and a response larger than 10 MB is refused.
- Writes the collection as a Postman export to `--output` and the source information to `<output>.fetch.json` (or `--metadata`): the id requested, the SHA-256 digest of the bytes received, the collection's `updatedAt` revision when it has one, the time of the fetch and the size. An unchanged source gives the same digest on every retry.

## The key

- It is read from an environment variable (`POSTMAN_API_KEY`, or the one named by `--key-env`), never from an argument: `--key`, `--api-key` and `--token` are refused because arguments appear in shell history and process lists.
- It is never written to the collection or the metadata, and it is removed from any error text before it is printed.
- Use a key with the least access that can read the collection, and keep it in your CI's secret store, not in the repository.

## Errors

A refused key, a missing collection, rate limiting, a server error, a redirect, a body that is not a collection, an oversized response and a timeout each get a plain message and exit code 2 with nothing written.
