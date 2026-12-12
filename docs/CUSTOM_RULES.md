# Custom rules

Teams can add their own conventions as declarative rules in `.postscope.json` under `customRules`. A rule is data: it picks a value, states one condition and reports requests that do not meet it. There is no scripting, no file access and no network access. The code is `src/lib/customRules.ts`.

```json
{
  "policyVersion": 1,
  "customRules": {
    "version": 1,
    "rules": [
      {
        "id": "CUSTOM_TEAM_HEADER",
        "title": "Team header is required",
        "description": "Every request names its owning team.",
        "recommendation": "Add the X-Team header.",
        "severity": "warning",
        "action": "report",
        "where": { "methods": ["POST", "PUT", "DELETE"], "folder": "Billing" },
        "check": { "selector": "request.header", "name": "X-Team", "op": "present" }
      }
    ]
  }
}
```

`check` is the condition a request should meet. A request that does not meet it is reported.

## Vocabulary

| Part | Allowed values |
|---|---|
| `id` | `CUSTOM_` then capitals, digits and underscores. A custom id never equals a built-in rule id |
| `severity` | `critical`, `warning`, `info` |
| `action` | `report` (the only action) |
| `enabled` | `true` (default) or `false`, to switch one rule off without deleting it |
| `where.methods` | HTTP methods the rule applies to |
| `where.folder` | A folder name or path (`Billing/Invoices`); includes the folders below it |
| `selector` | `request.name`, `request.method`, `request.url`, `request.host`, `request.path`, `request.folder`, `request.description`, `request.auth`, `request.body`, `request.header` (with `name`), `request.query` (with `name`), `collection.name`, `collection.variable` (with `name`) |
| `op` | `present`, `absent`, `equals`, `notEquals`, `oneOf`, `noneOf`, `matches`, `notMatches`, `minLength`, `maxLength` |

Comparisons ignore case. Collection level selectors are checked once for the collection, the others once per request.

## What is refused

The whole set is refused, with the path of each problem, if anything in it is wrong; none of its rules run.

- Unknown keys, selectors, operations or actions (`run`, `fetch`, `exec` and anything else that is not `report`), a duplicate id, an id that is not `CUSTOM_...`, more than 50 rules, text over its limit or with control characters.
- Patterns (`matches`, `notMatches`) that could run for a long time: lookarounds, named groups and flags, backreferences, a repeated group such as `(a+)+` or `(a|b)*`, more than three unbounded repeats, counted repeats above 100, or a pattern over 200 characters. Patterns are case-insensitive and unanchored unless you add `^` or `$`.

## Limits while running

Only the first 1,000 characters of a value are looked at, at most 200 findings are reported per rule and the evaluation has a fixed budget of steps; when a limit applies the result says it was truncated. Findings carry the request id and the selector that failed, never the value, so a custom rule cannot copy a secret into a report.

## Where this goes next

The rule workbench (V0.5.33) previews a rule on examples before it is saved, and packs (V0.5.34) distribute reviewed sets with digests. Until then a rule set lives in the project file and is reviewed like any other change to it.

## Rule workbench

Open `/rules` in the app to try a draft before it reaches a project. Paste rules and examples, load a collection if
you want to see real matches, and switch a rule off to compare.

An example names a rule and says what must happen: `"expect": "report"` (the rule must flag it) or `"pass"` (it
must not). An example takes `method`, `url`, `folder`, `description`, `headers`, `body` and `auth`. A `pass` example
that gets flagged is shown as a false positive.

The preview runs in a separate thread that is ended after 3 seconds, so a slow pattern cannot freeze the page.
Nothing is saved or published from the workbench: copy the rules into `.postscope.json` yourself.

## Rule packs

A pack is one JSON file with `packVersion`, `name`, `version`, `minVersion`, `rules`, `examples` and `digest`.
The digest covers everything else in the file. Keep the pack in the repository and pin it in `.postscope.json`:

```json
{ "pinnedRulePacks": [{ "path": "packs/team.json", "digest": "sha256:<64 hex>" }] }
```

The CLI stops with exit code 2, before analysis, when a pack is missing, does not match its pin, needs a newer
PostScope or fails one of its own examples. Paths are relative to the config file; addresses are refused and nothing
is downloaded. Findings from team rules count toward `--fail-on`, and the JSON report lists them under `teamRules`
with each pack digest.
