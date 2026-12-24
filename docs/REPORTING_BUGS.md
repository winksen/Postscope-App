# Report a bug

Use the [bug report form](https://github.com/winksen/Postscope-App/issues/new?template=bug_report.yml). Search the [open and closed issues](https://github.com/winksen/Postscope-App/issues?q=is%3Aissue) first.

For a security vulnerability, do **not** open a public issue: follow the [security policy](../SECURITY.md).

## What to include

- What you did, what you expected and what happened
- The PostScope version (`version` in `package.json`, or your image tag)
- How it runs: from source, Docker or the CLI, and the logging mode
- Your browser and operating system
- A small made-up collection that shows the problem, if it depends on the input

For a wrong or missing finding, add the rule name and the shortest request that shows it.

## Keep secrets out

Issues are public. Never attach a real collection, environment file, token, password or internal host name. Replace them with made-up values, and check screenshots and logs before you add them.

## Server problems

This previews a diagnostic bundle without collection content:

```bash
npx tsx server/libraryCli.ts support-bundle
```

In the Docker image, run `node dist-node/library.js support-bundle`. Read the files before you send them. The [deployment guide](DEPLOYMENT.md#support-bundle) says what they contain.
