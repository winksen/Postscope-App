import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { RULES } from '../src/lib/rules'
import { CORPUS } from './corpus/cases'

interface Tally {
  tp: number
  fp: number
  fn: number
}

/** A rule family: the pack, and for the core pack the category, e.g. `core/secrets` or `iam-am`. */
function familyOf(ruleId: string): string {
  const rule = RULES[ruleId as keyof typeof RULES]
  return rule.pack === 'core' ? `core/${rule.category}` : rule.pack
}

function evaluate() {
  const families = new Map<string, Tally>()
  const misses: string[] = []
  const tally = (ruleId: string) => {
    const key = familyOf(ruleId)
    if (!families.has(key)) families.set(key, { tp: 0, fp: 0, fn: 0 })
    return families.get(key) as Tally
  }
  for (const item of CORPUS) {
    const fired = new Set(runAudit(parseCollection(item.collection())).map((finding) => finding.ruleId as string))
    for (const ruleId of item.expect) {
      if (fired.has(ruleId)) tally(ruleId).tp += 1
      else {
        tally(ruleId).fn += 1
        misses.push(`${item.id}: expected ${ruleId}`)
      }
    }
    for (const ruleId of item.forbid) {
      if (fired.has(ruleId)) {
        tally(ruleId).fp += 1
        misses.push(`${item.id}: unexpected ${ruleId}`)
      }
    }
  }
  return { families, misses }
}

const ratio = (num: number, den: number) => (den === 0 ? null : num / den)

test('the corpus is well formed: unique ids, real rules, rationale for every negative, no real secrets', () => {
  assert.equal(new Set(CORPUS.map((item) => item.id)).size, CORPUS.length)
  for (const item of CORPUS) {
    for (const ruleId of [...item.expect, ...item.forbid]) assert.ok(ruleId in RULES, `${item.id}: ${ruleId} is not a rule`)
    assert.ok(item.expect.length + item.forbid.length > 0, item.id)
    if (item.expect.length === 0) assert.ok(item.rationale && item.rationale.length > 20, `${item.id} needs a false-positive rationale`)
    assert.ok(!JSON.stringify(item.collection()).includes('amazonaws.com'), 'only reserved example hosts')
  }
  const locations = new Set(CORPUS.map((item) => item.location))
  for (const required of ['header', 'query', 'body', 'url', 'auth-block', 'script', 'collection-variable', 'saved-response'])
    assert.ok(locations.has(required as never), `a case for ${required}`)
  const platforms = new Set(CORPUS.map((item) => item.platform))
  for (const required of ['okta', 'entra', 'keycloak', 'scim', 'vault'])
    assert.ok(platforms.has(required as never), `a case for ${required}`)
})

test('precision and recall by rule family on the labelled corpus', () => {
  const { families, misses } = evaluate()
  const rows = [...families]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([family, t]) => ({ family, ...t, precision: ratio(t.tp, t.tp + t.fp), recall: ratio(t.tp, t.tp + t.fn) }))
  const format = (value: number | null) => (value === null ? 'n/a' : value.toFixed(2))
  process.stdout.write(
    `\nDetection quality on the labelled corpus (${CORPUS.length} cases; these figures describe this corpus only, not real collections):\n` +
      rows
        .map(
          (row) =>
            `  ${row.family.padEnd(16)} tp ${row.tp}  fp ${row.fp}  fn ${row.fn}  precision ${format(row.precision)}  recall ${format(row.recall)}`
        )
        .join('\n') +
      `\n${misses.length ? `  disagreements:\n${misses.map((line) => `    ${line}`).join('\n')}\n` : ''}`
  )
  const total = rows.reduce((sum, row) => ({ tp: sum.tp + row.tp, fp: sum.fp + row.fp, fn: sum.fn + row.fn }), { tp: 0, fp: 0, fn: 0 })
  // Floors guard against regressions; they are not a claim about how the detectors perform on real input.
  assert.ok((ratio(total.tp, total.tp + total.fp) ?? 1) >= 0.9, `corpus precision ${total.tp}/${total.tp + total.fp}`)
  assert.ok((ratio(total.tp, total.tp + total.fn) ?? 1) >= 0.8, `corpus recall ${total.tp}/${total.tp + total.fn}`)
  for (const row of rows) assert.ok(row.tp + row.fn > 0 || row.fp === 0, `${row.family}: false positives on the corpus`)
})
