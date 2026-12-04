# Rotating an exposed credential

Redacting a value from a collection, an export or a report does **not** revoke it. A copy may already exist in a clone, a backup, a chat or a CI log. Every finding about a credential therefore comes with follow-up steps, and a separate record of the rotation.

## Guidance

`GET /api/projects/:id/rotation?workflow=<id>` returns the guidance for one occurrence: the steps that apply to any credential, and provider steps with a link to where that provider manages the credential (GitHub, GitLab, AWS, Google Cloud, Slack, Stripe, OpenAI, Anthropic, npm). The provider is taken from the pattern label in the finding's location; other credentials get the generic steps. PostScope does not open the link, call the provider or test the credential, and it never needs the value.

## Rotation record

`POST /api/projects/:id/rotation` with `{ workflowId, state, note?, reference? }` records that a person:

- `acknowledged` the exposure (the owner has seen it), or
- `rotated` the credential. This needs a `reference` (a ticket or change record) or a `note` saying where it is documented.

Records are append only (a database trigger refuses updates), carry the person and time, and appear in the decision evidence export. Text that looks like a credential, or any long opaque string, is refused, so the record cannot become a second place a secret is stored. Only findings about an exposed credential accept a record. Writing needs permission to save to the project; reading needs permission to list it.

## What a record does not do

It never changes the finding's status, and it does not make a leak "remediated". The finding stays unresolved until a later scan no longer finds the value. The team review report shows each credential finding's rotation state and counts the ones with no record, with a next action that says redaction does not revoke a credential. A record is documentation, not proof that the credential was revoked.

The metadata schema is now version 16 (the `rotation_records` table); an older database is upgraded when the server opens it.
