# Security policy

PostScope reads files that often hold live credentials, so reports about how it handles them are taken seriously.

## Supported versions

Fixes go into the latest release on `main`. Older releases are not patched: upgrade to get a fix.

## Report a vulnerability

Please do not describe a vulnerability in a public issue, pull request or discussion.

Use [Report a vulnerability](https://github.com/winksen/Postscope-App/security/advisories/new) on GitHub. Only you and the maintainers can read the report.

Include what helps to reproduce it:

- The PostScope version and how it runs (from source, Docker or the CLI)
- The logging mode (`off`, `hybrid` or `on`) for server problems
- Steps to reproduce, with made-up data
- What an attacker could read or change

Never attach a real collection, environment file, log or key. If a secret of yours was exposed, rotate it first.

## What to read next

- [Threat model, controls and operator checklist](docs/SECURITY.md)
- [Deployment guide](docs/DEPLOYMENT.md)
- [Report an ordinary bug](docs/REPORTING_BUGS.md)
