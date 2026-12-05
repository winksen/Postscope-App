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
| `integration.test` | an administrator tests a destination | integration: `destinationId` only |

## Rules of the contract

- **Closed shape.** Every field has a pattern and a length limit. A field that is not in the schema is refused, not ignored, so adding data to an event is a visible change and a new version.
- **Versioned.** `schemaVersion` is 1. An event with another version is refused with the versions that are supported. A new version is added next to the old one and both are accepted during a migration.
- **Stable event ids.** `eventId` is derived from the type, the project and the change that caused the event, so sending the same event twice gives the same id and a receiver can discard the repeat.
- **Canonical bytes.** Events are stored and sent as canonical JSON (sorted keys), at most 4096 bytes, so the same event is always the same bytes and can be signed.
- **No credentials.** Field names that look like credentials are refused, and every value is checked against the secret detectors even when its format would otherwise be allowed.
- **The occurrence is a reference.** `occurrence` is the fingerprint PostScope already uses for baselines and suppressions. It is a hash of the rule, the request and the location, not of any value, so rotating a secret does not change it and it reveals nothing.

Delivery, retries and signing are described with the outbox and the webhook destinations as they are added.

## Delivery outbox

Events wait in the `outbox` table (metadata schema version 20) until they are delivered. The rules are in `src/lib/outboxPolicy.ts` and the storage in `server/outboxStore.ts`.

- **Committed with the change.** An event is added inside the transaction of the change it announces. A crash leaves both the change and its event, or neither.
- **Once per destination.** An event id and a destination exist once, however often the event is queued.
- **At least once, with an idempotency key.** A worker takes a two minute lease on an event. If it dies between sending and recording, the lease runs out and the event is sent again with the same idempotency key (the event id), so the receiver does the external work once. The attempt is counted when it is taken, so an event that keeps killing its worker still reaches the cap.
- **Backoff.** After a temporary failure (no answer, 408, 425, 429, 5xx) the wait grows from 30 seconds, doubling, up to 6 hours, with up to 20 percent added from the key so events do not retry together.
- **Dead letters.** A permanent answer (other 4xx, or a redirect) is dead at once. Temporary failures are dead after 8 attempts. A dead event keeps its payload, attempts, last status and reason, is never deleted by a failure, and can be requeued with `requeueDead` once the cause is fixed. Delivered events can be pruned by age.
- **Bounded.** A project holds at most 5000 undelivered events, so a dead destination cannot fill the database. Failure reasons are one short line with credentials removed.

## Administration

Project administrators manage destinations under `/api/projects/<id>/integrations` (reading as well as changing needs the administrator role; a contributor, reviewer or viewer gets 403, and a stranger gets 404). The code is `server/integrations.ts` and the metadata schema is version 21.

| Request | What it does |
|---|---|
| `GET /integrations` | Destinations with address (scheme and host only), key state, last test, delivery counts and the latest dead letters (reason only) |
| `PUT /integrations/<id>` | Saves `{name, url}`. The address must pass the operator's webhook policy (`WEBHOOKS.md`). Any other field, a secret included, is refused |
| `DELETE /integrations/<id>` | Removes it. Events still waiting for it become dead letters with the reason |
| `POST /integrations/<id>/test` | Sends one synthetic event and records the result |
| `POST /integrations/<id>/pause`, `/resume` | Holds and releases delivery. Held events keep their attempts and backoff |
| `POST /integrations/<id>/rotate` | Selects the configured key that signs from now on, with an optional expiry |

- **Secrets stay with the operator.** They are in `WEBHOOK_SECRETS`; an administrator only chooses among the key ids that are configured, so rotation cannot select a key that does not exist and nothing ever returns or accepts a secret. The previous key stays valid for receivers until the operator removes it.
- **A test is synthetic.** The `integration.test` event holds the project, the destination, the actor and the time. It reads no finding, collection or evidence, is sent directly (not queued, so it never retries), and works while a destination is paused.
- **Key states are actionable.** `missing` (nothing configured, or the selected key was removed), `expired` (events are not sent, and the reason says to add a key and rotate) and `expiring` (within 14 days), each with the step to take.
- **Redacted failures.** The address of a destination is shown without its path, since the path may hold a token. Failures show the event type, time, attempts and a short reason, never a body or a header.
- **Bounded.** At most 10 destinations per project. Every change is written to the audit log.
