# Trusted CI results

A service token proves that the sender holds a secret. It does not prove which repository, branch, commit or workflow produced the result. A result is therefore `unverified` unless every one of these holds, and only a `verified` result can satisfy an approval requirement.

## When a result is verified

1. **Signed**: the request carries `X-PostScope-Signature: v1=<key id>:<hex>`, an HMAC-SHA256 of the exact request body under a signing key the operator configured for this project.
2. **Bound to the configured source**: `run.repository`, `run.ref` and, when set, `run.workflow` equal what a project administrator configured with `PUT /api/projects/:id/ingest-trust` (`{ repository, refs, workflow? }`).
3. **Current**: the result names a commit and a start time, the run started within the last 24 hours and not in the future.
4. **Same policy**: the policy digest in the result equals the digest of the policy the project published (when one is published).

When any condition fails the scan is still stored, as `unverified`, with every failed condition in `trustReason`. A signature that is present and wrong is refused (`401`) rather than downgraded, so a forged signature is not mistaken for an honest unsigned run.

## Operator setup

Signing keys are deployment secrets, not database records:

```text
INGEST_SIGNING_KEYS=prj_0123456789abcdef:ci1:<secret of 32 or more characters>
```

Several entries are comma separated, so a key can be rotated by adding a new id before removing the old one. The API lists key ids and never a secret. Sign in the pipeline, for example:

```text
printf %s "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex
```

and send the hex as `v1=ci1:<hex>`.

## Assurance limits

- An ordinary token alone gives no source assurance. Anyone who holds it can claim any repository, so it can be used to submit results but never to approve a release.
- A signing key proves the sender had the key, so keep it only in the protected workflow of the trusted repository (an environment secret restricted to the main branch) and rotate it when a maintainer leaves.
- This is not workload identity: PostScope cannot check with the CI provider that the run existed. Pairing a branch protected workflow with a signing key available only there is what makes the bindings meaningful.
- The 24 hour window limits the replay of an old signed body; an exact replay inside it is stopped by the idempotency key.
- PostScope does not know the repository's current head, so a commit that is old but was scanned recently counts as current. Require the signed workflow to run on the commit being released.

The metadata schema is now version 19 (the `ingest_trust` table; later releases add tables after it).
