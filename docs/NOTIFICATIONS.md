# Notifications and digests

PostScope tells people about what concerns them and nobody else. This page covers the in-app notices, the digests, the project's webhook routing and how to receive webhooks in Slack or Microsoft Teams. The code is `src/lib/notificationRules.ts` and `server/notifications.ts`.

## What a notice is

| Category | Who can get it | About |
|---|---|---|
| `owner_mention` | any member | a finding was assigned to you or your team |
| `new_critical` | reviewers and administrators | a critical finding was raised |
| `expiring_exception` | the person concerned | an exception is about to end, or an expiry reopened a finding |
| `delivery_failure` | administrators | an event could not be delivered to an integration |

A notice is a fixed sentence built from the rule catalog and a reference. It never contains a request, a location, a value or a collection name.

## Preferences (each member, for themselves)

`GET` and `PUT /api/projects/<id>/notification-preferences` with

```json
{ "categories": { "new_critical": true, "owner_mention": true }, "digest": "daily", "quiet": { "start": "22:00", "end": "07:00", "utcOffsetMinutes": 60 } }
```

- Defaults: `owner_mention`, `expiring_exception` and `delivery_failure` on, `new_critical` off.
- `digest`: `off` shows notices as they happen. `daily` or `weekly` holds them and delivers them together.
- `quiet`: notices that arrive in this window (it may cross midnight) are held, and shown once it ends when no digest is wanted.
- A category that is turned off is dropped without being remembered, so turning it on later tells you about what is current.

## Seeing notices

- `POST /notification-feed` returns what is new for you now (at most 20 at a time) and how many are held.
- `POST /notification-digest` returns what was held, once, for this project only. `{"onlyIfDue": true}` builds it only when your period has passed. An empty digest is not produced.
- `GET /notifications` is the unfiltered list of exception notices and is unchanged.

## No repeats, no leaks

- **Deduplication.** A notice is identified by its category, its subject and the state that makes it worth saying again. A scan that changes nothing produces the same notices and so says nothing; a real change (a new owner, a new revision, a new failure) is a new notice.
- **Membership is checked when it matters.** Every evaluation and digest checks the person's current role in the project. A revoked member gets nothing more and their held notices and preferences for that project are removed the next time they are looked up. Digests hold only the project they are asked for.
- **Evidence is separate.** Preferences only decide what is shown. They do not read or write the audit log or the findings, which record the underlying changes whatever anyone chose to hear about.

## Webhook routing (project administrators)

`GET` and `PUT /api/projects/<id>/notification-webhooks` with `{"types": ["finding.opened", "finding.resolved"]}` chooses which event types the project forwards to its webhook destinations (an empty list means all). `emitProjectEvent` queues an event for each destination inside the transaction of the change it announces; the same event queued again, as an unchanged scan would, is kept once by the outbox and is not sent again.

## Slack and Microsoft Teams

PostScope sends signed JSON to a receiver you run (`WEBHOOKS.md`). `examples/receivers/chat-relay.mjs` is a dependency free receiver that verifies the signature (and refuses stale and replayed deliveries), turns the event into one line, and posts it to Slack and/or Teams.

```text
POSTSCOPE_SECRETS=k1:<secret from WEBHOOK_SECRETS>
SLACK_WEBHOOK_URL=<a Slack incoming webhook address>
TEAMS_WEBHOOK_URL=<the address of a Teams workflow that accepts a message>
PUBLIC_POSTSCOPE_URL=https://postscope.example.com
node examples/receivers/chat-relay.mjs
```

Add the receiver's https address to `WEBHOOK_ALLOWED_HOSTS` and as a destination, then use the connection test. The message names the event, the rule, the severity and a link; the people who open it sign in to PostScope to see more. A bad signature is answered 401 (not retried), a chat tool failure 502 (retried with backoff), and a repeat 200.
