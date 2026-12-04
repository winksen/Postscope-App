/**
 * Records the rule contract (id, title, severity, pack) in tests/ruleContract.snapshot.json.
 *
 *   npm run rules:snapshot                         first run, or nothing changed: rewrites the file
 *   npm run rules:snapshot -- --note "why"         a rule was added, retitled, moved or its severity changed
 *
 * A change without a note is refused, so every contract change carries a reviewable reason. Rule ids are never removed.
 */
import fs from 'node:fs'
import { currentRuleContract, diffRuleContracts, type RuleContract } from '../src/lib/ruleGovernance'

const FILE = 'tests/ruleContract.snapshot.json'

interface SnapshotRule {
  title: string
  severity: string
  pack: string
  since: string
  /** Why the rule was added. */
  note?: string
  /** Later changes to title, severity or pack. */
  changes?: Array<{ version: string; text: string; note: string }>
}
interface Snapshot {
  version: string
  rules: Record<string, SnapshotRule>
}

const args = process.argv.slice(2)
const noteIndex = args.indexOf('--note')
const note = noteIndex >= 0 ? (args[noteIndex + 1] ?? '').trim() : ''
const version = (JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }).version
const current = currentRuleContract()
const existing: Snapshot | null = fs.existsSync(FILE) ? (JSON.parse(fs.readFileSync(FILE, 'utf8')) as Snapshot) : null

const before: RuleContract = existing
  ? Object.fromEntries(
      Object.entries(existing.rules).map(([id, rule]) => [
        id,
        { title: rule.title, severity: rule.severity as never, pack: rule.pack as never },
      ])
    )
  : {}
const changes = existing ? diffRuleContracts(before, current) : []
if (changes.some((change) => change.kind === 'removed')) {
  console.error(
    'Rule ids are stable and cannot be removed:\n' +
      changes
        .filter((change) => change.kind === 'removed')
        .map((change) => `  ${change.text}`)
        .join('\n')
  )
  process.exit(1)
}
if (changes.length && note.length < 10) {
  console.error(
    'The rule contract changed:\n' +
      changes.map((change) => `  ${change.text}`).join('\n') +
      '\nRe-run with --note "why this change is justified, with the evidence" (at least 10 characters).'
  )
  process.exit(1)
}

const rules: Record<string, SnapshotRule> = {}
for (const id of Object.keys(current).sort()) {
  const now = current[id]
  const was = existing?.rules[id]
  const entry: SnapshotRule = {
    title: now.title,
    severity: now.severity,
    pack: now.pack,
    since: was?.since ?? (existing ? version : '0.4.30'),
    ...(was?.note ? { note: was.note } : {}),
    ...(was?.changes ? { changes: was.changes } : {}),
  }
  if (existing && !was) entry.note = note
  for (const change of changes.filter((item) => item.ruleId === id && item.kind !== 'added'))
    entry.changes = [...(entry.changes ?? []), { version, text: change.text, note }]
  rules[id] = entry
}
fs.writeFileSync(FILE, JSON.stringify({ version, rules }, null, 2) + '\n')
console.log(`Wrote ${FILE}: ${Object.keys(rules).length} rules${changes.length ? `, ${changes.length} change(s) recorded` : ''}.`)
