# PostScope Internal Deployment Guide

This guide is for teams that want to deploy PostScope locally for internal users, including offline or air-gapped environments.

PostScope can run as a single Docker image. The image contains the production web bundle and the small Node server (compiled to one JavaScript file) used for runtime configuration and optional shared collection storage. It ships no `node_modules` and no TypeScript sources. After the image is pulled or loaded on a host, it can run without internet access.

## Implementation Plan

The deployment work in this repository is scoped to these actions and configuration changes:

| Area | Action | Result |
|------|--------|--------|
| Docker packaging | Add `Dockerfile` | Builds the React app, copies the Node server, exposes port `3010`, and declares `/app/data` for persistent app storage. |
| Build hygiene | Add `.dockerignore` | Keeps local `node_modules`, `dist`, `.env`, and `data/` out of Docker build context so local secrets and saved collections are not baked into the image. |
| Offline readiness | Vendor Elms Sans font assets | The app serves fonts from `public/fonts`, so the browser does not need Google Fonts during offline use. |
| Runtime configuration | Use environment variables | `LOGGING_MODE`, `PUBLIC_LANDING_PAGE`, `PORT`, and `APP_VERSION` configure and identify a deployed build. |
| Repeatable operations | Add `compose.yaml` | Keeps image tag, environment, port binding, restart policy, and persistent volume in one file. |
| Documentation | Add this guide and README link | Gives operators source, Docker, offline transfer, persistence, update, upgrade, and verification steps. |

## Deployment Model

The app has two runtime parts:

- The browser UI, built by Vite into `dist/`.
- A Node HTTP server (`node dist-node/server.js` in the image, `npm run start` from source), which serves `dist/`, returns `/api/config`, and optionally stores shared collection history in `/app/data/library`.

Core collection parsing and auditing still run in the user's browser. The server only handles app configuration, static files, and optional shared library storage.

## Runtime Configuration

Set these variables on the container or host process:

