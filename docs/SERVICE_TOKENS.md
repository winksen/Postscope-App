# Service tokens for CI

A service token lets a pipeline submit scan results to one project without a person's identity. It is meant for the ingestion routes added in the next releases and can do nothing else.

## Token

`psk_<12 hex>_<43 characters>`. The first part names the record and is safe to show; the secret is shown once, when the token is created or rotated, and is stored only as a SHA-256 digest (no database file holds it). Keep it in the CI secret store, never in a collection, a repository or a browser: PostScope does not store it in the browser and the request log records the path, never the `Authorization` header.

## Managing tokens (project administrators)

| Request | Effect |
|---|---|
| `GET /api/projects/:id/service-tokens` | Label, name, scopes, state, expiry, creator, last use and use count. Never a secret or digest. |
| `POST /api/projects/:id/service-tokens` | `{ name, scopes?, lifetimeDays? }`. Returns the secret once. |
| `POST .../service-tokens?rotate=<id>` | New token with the same name and scopes. The old one stops at once, or after `graceHours` (up to 72) so a pipeline can switch without a failed run. |
| `DELETE .../service-tokens?id=<id>` | Revokes at once. |

Every token expires: 30 days by default and 90 at most. A project can have 25 active tokens. Creation, rotation and revocation are written to the audit log.

## What a token can do

- Scope `ingest` is the only scope. It is bound to one project.
- A token is accepted only on `/api/ingest/*`. Every other route ignores the `Authorization` header, so a token cannot list or read collections, members, policy, evidence or reports.
- `GET /api/ingest/self` lets a pipeline check its token before uploading and returns the project id, scopes and expiry.
- An unknown id, a wrong secret, an expired or a revoked token all give the same `401`, and repeated failures from one address are throttled like other authentication failures.

## Deployment note

`/api/ingest/*` is authenticated by the token alone, before the identity proxy. If the service sits behind a gateway that requires a person's login, allow this path prefix for CI addresses.

The metadata schema is now version 17 (the `service_tokens` table).
