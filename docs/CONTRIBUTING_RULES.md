# Contributing rules and adapters

## A team rule (no engine code)

1. Copy `examples/rule-packs/starter.json` and edit its `name`, `rules` and `examples`.
2. Give every rule at least one `report` example and one `pass` example. The `pass` example guards against false
   positives.
3. Run `npm run pack:seal -- <pack.json>`. It refuses a pack with an unsafe pattern or a failing example, and prints
   the pin for `.postscope.json`.

The vocabulary and its limits are in [CUSTOM_RULES.md](CUSTOM_RULES.md). A rule cannot run code, read files or make
requests.

## A built-in rule

Follow [RULE_MAINTENANCE.md](RULE_MAINTENANCE.md): definition, explanation, positive and negative corpus cases, and a
snapshot note.

## A format adapter checklist

See [ADAPTERS.md](ADAPTERS.md) for the contract.

- [ ] `info` states each capability as `full`, `partial` or `none`, with a note for anything that is not `full`.
- [ ] `detect` never throws and is strict enough not to claim other formats.
- [ ] `parse` reads local input only, with limits on files, bytes and nesting.
- [ ] Source pointers let a finding name a file and line.
- [ ] Fixtures cover a normal file, a malformed one and an unsupported feature.
- [ ] The compatibility table ([COMPATIBILITY.md](COMPATIBILITY.md)) is updated.

## Synthetic fixtures

Never copy a real collection. Use hosts under `example.test`, obviously fake values, and the `FAKE` helper in
`tests/fixtures.ts`, which assembles token shapes at run time so scanners do not trip on the repository.

## Licenses

Contributions are accepted under the repository `LICENSE`. Do not paste rules, patterns or specifications whose license
does not allow that; cite standards by name and link instead.

## Performance and compatibility

`npm run bench` checks latency and memory budgets ([CI.md](CI.md)). Run it when a rule reads request bodies or scripts.
Rule ids, titles and existing report fields are contracts; add, do not rename.