| Variable | Default | Values | Purpose |
|----------|---------|--------|---------|
| `PORT` | `3010` | Any available TCP port inside the container/process | Port the Node server listens on. |
| `APP_VERSION` | Package version or image build arg | Release or build identifier, for example `0.1.25` or `2026.06.11-security.1` | Exposed by `/api/config` so operators can confirm which build is running. |
| `LOGGING_MODE` | `off` | `off`, `hybrid`, `on` | Controls whether uploaded collections are stored in app filesystem storage. |
| `PUBLIC_LANDING_PAGE` | `false` | `true`, `false`, `yes`, `no`, `1`, `0`, `on`, `off` | Shows marketing landing page at `/` when true; for internal deployments, keep false so users land on the analyzer. |
| `SHOW_GITHUB_LINK` | `true` | `true`, `false`, `yes`, `no`, `1`, `0`, `on`, `off` | Shows or hides the analyzer sidebar GitHub link. Set to `false` for closed internal networks. |
| `SHOW_FEEDBACK_LINK` | `true` | `true`, `false`, `yes`, `no`, `1`, `0`, `on`, `off` | Shows or hides the analyzer sidebar feedback link. Set to `false` for closed internal networks. |
| `FEEDBACK_URL` | GitHub issue form | Absolute URL | External form opened by the analyzer sidebar feedback link. |
| `AUDIT_RULE_PACKS` | `auto` | `auto`, `none`, or a list of `iam-am`, `iam-iga`, `iam-pam`, `iam-platform` (prefix a pack with `-` to switch it off) | Rule packs for every browser. `auto` switches the identity packs on when a collection shows identity signals (OAuth, OIDC, SCIM, SAML, vault or admin APIs). The core pack always runs. Invalid entries are ignored with a warning. |
| `AUDIT_POLICY_MODE` | `open` | `open`, `governed` | `governed` turns `AUDIT_DISABLED_RULES`, `AUDIT_SEVERITY_OVERRIDES` and `AUDIT_RULE_PACKS` into minimums: no browser setting, project config or command line flag can switch a listed rule back on, lower a listed severity or change a required pack. A result that local settings changed is labelled a preview. |
| `AUDIT_REQUIRED_RULES` | empty | rule ids, or `critical` | Rules nobody may disable in governed mode; `critical` means every rule that is critical by default. |
| `EXCEPTION_REQUIRE_SEPARATION` | `true` | `true` or `false` | When true, the person who requested a risk exception cannot approve it; another reviewer or administrator must. |
| `SCORE_WEIGHTS` | `critical=20,warning=8,info=2` | Any subset of `critical=N,warning=N,info=N`, each 0 to 100 | Points deducted per finding severity in the score (scoring model v2). Sent to every browser through `/api/config`; the CLI uses `--weights`. Invalid entries are ignored with a warning. |
| `LIBRARY_ENCRYPTION_KEY` | unset | 32 random bytes as 64 hex characters or base64 | Encrypts every stored collection with AES-256-GCM. See [Encrypting the library](#encrypting-the-library). |
| `LIBRARY_ENCRYPTION_KEY_FILE` | unset | Path to a file holding the key | Same, but reads the key from a file such as a Docker or Kubernetes secret. Takes precedence over `LIBRARY_ENCRYPTION_KEY`. |
| `LIBRARY_ENCRYPTION_KEY_PREVIOUS`, `LIBRARY_ENCRYPTION_KEY_PREVIOUS_FILE` | unset | Comma separated keys (file: one per line) | Older keys that may still decrypt records while you rotate. |
| `LIBRARY_AUDIT_LOG` | `true` | `true`, `false` | Appends one JSON line per library save, open and removal to `DATA_DIR/audit/library-YYYY-MM.jsonl`. |
| `TRUSTED_USER_HEADER` | unset | A header name such as `X-Forwarded-User` or `X-Auth-Request-Email` | Names the header in which your SSO proxy sends the signed-in user. Honored only when `TRUST_PROXY=true` and the connection comes from an address in `TRUSTED_PROXY_PEERS`. The value must appear once, without commas or control characters, and be at most 200 characters; in `hybrid` or `on` mode a request without a valid user is answered with 401. |
| `PRIVACY_INTERNAL_IDENTIFIERS` | unset | Comma separated strings of at least 3 characters | Tenant names, domains, project codes and similar. The export menu option **Share outside the organization** removes them (together with collection, folder, request and environment names, hosts, URL paths, client ids and credentials) from Markdown, HTML, JSON, SARIF and CSV reports. |
| `OIDC_ISSUER` | unset | `https://idp.example.com/realms/team` | Turns on OpenID Connect sign-in for the team library. Must be https (plain http only for localhost). Needs `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_PUBLIC_URL`. Cannot be combined with `TRUSTED_USER_HEADER`. |
| `OIDC_CLAIMS_MAX_AGE_MINUTES` | `15` | 1 to 240 | How long the groups read at sign-in stay believed. After that the next request answers 401 with `reason: refresh` and the app signs the person in again, which reads the groups anew. This is the longest a group change at the identity provider can take to apply with OIDC. With a proxy identity header the groups are read on every request, so a change applies at once. Removing a person from a project ends their sessions immediately. |\n| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset | | The confidential client registered for PostScope. The secret is never printed or logged. |
| `OIDC_PUBLIC_URL` | unset | `https://postscope.example.com` | The address people open. The callback is `<OIDC_PUBLIC_URL>/auth/callback`; register it at the provider. https turns on `Secure` and the `__Host-` cookie prefix. |
| `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM` | `openid email profile`, `groups` | | Scopes requested and the ID token claim that holds the groups. |
| `OIDC_SESSION_HOURS`, `OIDC_IDLE_MINUTES` | `8`, `60` | 0.25 to 72, 5 to 1440 | Absolute and idle session lifetime. |
| `TEAM_ADMINS` | unset | `alice@example.com, bob@example.com` | Organization administrators (compared in lower case with the signed-in subject). They create projects and see every project. When set, the one-time first-admin claim is switched off. |
| `BOOTSTRAP_TOKEN` | unset | At least 16 random characters | Lets the first person claim organization administration once: `POST /api/bootstrap` with header `X-Bootstrap-Token`. The claim is stored, so nobody can repeat it, not even the same person. Remove the variable afterwards. |
| `INGEST_SIGNING_KEYS` | unset | Comma separated `<project id>:<key id>:<secret>`, secrets of 32 or more characters | Keys that make CI results `verified` (see `CI_TRUST.md`). Held only in the environment, never stored or shown. |
| `WEBHOOK_SECRETS` | unset | Comma separated `<project id>:<destination id>:<key id>:<secret>`, secrets of 32 or more characters | Secrets that sign webhook deliveries, scoped to one destination of one project. The first key of a destination signs; later ones stay valid while receivers rotate. Held only in the environment (see `WEBHOOKS.md`). |
| `WEBHOOK_ALLOWED_HOSTS` | unset | Comma separated host names, `*.example.com` allowed | The only hosts webhooks may go to. With no list no webhook is sent. |
| `WEBHOOK_INTERNAL_HOSTS` | unset | Comma separated host names | The internal-integration policy: only these names may resolve to a private or loopback address, and they may use another port. |
| `GITHUB_ISSUE_REPOS` | unset | Comma separated `owner/repo` | The repositories issues may be published to. With no list nothing is published (see `GITHUB_ISSUES.md`). |
| `GITHUB_ISSUE_TOKENS` | unset | Comma separated `<project id>:<owner/repo>:<token>` | The credential for one project and one repository. Use a fine-grained token for that repository with only the Issues permission. Held only in the environment. |
| `GITLAB_ISSUE_TARGETS` | unset | JSON array of `{project, path, token, host?}` | The GitLab projects issues may be published to, each tied to one PostScope project, with a project access token for that one GitLab project. A self-managed `host` is named here and must resolve to public addresses unless listed in `WEBHOOK_INTERNAL_HOSTS` (see `GITLAB_ISSUES.md`). Held only in the environment. |
| `TRUSTED_GROUPS_HEADER` | unset | A header name such as `X-Forwarded-Groups` | Optional. Names the header in which the proxy sends the user's groups, comma separated (at most 50 groups of 100 characters, no control characters). Same trust rules as `TRUSTED_USER_HEADER`; a malformed value is answered with 401. Groups map people to project roles. |
| `TRUSTED_PROXY_PEERS` | unset | Comma separated IP addresses or CIDR ranges such as `10.0.0.0/8, ::1` | Socket addresses of the proxies allowed to assert a user. Required with `TRUSTED_USER_HEADER`. A request from any other address gets 403 in `hybrid` or `on` mode, so a forged header from a direct connection never becomes an identity. Separate from `TRUST_PROXY`, which only decides whether `X-Forwarded-For` is believed. |
| `ALLOW_UNAUTHENTICATED_TEAM_STORAGE` | `false` | `true`, `false` | Lets `LOGGING_MODE=hybrid` or `on` start without `BASIC_AUTH_USER` and `BASIC_AUTH_PASSWORD`. Only for a network that is already isolated; the server logs a warning at every start. |
| `TRUST_PROXY` | `false` | `true`, `false` | Trust `X-Forwarded-For` / `X-Forwarded-Host` from a reverse proxy. Leave `false` when clients connect directly. |
| `TRUST_PROXY_HOPS` | `1` | Integer 1 to 10 | Number of trusted proxies in front of PostScope (only with `TRUST_PROXY=true`). The client IP is the entry that many positions from the right of `X-Forwarded-For`; entries further left are client-controlled and ignored. Use `2` for a CDN plus a load balancer. |
| `STORAGE_MIN_FREE_MB` | `100` | 0 to 100000000 | Free space on the data volume below which `/api/ready` reports `not_ready` (`low_space`) and saves are refused with an explanation. `0` turns the check off. |
| `HEALTH_EXPOSE_VERSION` | `true` | `true`, `false` | When `false`, the unauthenticated `/api/health` endpoint omits `version`. `/api/config` is behind Basic auth when it is enabled. |

Logging modes:

| Mode | Behavior | Recommended use |
|------|----------|-----------------|
| `off` | Incognito only. Collections are analyzed in the browser and are not saved to the app server. | Public demos, privacy-first internal use, offline kiosks without shared history. |
| `hybrid` | Users can choose incognito or save to shared app history. | Internal team deployments where users should decide per collection. |
| `on` | Every imported collection is saved to shared app history. | Controlled internal environments where central history is required and users understand the policy. |

## Startup checks

The server validates its settings before it listens and exits with status 1 and a message naming the cause when:

- only one of `BASIC_AUTH_USER` and `BASIC_AUTH_PASSWORD` is set (the control would otherwise be silently off)
- `LOGGING_MODE` is `hybrid` or `on` and neither Basic auth nor proxy identity (`TRUST_PROXY`, `TRUSTED_USER_HEADER`, `TRUSTED_PROXY_PEERS`) is configured, unless `ALLOW_UNAUTHENTICATED_TEAM_STORAGE=true`
- `TRUSTED_USER_HEADER` is used with `TRUST_PROXY=true` but `TRUSTED_PROXY_PEERS` is empty (`PROXY_PEERS_MISSING`), or an entry of `TRUSTED_PROXY_PEERS` is not an IP address or CIDR range (`PROXY_PEERS_INVALID`)
- `PORT` is not a number from 1 to 65535

`LOGGING_MODE=off` (browser only, nothing stored on the server) needs no credentials. The messages carry stable codes (`BASIC_AUTH_PARTIAL`, `TEAM_STORAGE_UNAUTHENTICATED`, `PORT_INVALID`, `OIDC_INVALID`) and never print the password.

## Deployment recipes and checklist

Pick the recipe that matches who may reach the app and whether it stores collections. Run `postscope doctor` (or `node dist-node/cli.js doctor` in the container) with the same environment before you start the server; it prints the deployment type, the effective settings that carry no secret and anything unsafe, and exits with 1 when the server would refuse to start. Passwords, keys and identifiers are never printed. `--strict` also fails on warnings and `--json` gives a machine-readable report.

| Recipe | Who reaches it | Stores collections | Settings that make it this recipe | `doctor` says |
|---|---|---|---|---|
| Browser only | Anyone, including the public internet | No | `LOGGING_MODE=off` (the default) | `browser only`, nothing to fix |
| Isolated team | Only a network you already control (VPN, private subnet) | Yes | `LOGGING_MODE=hybrid` or `on` with `ALLOW_UNAUTHENTICATED_TEAM_STORAGE=true` | `isolated team`, a warning that network access is the only control |
| Authenticated team | Signed-in people | Yes | `LOGGING_MODE=hybrid` or `on` with Basic auth, or a trusted proxy identity | `authenticated team` |

Browser only needs no further settings.

Isolated team adds nothing to the storage settings, but keep `HOST` on a private address and restrict the port in the firewall:

```bash
LOGGING_MODE=hybrid ALLOW_UNAUTHENTICATED_TEAM_STORAGE=true HOST=10.0.0.5 npm run start:node
```

Authenticated team, with Basic auth and a protected library:

```bash
LOGGING_MODE=hybrid
BASIC_AUTH_USER=postscope-admin
BASIC_AUTH_PASSWORD=<at least 12 random characters>
LIBRARY_ENCRYPTION_KEY=<64 hex characters>
LIBRARY_REDACT_SECRETS=true
LIBRARY_RETENTION_DAYS=90
ENABLE_HSTS=true
```

Authenticated team, with an identity proxy instead of Basic auth:

```bash
LOGGING_MODE=on
TRUST_PROXY=true
TRUSTED_USER_HEADER=X-Auth-Request-Email
TRUSTED_PROXY_PEERS=10.0.0.0/8
ALLOWED_ORIGINS=https://postscope.example.com
LIBRARY_ENCRYPTION_KEY=<64 hex characters>
LIBRARY_REDACT_SECRETS=true
LIBRARY_RETENTION_DAYS=90
ENABLE_HSTS=true
```

Checklist before you tell people about the URL:

- [ ] `postscope doctor --strict` exits with 0, or you accept each remaining warning on purpose
- [ ] No password or key in the repository, the shell history or the image: use environment variables or secret files (`LIBRARY_ENCRYPTION_KEY_FILE`)
- [ ] The password is not a value copied from this page (`doctor` flags the documentation examples)
- [ ] The port is reachable only through the proxy or the isolated network
- [ ] The data volume is backed up and the backup is encrypted
- [ ] You opened the app, imported a sample and checked that the import screen describes what you configured

## Option 1: Run From Source

Use this for development or a simple internal host that already has Node.js.

Prerequisites:

- Node.js 22 or newer (24 is the current LTS line used by the container image).
- npm.

Steps:

```bash
npm install
npm run build
BASIC_AUTH_USER=postscope BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value LOGGING_MODE=hybrid PUBLIC_LANDING_PAGE=false PORT=3010 npm run start
```

To run the compiled server (one JavaScript file that needs no dependencies, the same one the Docker image runs), build it once and start it with plain `node`:

```bash
npm run build && npm run build:node
BASIC_AUTH_USER=postscope BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value LOGGING_MODE=hybrid PORT=3010 npm run start:node
```

On Windows PowerShell:

```powershell
$env:LOGGING_MODE = "hybrid"
$env:BASIC_AUTH_USER = "postscope"
$env:BASIC_AUTH_PASSWORD = "change-me-to-a-long-random-value"
$env:PUBLIC_LANDING_PAGE = "false"
$env:PORT = "3010"
npm run start
```

Open `http://localhost:3010`.

## Option 2: Build And Run One Docker Image

Build the image:

```bash
docker build -t postscope:<version> .
```

Or build with an explicit version label:

```bash
docker build \
  --build-arg APP_VERSION=<version> \
  -t postscope:<version> .
```

Run without shared server-side history:

```bash
docker run --rm \
  --name postscope \
  -p 3010:3010 \
  -e LOGGING_MODE=off \
  -e PUBLIC_LANDING_PAGE=false \
  postscope:<version>
```

Run for an internal team with optional shared history:

```bash
docker volume create postscope-data

docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<version>
```

Run with forced shared history:

```bash
docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  -e LOGGING_MODE=on \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<version>
```

Use an env file if operators prefer to keep runtime settings outside the command:

```bash
docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  --env-file postscope.env \
  -v postscope-data:/app/data \
  postscope:<version>
```

Example `postscope.env`:

```env
PORT=3010
LOGGING_MODE=hybrid
BASIC_AUTH_USER=postscope
BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value
PUBLIC_LANDING_PAGE=false
```

Do not put secrets in this file. The stock app does not require API keys.

## Option 3: Run With Docker Compose

`compose.yaml` is included for repeatable local operations. It uses a named volume for shared history and binds the app to `127.0.0.1` by default.

Create a local Compose env file:

```env
POSTSCOPE_VERSION=<version>
POSTSCOPE_HOST=127.0.0.1
POSTSCOPE_PORT=3010
LOGGING_MODE=hybrid
BASIC_AUTH_USER=postscope
BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value
PUBLIC_LANDING_PAGE=false
```

Build and start:

```bash
docker compose --env-file postscope.env up -d --build
```

Run from an image that was already loaded on the host:

```bash
docker compose --env-file postscope.env up -d
```

## Offline And Air-Gapped Shipping

Yes, PostScope can be shipped as a single offline-runnable Docker image.

Build the image on a connected machine:

```bash
docker build -t postscope:<version> .
```

Export the image to a portable tar file:

```bash
docker save postscope:<version> -o postscope-<version>.tar
```

Transfer `postscope-<version>.tar` to the offline host, then load it:

```bash
docker load -i postscope-<version>.tar
```

Run it offline:

```bash
docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<version>
```

Artifacts needed on the offline host:

| Artifact | Required | Notes |
|----------|----------|-------|
| Docker image tar, or pre-pulled image | Yes | Contains the app bundle, server, and Node dependencies. |
| Runtime env file | Optional | Useful for repeatable operations; can be replaced by `-e` flags. |
| Docker volume or host-mounted `/app/data` | Optional | Required only if `LOGGING_MODE=hybrid` or `LOGGING_MODE=on` and shared history should survive container replacement. |
| Existing data backup | Optional | Only restore this if the team intentionally wants to carry shared collection history forward. |

The Docker build context intentionally excludes local `.env` files and `data/`, so private saved collections are not included in the image by accident.

Font files under `public/fonts` are part of the app bundle and are copied into the image. Browsers load them from the PostScope host, not from Google Fonts.

## Keeping Offline Deployments Up To Date

For hosts that must stay offline, do not update by running `git pull`, `npm install`, or `docker pull` on the offline host. Use a connected build or release machine, produce a complete artifact, then transfer that artifact into the offline environment.

Recommended update channel:

1. On a connected maintainer machine, pull the latest repository changes.
2. Build a new image with a unique immutable tag.
3. Export the image to a tar file.
4. Create a checksum file for transfer validation.
5. Move the tar and checksum to the offline host through your approved transfer process.
6. Verify the checksum on the offline host.
7. Load the image.
8. Replace the running container while reusing the same `/app/data` volume.
9. Check `/api/config` to confirm the running `appVersion`.

Connected build machine:

```bash
git pull
docker build \
  --build-arg APP_VERSION=<new-version> \
  -t postscope:<new-version> .
docker save postscope:<new-version> -o postscope-<new-version>.tar
sha256sum postscope-<new-version>.tar > postscope-<new-version>.tar.sha256
```

Windows PowerShell checksum:

```powershell
Get-FileHash .\postscope-<new-version>.tar -Algorithm SHA256
```

Offline host:

```bash
sha256sum -c postscope-<new-version>.tar.sha256
docker load -i postscope-<new-version>.tar
docker stop postscope
docker rm postscope
docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  -e APP_VERSION=<new-version> \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<new-version>
curl http://localhost:3010/api/config
```

Expected version signal:

```json
{"appVersion":"<new-version>","loggingMode":"hybrid","publicLandingPage":false}
```

Compose update flow:

1. Load the new image tar on the offline host.
2. Change `POSTSCOPE_VERSION` in `postscope.env`.
3. Run `docker compose --env-file postscope.env up -d`.

Example:

```bash
docker load -i postscope-<new-version>.tar
sed -i 's/POSTSCOPE_VERSION=<old-version>/POSTSCOPE_VERSION=<new-version>/' postscope.env
docker compose --env-file postscope.env up -d
curl http://localhost:3010/api/config
```

If the offline host cannot run Docker, ship a full source release only when it also includes a prebuilt `dist/` directory and an offline dependency cache or vendored `node_modules` suitable for the target OS and CPU architecture. The Docker image path is safer because it packages the runtime and dependencies together.

## Pulling From An Internal Registry

If your organization has an internal registry, build and push the image while connected to that registry:

```bash
docker tag postscope:<version> registry.internal.example.com/postscope:<version>
docker push registry.internal.example.com/postscope:<version>
```

Then internal hosts can pull once:

```bash
docker pull registry.internal.example.com/postscope:<version>
```

After the image has been pulled, runtime does not need external network access. Browser clients only need network access to the internal PostScope host.

## Persistence And Backups

Shared collection history is stored under:

```text
/app/data/library
```

For Docker deployments, mount a named volume:

```bash
-v postscope-data:/app/data
```

Without a volume, shared history disappears when the container is removed.

Back up a named Docker volume:

```bash
docker run --rm \
  -v postscope-data:/data \
  -v "$PWD:/backup" \
  alpine \
  tar czf /backup/postscope-data.tgz -C /data .
```

Restore to a fresh volume:

```bash
docker volume create postscope-data

docker run --rm \
  -v postscope-data:/data \
  -v "$PWD:/backup" \
  alpine \
  tar xzf /backup/postscope-data.tgz -C /data
```

Treat this backup as sensitive if users save real Postman collections. Collections may contain tokens, internal URLs, or credentials. With encryption on, backups of the volume hold ciphertext; keep the key in a different place than the backup.

### Moving an existing library into a project

A library from before projects (records directly in `DATA_DIR/library`) keeps working until the first project exists. After that, every record must live in a project. Move them with the library tool, with the service stopped:

```text
npm run library:migrate -- --dry-run
npm run library:migrate -- --owner first.admin@example.com --project "Default project"
npm run library:migrate -- --owner first.admin@example.com --finalize
```

The dry run prints how many records are plaintext, encrypted or unreadable and changes nothing. The real run backs up every record with a manifest of hashes (`DATA_DIR/library-backup/<time>/`), creates the project, makes `--owner` its administrator, copies each record byte for byte (same id, same encryption), verifies every copy by hash and reads it back through the library, and records progress in `library/migration.json`. If it is interrupted, run the same command again: it resumes and creates no second copy. A copy that differs from an existing record is reported as a conflict and nothing is marked complete. Originals are never deleted; `--finalize` (after a complete run) moves them to `library/legacy-migrated/`. From a compiled install use `node dist-node/library.js migrate ...`.

### Liveness and readiness

Two public probes, neither needs a login:

| Endpoint | Answers | Use it for |
|---|---|---|
| `GET /api/health` | `200` while the process answers: `status`, `version` (unless hidden), `uptimeSeconds`. It does no disk or key work. | Liveness: restart the container when this stops answering. |
| `GET /api/ready` | `200` `ready` or `503` `not_ready`, with `checks` for `schema`, `encryption`, `storage`, `capacity` and `audit`, each `ok`, `fail` or `skipped` and, on failure, a reason code. | Readiness: stop routing traffic to an instance that cannot do its job. The Docker `HEALTHCHECK` uses it. |

Reason codes: `key_invalid` (the library encryption key is missing, malformed or unreadable), `key_failed` (the key cannot encrypt and decrypt), `read_only` (the library or audit folder cannot be written), `low_space` (less than `STORAGE_MIN_FREE_MB` free), `schema_newer` (the metadata database was written by a newer PostScope), `schema_unreadable`, `timeout`. The answer never includes paths, key ids or settings, and each check is stopped after 2 seconds; results are cached for 2 seconds and concurrent probes share one run, so probing often costs almost nothing. The server log records a change of state once, with the same codes. When a save fails because of the volume, the person sees why (`507` out of disk space, `503` volume read-only) instead of a generic error.

### Backup, verification and restore

Back up the whole data folder (metadata, library records and audit trail) with the library tool. It can run while the service is running; the metadata is copied as a consistent snapshot.

```text
npm run library:backup -- --out /backups/postscope-2026-01-15
npm run library:verify -- /backups/postscope-2026-01-15
npm run library:restore -- /backups/postscope-2026-01-15 --to /restore/data --dry-run
npm run library:restore -- /backups/postscope-2026-01-15 --to /restore/data
```

The backup folder holds `manifest.json` (every file with its size and SHA-256, the schema version, counts and the ids of the encryption keys in use), `metadata/`, `library/` and `audit/`. **Encryption keys are not in the backup**; keep `LIBRARY_ENCRYPTION_KEY` (and any previous key) in a separate, equally protected place, because a restore needs them. `verify` and `restore --dry-run` change nothing. `restore` verifies the backup, checks that the configured keys decrypt every encrypted record, copies into a temporary folder, verifies the copy and moves it to the folder you named, which must be new or empty; an existing data folder is never overwritten, so a failed restore leaves your active store as it was. Check the restored folder, stop the service and point `DATA_DIR` at it. A backup from an older version restores unchanged and is upgraded the first time the server opens it. Test a restore regularly; a backup that was never restored is a guess. From a compiled install use `node dist-node/library.js backup|verify|restore ...`.

### Team metadata database

With team identity, projects, memberships and the first-admin claim live in `DATA_DIR/team/postscope.db`, a SQLite file written through Node's built-in `node:sqlite` (Node 22.5 or newer; Node 22 prints an experimental warning once, which is expected). Collection payloads stay in `DATA_DIR/library` and keep their own encryption; the database holds no collection content. Keep `postscope.db`, `postscope.db-wal` and `postscope.db-shm` together when copying (or stop the service first). **Run one service instance per data directory**: the file is not designed for several writers on a shared volume. The schema is versioned (`PRAGMA user_version`); a database written by a newer PostScope is refused at start, before any write, with a message to update. A `team/projects.json` from V0.3.18 to V0.3.23 is imported on first start and kept as `projects.json.migrated`.

### Encrypting the library

Set a key and every new collection is written as an AES-256-GCM envelope (`{ v, alg, kid, iv, tag, data }`) with a random IV per record. The record id is part of the authenticated data, so a record copied to another file name, or edited, is rejected and skipped instead of being shown. The deduplication hash becomes an HMAC under the key, so a listing cannot be used to test whether a known collection is stored.

```bash
# generate a key once and keep it in your secret store
openssl rand -hex 32
```

Pass it as `LIBRARY_ENCRYPTION_KEY`, or mount it as a secret and point `LIBRARY_ENCRYPTION_KEY_FILE` at the file (preferred, the value then stays out of `docker inspect` and process listings):

```bash
docker run -d --name postscope -p 127.0.0.1:3010:3010 \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e LIBRARY_ENCRYPTION_KEY_FILE=/run/secrets/postscope_key \
  -v ./postscope_key:/run/secrets/postscope_key:ro \
  -v postscope-data:/app/data \
  postscope:<version>
```

| Situation | What happens |
|---|---|
| Key set, existing plaintext records | They stay readable. New saves are encrypted. Run the migration below to encrypt the old ones |
| Key set but invalid (not 32 bytes) | The server logs an error and refuses new saves; it never falls back to plaintext. Reads of plaintext records keep working |
| Key removed after records were encrypted | Encrypted records are skipped (and logged once) until the key is back |
| A record was modified | It fails authentication and is skipped |

Migrate existing records (run it while the server is stopped, or restart the server afterwards):

```bash
docker exec postscope node dist-node/library.js status
docker exec postscope node dist-node/library.js encrypt --dry-run
docker exec postscope node dist-node/library.js encrypt
# from a clone: npm run library:status, npm run library:encrypt
```

Each record is written to a temporary file, decrypted again and compared before it replaces the original, so an interrupted run never loses a collection.

**Rotating the key**

1. Generate a new key.
2. Set `LIBRARY_ENCRYPTION_KEY` to the new key and `LIBRARY_ENCRYPTION_KEY_PREVIOUS` to the old one, then restart. New saves use the new key; old records still open.
3. Run `library.js encrypt`. It rewrites every record sealed with the old key.
4. Run `library.js status`; when all records show the current key, remove `LIBRARY_ENCRYPTION_KEY_PREVIOUS` and destroy the old key.

Losing the key means losing the encrypted records. Back the key up separately from the data volume.

### Project retention

A project administrator sets how long to keep CI scans, older collection versions and finished webhook deliveries (`PUT /api/projects/<id>/retention` with `scanDays`, `versionDays`, `deliveryDays`, or null to keep). Nothing is removed on a schedule: `POST .../retention/preview` returns the exact ids, what is kept and why, what remains, and a digest; `POST .../retention/apply` with that digest removes exactly that list, and is refused if it has changed. The newest version of every collection and every version with an approval are kept, also against `LIBRARY_MAX_ITEMS` and `LIBRARY_RETENTION_DAYS`. Project retention does not delete audit files; decide their retention separately.

### Exporting and deleting a project

Project administrators only. `GET /api/projects/<id>/export` returns members, policy, exceptions, reviews, findings, CI scans and stored collections as one JSON file (no keys or token secrets). Deletion has two steps: `POST .../deletion` starts a grace period of `PROJECT_DELETION_GRACE_DAYS` (default 7), `DELETE .../deletion` cancels it, and `POST .../deletion/purge` with `{"confirm":"<project id>"}` removes the project, its records, pending deliveries and tokens. The receipt states what was removed and what backups may still hold (`BACKUP_RETENTION_DAYS`, if you set it). This is not physical erasure: disk blocks, snapshots and backups keep data until they are destroyed. To block deletion and retention for a project, list its id in `PROJECT_LEGAL_HOLD`. Audit files are kept.

### Checking the store

`node dist-node/library.js check` compares the database with the record files and lists corrupt records, records sealed with a key that is not configured, versions whose record is missing, records no version refers to, and database damage. It changes nothing. `check --quarantine` moves only corrupt files to `library/quarantine/`, where they can be inspected or restored; rows that point at a missing record are kept, since they are the trace of what was lost. Stop the service first, and restore from a backup to get a lost record back.

### What is encrypted

With `LIBRARY_ENCRYPTION_KEY` set:

| Data | Encrypted |
|---|---|
| Library records (collections) | yes |
| Finding notes and links, exception reasons and decision notes, CI scan findings, queued webhook payloads | yes, per field |
| Review and rotation records | no: the database keeps them immutable, so they cannot be rewritten |
| Project, member and policy metadata, occurrence fingerprints, audit log | no |

`library encrypt` encrypts older plain values and rewrites values sealed with a previous key, 200 database rows at a time; it can be stopped and run again. Keep the previous key in `LIBRARY_ENCRYPTION_KEY_PREVIOUS` until `library status` and a dry run show nothing left, and until no backup you keep needs it. Store keys and backups apart: a backup never holds a key, and its restore check covers library records only, not database fields. Encrypted volume storage covers what is not encrypted here.

### Audit log

With the library enabled, every save, open and removal is appended to `DATA_DIR/audit/library-YYYY-MM.jsonl` (one file per month, mode `0600`):

```json
{"ts":"2026-10-15T08:30:00.000Z","action":"save","id":"...","name":"Payments API","user":"alice@example.com","ip":"203.0.113.9","requestId":"...","redactedCount":2}
```

Entries name the collection and the actor but never contain collection content. Also recorded: project creation and setup, membership, policy, ownership, webhook, preference and trust changes, approvals and review decisions, team report and evidence exports, removals by retention, and refused actions (`denied`, with the action that was refused). Listing the library is not logged. Writes are flushed to disk before the request is answered and the failure mode is closed: every change is first noted in `audit/attempts-YYYY-MM.jsonl` (who, method and path, never the body), and when either file cannot be written the request gets `503`. No change is acknowledged and no stored collection is handed out without a record. A change whose closing entry fails after the data was written is answered with `503` and remains attributable through its attempt line.

## Reverse Proxy And Internal Access

For internal users, place PostScope behind your normal reverse proxy if you need TLS, SSO, IP allowlists, or audit logging.

Recommended container bind when reverse proxying from the same host:

```bash
docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 127.0.0.1:3010:3010 \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<version>
```

Proxy `https://postscope.internal.example.com` to `http://127.0.0.1:3010`.

PostScope pages have their own addresses (`/security`, `/requests/<id>`, or the same below `/analyze` when `PUBLIC_LANDING_PAGE=true`), so the proxy must pass every path through to PostScope and must not rewrite or cache the HTML. Browser navigations to unknown paths receive the app shell; requests for missing scripts, styles and data still return 404.

#### Verifiable export

```bash
node dist-node/library.js audit-export --out /mnt/audit-archive
node dist-node/library.js audit-verify /mnt/audit-archive --checkpoint /somewhere/else/checkpoint.json
```

Each export appends one segment of new events, numbered and hash-chained, and updates `checkpoint.json`. Verification reads only the folder. **A chain stored on the same host does not stop a privileged operator from rewriting history and computing new hashes.** Copy `checkpoint.json` (or the whole folder) to storage the PostScope host cannot modify, such as object storage with a retention lock, and verify against that retained checkpoint.

### Single sign-on with a reverse proxy

Basic auth is one shared credential. To know who saved a collection, put an SSO-aware proxy in front, for example [oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) with nginx, and let it pass the user through:

```nginx
location / {
    auth_request /oauth2/auth;
    error_page 401 = /oauth2/sign_in;

    # Set from the proxy's own answer, so a client cannot supply it.
    auth_request_set $auth_email $upstream_http_x_auth_request_email;
    proxy_set_header X-Auth-Request-Email $auth_email;

    proxy_set_header X-Forwarded-For $remote_addr;   # one trusted hop
    proxy_set_header Host $host;
    proxy_pass http://127.0.0.1:3010;
}
```

Then configure PostScope: `TRUST_PROXY=true`, `TRUST_PROXY_HOPS=1`, `TRUSTED_USER_HEADER=X-Auth-Request-Email` and `TRUSTED_PROXY_PEERS=127.0.0.1` (the address the proxy connects from; use the container network range when the proxy runs in Docker). Have the proxy overwrite the identity header on every request (nginx `proxy_set_header` replaces a client-supplied value) so it is never passed through. The address is stored as `savedBy`, shown in the team library dialog and written to the audit log. The header is ignored when `TRUST_PROXY` is off, and PostScope must not be reachable around the proxy, otherwise anyone could send the header themselves.

When the proxy sits in front of PostScope, set `TRUST_PROXY=true` so rate limits and the failed sign-in lockout use the real client address, and set `TRUST_PROXY_HOPS` to the number of proxies you control (default `1`). Make sure the outermost trusted proxy appends the address it sees to `X-Forwarded-For` instead of passing a client-supplied value through unchanged. If PostScope is also reachable directly, bypassing the proxy, do not enable `TRUST_PROXY`.

If shared history is enabled, allow request bodies above the app storage limit of 15 MB so reverse proxy limits do not reject uploads before the app can validate them.

## Verification

Check the server configuration endpoint:

```bash
curl http://localhost:3010/api/config
```

Expected response for the recommended internal mode:

```json
{"appVersion":"<version>","loggingMode":"hybrid","publicLandingPage":false}
```

Then open:

```text
http://localhost:3010
```

Smoke-test the deployment:

1. Load the app.
2. Import a sample Postman collection.
3. Confirm Overview, Security, Hygiene, Repair, and Score views render.
4. If `LOGGING_MODE=hybrid` or `on`, verify shared history appears after choosing or forcing app storage.
5. Restart the container and confirm shared history remains when `/app/data` is mounted.

## Upgrade Procedure

Build, pull, or load the new image:

```bash
docker build -t postscope:<new-version> .
```

Replace the container while keeping the same volume:

```bash
docker stop postscope
docker rm postscope

docker run -d \
  --name postscope \
  --restart unless-stopped \
  -p 3010:3010 \
  -e LOGGING_MODE=hybrid \
  -e BASIC_AUTH_USER=postscope \
  -e BASIC_AUTH_PASSWORD=change-me-to-a-long-random-value \
  -e PUBLIC_LANDING_PAGE=false \
  -v postscope-data:/app/data \
  postscope:<new-version>
```

The image is immutable; shared history lives in the mounted volume.

## Security Notes

- Keep `LOGGING_MODE=off` when collections should never be written to the server.
- Use `hybrid` only when users can make an informed choice about saving collections to shared app storage.
- Use `on` only in an internal environment with clear policy, access control, and backups.
- Do not bake `.env` files or `data/` into images. `.dockerignore` already excludes them.
- Put authentication, TLS, and organization-specific access control at the reverse proxy or platform layer.
- Review saved `data/library/*.json` files as sensitive data.

## Packaging

The image is built in stages. A build stage installs the dependencies, builds the web bundle (`dist/`) and compiles the server and the CLI with esbuild into `dist-node/server.js` and `dist-node/cli.js`. The runtime stage copies only `dist/`, `dist-node/` and `package.json`, so it contains no `node_modules`, no tsx and no TypeScript sources, and the process is started with `node dist-node/server.js`. Compared with the earlier image, which carried every npm dependency in order to run the TypeScript entry point, this removes the whole dependency tree from the runtime image and from its attack surface.

The compiled server reads `.env` files itself (`.env`, `.env.local`, `.env.production`, `.env.production.local`) instead of using Vite, so it works with no dependencies at all.

The same image also contains the CLI, for ad hoc scans on a host without Node.js:

```bash
docker run --rm -v "$PWD:/work" postscope:<version> node dist-node/cli.js scan /work/collections
```

See [CI.md](CI.md) for pipelines (GitHub Actions, GitLab CI, Azure DevOps) and the pre-commit hook.

## Metrics

Off by default. Set `METRICS_TOKEN` (16 characters or more, a long random value) and scrape `GET /api/metrics` with `Authorization: Bearer <token>`; the answer is Prometheus text. It reports request counts and durations per route group and status class, background job outcomes, the integration delivery queue by state, bytes under the data folder (counting stops at 20 000 files, and `postscope_data_bytes_truncated` says so) and free bytes on the volume. Labels come from fixed lists, so there are no project, person or collection names and the series count does not grow. Counters restart with the process, and each replica reports only itself. Keep the endpoint inside your network.

## Production Compose profile

`deploy/compose.prod.yaml` runs the app as uid 1000 with a read only root filesystem, no capabilities, memory, CPU and process limits, secrets as files and named volumes for data and backups. The port is bound to loopback.

1. Create `deploy/secrets/basic_auth_password` (a long random value) and `deploy/secrets/library_key` (64 hex characters). Keep the key somewhere else too: without it stored collections cannot be read. On Linux both files must be readable by uid 1000.
2. `BASIC_AUTH_USER=ops docker compose -f deploy/compose.prod.yaml up -d --build`
3. TLS: put your proxy in front, or set `POSTSCOPE_DOMAIN`, `TRUST_PROXY=true`, `ALLOWED_ORIGINS=https://<domain>` and add `--profile tls`.
4. Back up: `docker compose -f deploy/compose.prod.yaml exec postscope node dist-node/library.js backup --out /app/backups/<name>`, then `verify` it and copy it off the host.
5. Upgrade: back up, check out the new version, set `POSTSCOPE_VERSION` and run step 2 again. The same volumes are used.

Sign in, saving, backup, verification and recreation with a new image tag were run with this profile on Docker Desktop. The TLS service and a real Linux host were not tried.

## One writer per data folder

The server holds a lock on `<DATA_DIR>/writer.lock.db` while it runs, and `library encrypt`, `migrate` and `check --quarantine` take the same lock. A second server on the same folder refuses to start. The operating system releases the lock when the process ends, including after a crash, so there is nothing to delete: if a start is refused, a process really is using the folder, so find and stop it. This needs a local volume with working file locks. Network file systems (NFS, SMB) are not supported, and two hosts must never share the folder.

## Support bundle

`node dist-node/library.js support-bundle` previews the files on screen: versions, settings (names of networks, domains, headers and folders only as counts), readiness, record counts, gauges and, with `--log <file>`, levels, fixed server messages, status and reference ids from a `LOG_FORMAT=json` log. `--exclude errors.json,metrics.txt` leaves files out and `--out <new folder>` writes them. Collections, names and keys are never read into it. Read the files before you send them.
