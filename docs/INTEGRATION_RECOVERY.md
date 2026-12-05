# Integration recovery

What to do when deliveries to a webhook receiver or an issue tracker fail, and how to show afterwards that nothing sensitive left PostScope. The failures below are exercised against a controlled receiver by `tests/connectorDrill.test.ts`; run it after changing anything in the delivery path:

```powershell
npx tsx --test tests/connectorDrill.test.ts tests/webhooks.test.ts tests/outbox.test.ts
```

## Reading the state

`GET /api/projects/<id>/integrations` (administrators) shows for each destination the delivery counts (`pending`, `delivering`, `delivered`, `dead`), the key state and the latest dead letters with the reason. A dead letter keeps its payload, attempts and last status until it is replayed; nothing is deleted by a failure.

## What each failure means and what to do

| What you see | Meaning | Do |
|---|---|---|
| Dead, "refused the event with 401" or 403 | The receiver rejected the signature or the key expired on its side | Check that the receiver holds the key shown as active and that its clock is right. Add a new key to `WEBHOOK_SECRETS`, give it to the receiver, `POST .../rotate {"keyId": "..."}`, then replay |
| Key state `expired` or `missing`, "not sent: ..." | PostScope will not sign with an expired key or one that is no longer configured | Add or restore a key in `WEBHOOK_SECRETS`, restart, rotate to it, replay |
| Pending with a next attempt time, last status 429 | The receiver is rate limiting | Nothing. It is retried with backoff (30 seconds doubling to 6 hours). Raise the receiver's limit if it persists |
| Pending, last status 5xx or "no answer" | The receiver is failing or unreachable | Nothing yet. After 8 attempts it becomes dead with "gave up after 8 attempts". Fix the receiver, then replay |
| Dead, "redirect, which is not followed" | The address now redirects | Update the destination to the final address (`PUT .../<id>`), then replay |
| Dead, "not sent: the host ... is not on the webhook allowlist" or "resolves to a private address" | The network policy refuses it | Fix the allowlist (`WEBHOOK_ALLOWED_HOSTS`) or, for a receiver inside your network, name it in `WEBHOOK_INTERNAL_HOSTS` |
| Dead, "the destination was removed" | The destination was deleted with events waiting | Recreate it if it should exist; the dead events can be replayed to it |

## Replaying safely

`POST /api/projects/<id>/integrations/<destination>/replay` puts the dead letters of a destination back in the queue (`{"eventId": "evt_..."}` replays one). It is safe because an event keeps its id and its stored payload: it is sent again with the same `Idempotency-Key`, so a receiver that already did the work recognises it. Receivers must therefore remember handled event ids for at least 48 hours (`WEBHOOKS.md`). A second replay finds nothing dead and does nothing. Replay is for administrators and is written to the audit log.

If a receiver lost an acknowledgement (it did the work but PostScope saw an error), the event is retried automatically with the same key and the work still happens once.

## Rotating credentials

Webhooks: add the new entry to `WEBHOOK_SECRETS` after the old one, restart, give the receiver both keys, select the new key with `.../rotate` (optionally with an expiry), confirm with a connection test (`.../test`), then remove the old key from the receiver and from `WEBHOOK_SECRETS`.

Issue trackers: create a new token, replace it in `GITHUB_ISSUE_TOKENS` or `GITLAB_ISSUE_TARGETS`, restart, publish again. Links between findings and issues are kept, so nothing is duplicated.

## Proving nothing sensitive left

The drill plants a credential-shaped string, the signing keys, a collection name, a request name and a location in the project, runs deliveries of every kind, and then searches every request that left (body, headers and address) for them, and checks that every body is a valid event under the contract (`INTEGRATIONS.md`). The administration view is searched the same way. To prove it for your own receiver, log the raw requests it receives and check that each body validates against `docs/schemas/postscope-event.v1.schema.json` and that the headers are only those listed in `WEBHOOKS.md`.
