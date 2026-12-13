# Independent security assessment package

## Release gate

**Independent review: not performed.** No person outside the project has assessed this software, so the gate is unmet. Automated tests and the author's own checks do not count. Record the reviewer, date, version and findings here when a review happens.

## Scope

| In scope | Out of scope |
|---|---|
| Parsers (Postman, OpenAPI, Bruno), rules and declarative packs | The identity provider and reverse proxy a deployment brings |
| Server API, roles, service tokens, review links, OIDC | GitHub and GitLab themselves |
| Exports and reports, redaction and repair | Denial of service by traffic volume |
| Stored data, audit log, retention, deletion | Any system holding real customer data |

Boundaries, data flows and accepted risks are in `THREAT_MODEL.md` and `ARCHITECTURE.md`. Use synthetic data only.

## Seeded target

```powershell
npm run build
```

```powershell
npm run assessment:target
```

It listens on 127.0.0.1 port 3099 with a temporary data folder, two projects (`alpha`, `beta`) and one user per role in each, and prints their ids. Identity is taken from the `X-Auth-Request-Email` header, so anyone who reaches the port can be anyone: never expose it. Each project's collection carries a canary (`synthetic-alpha-canary-…`, `synthetic-beta-canary-…`) so a leak across projects is recognizable. Sign in with OIDC is not seeded; review it against your own test provider.

## Permission matrix

Organization administrators create projects but read a project's data only as members. Every route and the action it needs is in `server/routeCatalog.ts`.

| Action | viewer | contributor | reviewer | admin |
|---|---|---|---|---|
| project.read | yes | yes | yes | yes |
| collection.list | yes | yes | yes | yes |
| collection.read | yes | yes | yes | yes |
| collection.export | yes | yes | yes | yes |
| collection.upload | no | yes | yes | yes |
| collection.delete | no | no | no | yes |
| policy.read | yes | yes | yes | yes |
| policy.write | no | no | no | yes |
| exception.decide | no | no | yes | yes |
| membership.read | no | no | no | yes |
| membership.write | no | no | no | yes |

## Existing evidence

| Boundary | Tests |
|---|---|
| Parsers and rules | `fuzz.test.ts`, `corpus.test.ts` |
| Authorization | `authorizationMatrix.test.ts`, `threatModel.test.ts` |
| HTTP and sessions | `httpAbuse.test.ts`, `oidc.test.ts` |
| Exports | `exportCorpus.test.ts` |
| Dependencies | `supplyChain.test.ts`, `npm run audit:all` |

## Recording a finding

One entry per finding: id, boundary (a row of the evidence table, or storage, audit, deletion), severity, version, steps to reproduce against the seeded target, impact, and status (open, fixed in version, accepted with owner and reason). Report privately as `SECURITY.md` describes.
