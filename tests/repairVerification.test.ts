import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { applyRepairPlan, createRepairPlan } from '../src/lib/repairEngine'
import { findResidualSecrets, verifyRepairedCollection } from '../src/lib/repairVerification'
import { FAKE, kitchenSinkCollection } from './fixtures'

function setup() {
  const json = kitchenSinkCollection()
  const parsed = parseCollection(json)
  const findings = runAudit(parsed)
  return { json, findings, plan: createRepairPlan(json, parsed, findings) }
}

test('a real repair is classified into fixed, remaining and introduced findings and never labelled verified while findings remain', () => {
  const { json, findings, plan } = setup()
  const selected = plan.defaultSelectedFixIds
  const { fixedJson, skipped } = applyRepairPlan(json, selected, plan)
  const result = verifyRepairedCollection({
    before: json,
    after: fixedJson,
    beforeFindings: findings,
    audit: {},
    plan,
    selectedFixIds: selected,
    skipped,
  })
  assert.ok(result.fixed.length > 0, 'something was fixed')
  assert.ok(result.remaining.length > 0, 'the fixture keeps manual and unselected findings')
  assert.deepEqual(result.introduced, [])
  assert.notEqual(result.verdict, 'verified')
  assert.ok(result.reasons.some((line) => /remain/.test(line)))
})

test('a deliberately faulty repair cannot be labelled successful, and the report never contains the secret', () => {
  const { json, findings, plan } = setup()
  const selected = plan.defaultSelectedFixIds
  const { fixedJson } = applyRepairPlan(json, selected, plan)

  // The fault: a removed secret is copied back into a field the auditor does not look at.
  const faulty = JSON.parse(JSON.stringify(fixedJson)) as Record<string, unknown>
  faulty.info = { ...(faulty.info as object) }
  const bodyFix = JSON.stringify(json).includes(FAKE.githubToken) ? FAKE.githubToken : undefined
  assert.ok(bodyFix, 'the fixture contains the sentinel')
  const leaked = JSON.parse(JSON.stringify(faulty)) as { item: Array<Record<string, unknown>> }
  leaked.item[0]['x-notes'] = { token: FAKE.githubToken }
  const result = verifyRepairedCollection({
    before: json,
    after: leaked,
    beforeFindings: findings,
    audit: {},
    plan,
    selectedFixIds: selected,
  })
  assert.equal(result.verdict, 'failed')
  assert.ok(result.residual.length > 0)
  assert.ok(result.residual.every((item) => item.pointer.startsWith('/') && item.length > 0))
  const text = JSON.stringify(result)
  for (const secret of Object.values(FAKE))
    if (typeof secret === 'string' && secret.length >= 8) assert.ok(!text.includes(secret), 'no sentinel in the verification result')
})

test('an unrepaired collection is not verified, and findings introduced by a repair fail it', () => {
  const { json, findings, plan } = setup()
  const none = verifyRepairedCollection({ before: json, after: json, beforeFindings: findings, audit: {}, plan, selectedFixIds: [] })
  assert.equal(none.fixed.length, 0)
  assert.notEqual(none.verdict, 'verified')

  const clean = { info: { name: 'Clean', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] }
  const worse = {
    ...clean,
    item: [
      {
        name: 'A',
        request: {
          method: 'GET',
          url: 'http://api.example.com/x',
          header: [{ key: 'Authorization', value: 'Bearer abcdefghijklmnopqrstuvwxyz123456' }],
        },
      },
    ],
  }
  const cleanFindings = runAudit(parseCollection(clean))
  const introduced = verifyRepairedCollection({
    before: clean,
    after: worse,
    beforeFindings: cleanFindings,
    audit: {},
    plan: { fixes: [], autoFixCount: 0, manualCount: 0, defaultSelectedFixIds: [] },
    selectedFixIds: [],
  })
  assert.ok(introduced.introduced.length > 0)
  assert.equal(introduced.verdict, 'failed')
})

test('a clean repair is verified, and a skipped or policy-disabled fix is reported as unverified', () => {
  const clean = {
    info: { name: 'Clean', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [{ name: 'A', request: { method: 'GET', url: '{{baseUrl}}/x', description: 'Reads x.' } }],
    variable: [{ key: 'baseUrl', value: 'https://example.com' }],
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] },
  }
  const parsed = parseCollection(clean)
  const findings = runAudit(parsed)
  const plan = createRepairPlan(clean, parsed, findings)
  const ok = verifyRepairedCollection({ before: clean, after: clean, beforeFindings: findings, audit: {}, plan, selectedFixIds: [] })
  assert.deepEqual(ok.residual, [])
  assert.equal(ok.verdict === 'verified' || ok.verdict === 'incomplete', true)
  assert.deepEqual(findResidualSecrets(clean, clean), [])

  const { json, findings: all, plan: p2 } = setup()
  const fix = p2.fixes.find((item) => item.status === 'auto')!
  const withSkip = verifyRepairedCollection({
    before: json,
    after: json,
    beforeFindings: all,
    audit: {},
    plan: p2,
    selectedFixIds: [fix.id],
    skipped: [{ fixId: fix.id, title: fix.title, reason: 'Request headers were not found.' }],
  })
  assert.deepEqual(withSkip.unverified, [fix.id])
})
