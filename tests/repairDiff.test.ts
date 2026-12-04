import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { createRepairPlan } from '../src/lib/repairEngine'
import { buildRepairDiff, maskDiffValue, repairDiffReport } from '../src/lib/repairDiff'
import { FAKE, kitchenSinkCollection } from './fixtures'

function setup() {
  const json = kitchenSinkCollection()
  const parsed = parseCollection(json)
  return { json, plan: createRepairPlan(json, parsed, runAudit(parsed)) }
}

test('every changed field is listed with its pointer, operation and risk, and the input is untouched', () => {
  const { json, plan } = setup()
  const before = JSON.stringify(json)
  const diff = buildRepairDiff(json, plan, plan.defaultSelectedFixIds, undefined, ['Staging'])
  assert.equal(JSON.stringify(json), before)
  assert.ok(diff.entries.length > 0)
  for (const entry of diff.entries) {
    assert.match(entry.pointer, /^\/|^\/$/)
    assert.ok(['add', 'remove', 'replace'].includes(entry.operation))
    assert.ok(plan.fixes.some((fix) => fix.id === entry.fixId))
  }
  assert.equal(diff.fixes.reduce((total, fix) => total + fix.changes, 0) >= diff.entries.length, true)
  const variableFix = diff.fixes.find((fix) => fix.variables.length)
  assert.ok(variableFix, 'a fix that needs variables names them')
  assert.ok(diff.fixes.some((fix) => fix.environments.includes('Staging')))
})

test('no secret from the collection appears in the diff, the report or any copied text', () => {
  const { json, plan } = setup()
  const diff = buildRepairDiff(
    json,
    plan,
    plan.fixes.filter((fix) => fix.status === 'auto').map((fix) => fix.id)
  )
  const text = JSON.stringify(diff) + repairDiffReport(diff)
  for (const secret of Object.values(FAKE)) {
    if (typeof secret === 'string' && secret.length >= 8) assert.ok(!text.includes(secret), `a sentinel leaked into the diff`)
  }
  assert.ok(
    diff.entries.some((entry) => /\[masked, \d+ characters\]/.test(entry.before ?? '')),
    'literals are shown by length only'
  )
})

test('masking keeps variable references and plain values readable and hides other literals', () => {
  assert.equal(maskDiffValue('{{apiKey}}', 'bodySecrets'), '{{apiKey}}')
  assert.equal(maskDiffValue('Bearer {{token}}', 'hardcodedAuthToken'), 'Bearer {{token}}')
  assert.equal(maskDiffValue('abc{{x}}sk_live_0123456789abcdef', 'bodySecrets'), '[masked, 32 characters]')
  assert.equal(maskDiffValue('https://api.example.com', 'hardcodedBaseUrl'), 'https://api.example.com')
  assert.equal(maskDiffValue('hunter2hunter2', 'querySecrets'), '[masked, 14 characters]')
  assert.equal(maskDiffValue('', 'secretVariables'), '(empty)')
  assert.equal(maskDiffValue({ a: 1 }, 'bodySecrets'), '[object]')
})
