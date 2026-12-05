# Webhooks

Webhook delivery sends the events described in `INTEGRATIONS.md` from the outbox to a receiver you run. The code is `server/webhooks.ts`.

## What the receiver gets

A `POST` of the canonical event JSON with these headers:

| Header | Value |
|---|---|
| `X-PostScope-Signature` | `t=<unix seconds>,k=<key id>,v1=<hex>` where `v1` is HMAC-SHA256 over `<t>.<body>` |
| `Idempotency-Key`, `X-PostScope-Event-Id` | the event id, the same on every attempt |
| `X-PostScope-Event` | the event type |
| `User-Agent` | `PostScope-Webhook/1` |

## Verifying a delivery

1. Read the raw body, not a parsed copy.
2. Parse `t`, `k` and `v1`. Find the secret for `k`. Unknown key, malformed header or missing header: refuse.
3. Refuse when `t` is more than 300 seconds from your clock, in either direction.
4. Compute HMAC-SHA256 of `<t>.<body>` and compare with `v1` in constant time.
5. Do the work once per event id. The same event can legitimately arrive again after a retry, with a fresh signature, hours later (retries back off up to 6 hours and go on for 8 attempts), so keep the ids you have handled for at least 48 hours and answer a repeat with 200 without doing the work again. `ReplayGuard` in `server/webhooks.ts` is a short window (10 minutes) that catches a captured request being sent again; it is not enough for idempotency on its own.

`verifyWebhook` and `ReplayGuard` are the reference implementation and the fixtures in `tests/webhooks.test.ts` are the cases a receiver should pass: wrong signature, changed body, changed timestamp, unknown key, stale and future timestamps, repeat of an event id.

## Secrets

`WEBHOOK_SECRETS` holds `<project id>:<destination id>:<key id>:<secret>`, one entry per key, secrets of 32 or more characters. A secret belongs to one destination of one project, lives only in the environment of the server, and is never stored in the database or returned by the API. A destination without a secret is not sent to. To rotate, add the new key first in the list (it signs), tell the receiver to accept both, then remove the old one.

## Where a webhook may go

The operator decides, in `WEBHOOK_ALLOWED_HOSTS`, not whoever configures a destination.

- https only, standard port, no credentials in the address, a host name that is on the allowlist (a literal address is refused). With no allowlist nothing is sent.
- The host name is resolved once. Every address it resolves to must be public: loopback, private, link local (including the cloud metadata address), shared, multicast, reserved and documentation ranges and every IPv6 spelling of them are refused, and a name with one public and one private answer is refused as a rebinding attempt.
- The connection goes to the address that was checked, with the host name only used for the certificate and the `Host` header, so the name cannot be resolved again to something else between the check and the connection.
- Redirects are never followed. A redirect answer is a permanent failure.
- The answer body is discarded.

`WEBHOOK_INTERNAL_HOSTS` is the explicit internal-integration policy for receivers inside your network: only the names listed may resolve to a private address (and use another port). Everything else stays refused.

## Failures

A destination the policy refuses, or one with no secret, is a permanent failure with the reason ("not sent: ..."), so the event is a dead letter to inspect and not retried forever. No answer, 408, 425, 429 and 5xx are retried with backoff as described in `INTEGRATIONS.md`.
