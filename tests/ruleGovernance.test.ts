import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RULE_LIST } from '../src/lib/rules'
import { RULE_PACK_IDS } from '../src/lib/rulePacks'
import { explainRule } from '../src/lib/ruleExplanations'
import { isValidDate } from '../src/lib/suppressions'
import { sha256Hex } from '../src/lib/sha256'
import { checkBaseline, buildBaseline, parseBaseline } from '../src/lib/baseline'
import { PACK_MAINTENANCE, compactContract, currentRuleContract, diffRuleContracts, incompatibleChanges } from '../src/lib/ruleGovernance'

interface SnapshotRule {
  title: string
  severity: string
  pack: string
  since: string
  note?: string
  changes?: Array<{ version: string; text: string; note: string }>
}
const snapshot = JSON.parse(fs.readFileSync(path.join('tests', 'ruleContract.snapshot.json'), 'utf8')) as {
  version: string
  rules: Record<string, SnapshotRule>
}
const GENESIS = '0.4.30'
const newerThan = (version: string, base: string): boolean => {
  const a = version.split('.').map(Number)
  const b = base.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return false
}

function testSources(): string {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts') && !['ruleGovernance.test.ts', 'ruleExplanations.test.ts'].includes(entry.name)) files.push(full)
    }
  }
  walk('tests')
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
}

test('every pack has a maintainer, sources, a review date and a fixture requirement', () => {
  for (const id of RULE_PACK_IDS) {
    const meta = PACK_MAINTENANCE[id]
    assert.ok(meta, `${id} has maintenance metadata`)
    assert.match(meta.maintainer, /^[a-z][a-z-]+$/, `${id} maintainer is a team handle`)
    assert.ok(meta.sources.length > 0 && meta.sources.every((source) => source.length > 5), `${id} sources`)
    assert.ok(isValidDate(meta.reviewedOn), `${id} reviewedOn`)
    assert.ok(meta.fixtures.length > 20, `${id} fixtures`)
  }
})

test('every rule has metadata and quality evidence: tags, an explanation and a test that names it', () => {
  const sources = testSources()
  const missing: string[] = []
  for (const rule of RULE_LIST) {
    if (rule.tags.length === 0) missing.push(`${rule.id}: no tags`)
    if (!rule.recommendation || rule.recommendation.length < 15) missing.push(`${rule.id}: no recommendation`)
    if (explainRule(rule.id).limits.length < 20) missing.push(`${rule.id}: no explanation`)
    if (!sources.includes(rule.id)) missing.push(`${rule.id}: no test or corpus case names this rule`)
  }
  assert.deepEqual(missing, [], 'a rule needs metadata and a test that names it before it can merge')
})

test('the rule contract matches the committed snapshot: ids, titles, severities and packs only change with a recorded note', () => {
  const changes = diffRuleContracts(
    Object.fromEntries(
      Object.entries(snapshot.rules).map(([id, rule]) => [
        id,
        { title: rule.title, severity: rule.severity as never, pack: rule.pack as never },
      ])
    ),
    currentRuleContract()
  )
  assert.deepEqual(
    changes.map((change) => change.text),
    [],
    'a rule was added, removed, retitled, moved or its severity changed: run `npm run rules:snapshot -- --note "why"` and commit the snapshot'
  )
})

test('rules added or changed after the snapshot baseline carry a note', () => {
  for (const [id, rule] of Object.entries(snapshot.rules)) {
    if (newerThan(rule.since, GENESIS)) assert.ok((rule.note ?? '').length >= 10, `${id} was added in ${rule.since} without a note`)
    for (const change of rule.changes ?? []) assert.ok(change.note.length >= 10, `${id}: ${change.text} has no note`)
  }
})

test('ids stay stable: nothing in the snapshot is missing from the rules', () => {
  const ids = new Set(RULE_LIST.map((rule) => rule.id as string))
  for (const id of Object.keys(snapshot.rules)) assert.ok(ids.has(id), `${id} cannot be removed`)
})

test('contract diff names incompatible changes and a baseline warns about them before adoption', () => {
  const before = currentRuleContract()
  const after = JSON.parse(JSON.stringify(before)) as typeof before
  after.MISSING_AUTH = { ...after.MISSING_AUTH, severity: 'critical' }
  after.INSECURE_HTTP = { ...after.INSECURE_HTTP, title: 'Cleartext HTTP endpoint' }
  const hash = (text: string) => sha256Hex(text).slice(0, 8)
  const recorded = compactContract(before, hash)
  const changed = compactContract(after, hash)
  const incompatible = incompatibleChanges(recorded, changed)
  assert.deepEqual(incompatible, ['INSECURE_HTTP was retitled', `MISSING_AUTH severity ${before.MISSING_AUTH.severity} to critical`])
  assert.deepEqual(
    incompatibleChanges(recorded, { ...recorded, EXTRA_NEW_RULE: 'info|core|abcd1234' }),
    [],
    'a new rule is not an incompatible change'
  )

  const baseline = parseBaseline(
    JSON.parse(
      JSON.stringify(
        buildBaseline([], new Date('2026-12-09T00:00:00Z'), {
          sources: ['C'],
          policies: ['p'],
          engine: { version: '0.4.30', ruleset: 'old', contract: recorded },
        })
      )
    )
  )
  const check = checkBaseline(baseline, { source: 'C', policy: 'p', ruleset: 'new', contract: changed })
  assert.equal(check.refusal, null)
  assert.match(check.warning ?? '', /2 rule\(s\) changed incompatibly \(INSECURE_HTTP was retitled; MISSING_AUTH severity/)
  assert.match(check.warning ?? '', /--rebase-baseline/)
  assert.equal(checkBaseline(baseline, { source: 'C', policy: 'p', ruleset: 'old', contract: recorded }).warning, null)
  const legacy = checkBaseline(
    parseBaseline({
      version: 2,
      tool: 'PostScope',
      createdAt: '',
      entries: [],
      binding: { sources: ['C'], policies: ['p'], engine: { version: '1', ruleset: 'old' } },
    }),
    { source: 'C', policy: 'p', ruleset: 'new', contract: changed }
  )
  assert.match(legacy.warning ?? '', /different ruleset; findings from new or changed rules are reported as new/)
})
