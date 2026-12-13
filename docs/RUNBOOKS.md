# Alerts and recovery

Signals come from `GET /api/ready` (503 and a reason per check), `GET /api/metrics` (`DEPLOYMENT.md`, Metrics) and the log.

**Core or optional.** A failing readiness check means this instance cannot do its job: take it out of rotation. Webhooks and issue publishing are optional integrations: their outage never makes the server not ready, and analysis in the browser and the CLI needs no server at all.

## Alert rules

```yaml
groups:
  - name: postscope
    rules:
      - alert: PostScopeNotScraped
        expr: up{job="postscope"} == 0
        for: 5m
      - alert: PostScopeCheckFailing
        expr: postscope_check_ok == 0
        for: 5m
      - alert: PostScopeDiskLow
        expr: postscope_volume_free_bytes < 1e9
        for: 15m
      - alert: PostScopeSignInFailing
        expr: increase(postscope_requests_total{route="auth",status="5xx"}[10m]) > 3
      - alert: PostScopeDeliveryStuck
        expr: postscope_delivery_overdue_seconds > 900
        for: 10m
      - alert: PostScopeDeliveryDead
        expr: increase(postscope_delivery_queue{state="dead"}[1h]) > 0
```

## Identity unavailable

Signal: `PostScopeSignInFailing`, or `OIDC route failed` in the log. People cannot sign in; CI service tokens keep working. Check the provider and the network path to it, then the client secret. Do not switch authentication off to restore access.

## Disk limit

Signal: check `capacity` (`low_space`) or `storage` (`read_only`), or `PostScopeDiskLow`. Saves are refused; existing data is readable. Free space or grow the volume, or apply retention. Never delete files inside the data folder by hand.

## Invalid encryption key

Signal: check `encryption` (`key_invalid` or `key_failed`). Saving is refused. Restore the right `LIBRARY_ENCRYPTION_KEY` (and previous keys) from the secret store and restart. A lost key cannot be recovered.

## Audit failure

Signal: check `audit` (`read_only`), and requests answering 503 because the entry could not be written. Changes are refused until the audit folder is writable. Repair the volume, then run `library audit-verify` on the latest export.

## Schema or database

Signal: check `schema` (`schema_newer` or `schema_unreadable`). `schema_newer`: an older version is running on newer data; run the newer version or restore the backup from before the upgrade. `schema_unreadable`: stop the server and follow `RECOVERY.md`.

## Delivery incidents

The server logs `Integration incident opened` once when a destination has had an event waiting 30 minutes or has a new dead letter, and `Integration incident recovered` once when deliveries succeed again, however many events failed in between. `postscope_delivery_incidents` counts the open ones; each destination in the project's integrations answer carries its `health` (state, age of the oldest waiting event, next retry, dead letters). A paused destination is muted. Incidents are remembered in memory, so a restart during an outage reports it once more.

## Delivery queue stuck

Signal: `PostScopeDeliveryStuck` or `PostScopeDeliveryDead`. Scans are unaffected. Check the receiver and the project's delivery list, fix the cause, then retry the dead events (`INTEGRATION_RECOVERY.md`).
