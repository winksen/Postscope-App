# Integration events

PostScope can tell other systems that a finding or a review changed. This page is the contract for those events. The code is `src/lib/integrationEvents.ts` and the schema is `docs/schemas/postscope-event.v1.schema.json`.

## What an event is

A notice, not a copy. It says what changed, who did it, in which project, and where to look. It never carries what was found: no request or response bodies, no header values, no evidence previews, no tokens, no addresses or display names. The receiver follows `link` and signs in to PostScope to see more.

```json
{
  "actor": { "id": "usr_1", "kind": "user" },
  "change": { "from": "open", "to": "in_progress" },
  "eventId": "evt_<32 hex>",
  "link": "/projects/prj_1/findings",
  "occurredAt": "2026-05-01T10:00:00.000Z",
  "projectId": "prj_1",
  "schemaVersion": 1,
  "subject": { "kind": "finding", "occurrence": "<64 hex>", "ruleId": "secrets.hardcoded", "severity": "critical" },
  "type": "finding.status_changed"
}
```

## Types

| Type | When | Subject |
|---|---|---|
| `finding.opened` | an occurrence appears in a scan | finding: `ruleId`, `occurrence`, `severity` |
| `finding.status_changed` | triage moves an occurrence | finding, with `change.from` and `change.to` |
| `finding.resolved` | an occurrence is verified resolved | finding |
| `review.requested` | a review is asked for | review: `reviewId`, `collectionId` |
| `review.decided` | a review is approved or rejected | review, with `change.to` of `approve` or `reject` |

## Rules of the contract

- **Closed shape.** Every field has a pattern and a length limit. A field that is not in the schema is refused, not ignored, so adding data to an event is a visible change and a new version.
- **Versioned.** `schemaVersion` is 1. An event with another version is refused with the versions that are supported. A new version is added next to the old one and both are accepted during a migration.
- **Stable event ids.** `eventId` is derived from the type, the project and the change that caused the event, so sending the same event twice gives the same id and a receiver can discard the repeat.
- **Canonical bytes.** Events are stored and sent as canonical JSON (sorted keys), at most 4096 bytes, so the same event is always the same bytes and can be signed.
- **No credentials.** Field names that look like credentials are refused, and every value is checked against the secret detectors even when its format would otherwise be allowed.
- **The occurrence is a reference.** `occurrence` is the fingerprint PostScope already uses for baselines and suppressions. It is a hash of the rule, the request and the location, not of any value, so rotating a secret does not change it and it reveals nothing.

Delivery, retries and signing are described with the outbox and the webhook destinations as they are added.
