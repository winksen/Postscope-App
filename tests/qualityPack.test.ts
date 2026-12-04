import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { RULE_LIST, RULES } from '../src/lib/rules'
import { resolveEnabledPacks } from '../src/lib/rulePacks'
import { explainRule } from '../src/lib/ruleExplanations'
import { parseProjectConfig } from '../src/lib/projectConfig'

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const auth = { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] }
const example = (code: number) => ({ name: `${code}`, code, status: 'x', body: '{}' })
const req = (
  name: string,
  method: string,
  url: string,
  extra: Record<string, unknown> = {},
  saved?: unknown[],
  description = 'Describes what this request does.'
) => ({
  name,
  request: { method, url, description, header: [], ...extra },
  ...(saved ? { response: saved } : {}),
})
const build = (item: unknown[], variable: unknown[] = []) => ({ info: { name: 'Quality', schema: SCHEMA }, auth, variable, item })
const quality = (collection: Record<string, unknown>) =>
  runAudit(parseCollection(collection), { rulePacks: { enabled: ['quality'] } }).filter((finding) => finding.ruleId.startsWith('QUALITY_'))
const ids = (findings: Array<{ ruleId: string }>) => [...new Set(findings.map((finding) => finding.ruleId))].sort()

test('the pack is off under auto, even when identity signals exist, and on only when switched on', () => {
  assert.ok(!resolveEnabledPacks(undefined, true).has('quality'))
  assert.ok(!resolveEnabledPacks(undefined, false).has('quality'))
  assert.ok(resolveEnabledPacks({ enabled: ['quality'] }, false).has('quality'))
  assert.ok(resolveEnabledPacks(undefined, true).has('iam-am'))
  const collection = build([req('Users', 'GET', 'https://api.example.com/users')])
  assert.deepEqual(
    ids(runAudit(parseCollection(collection))).filter((id) => id.startsWith('QUALITY_')),
    []
  )
  assert.deepEqual(parseProjectConfig({ policyVersion: 1, rulePacks: { enabled: ['quality'] } }).errors, [])
})

test('positive fixtures: each optional convention is reported when it is missing', () => {
  const findings = quality(
    build([
      req('List users', 'GET', 'https://api.example.com/users', {}, [example(200)]),
      req('Create user', 'POST', 'https://api.example.com/users', {}, [example(201)]),
      req('Short', 'GET', 'https://api.example.com/users/1', {}, [example(200)], 'Gets.'),
    ])
  )
  assert.deepEqual(ids(findings), [
    'QUALITY_NO_ERROR_EXAMPLE',
    'QUALITY_NO_IDEMPOTENCY_EXAMPLE',
    'QUALITY_NO_PAGINATION_EXAMPLE',
    'QUALITY_NO_VERSION_METADATA',
    'QUALITY_THIN_DESCRIPTION',
  ])
  assert.ok(findings.every((finding) => finding.severity === 'info'))
})

test('negative fixtures: documented conventions and non-applicable requests stay quiet', () => {
  const findings = quality(
    build(
      [
        req('List users', 'GET', 'https://api.example.com/v2/users?limit=20&cursor=abc', {}, [example(200), example(404)]),
        req('Create user', 'POST', 'https://api.example.com/v2/users', { header: [{ key: 'Idempotency-Key', value: '{{key}}' }] }, [
          example(201),
          example(400),
        ]),
        req('Get token', 'POST', 'https://api.example.com/v2/oauth/token', {}, [example(200), example(401)]),
        req('Search', 'POST', 'https://api.example.com/v2/search', {}, [example(200), example(400)]),
        req('Health', 'GET', 'https://api.example.com/v2/health', {}, [example(200), example(503)]),
      ],
      [{ key: 'apiVersion', value: 'v2' }]
    )
  )
  assert.deepEqual(ids(findings), [])
})

test('examples are only expected when the collection documents examples at all', () => {
  const plain = quality(build([req('List users', 'GET', 'https://api.example.com/v1/users?limit=5')]))
  assert.ok(!ids(plain).includes('QUALITY_NO_ERROR_EXAMPLE'), 'a collection with no saved responses is not asked for error examples')
})

test('wording describes the export, never the running service, and these are optional conventions not security failures', () => {
  for (const rule of RULE_LIST.filter((definition) => definition.pack === 'quality')) {
    assert.equal(rule.severity, 'info')
    assert.equal(rule.category, 'hygiene')
    assert.doesNotMatch(
      `${rule.title} ${rule.description}`,
      /\b(is missing|lacks|does not support|is not supported|vulnerable|insecure)\b/i,
      rule.id
    )
    const explanation = explainRule(rule.id)
    if (rule.id !== 'QUALITY_THIN_DESCRIPTION') {
      assert.equal(explanation.basis, 'absence', rule.id)
      assert.equal(explanation.confidence, 'low', rule.id)
    }
    assert.equal(RULES[rule.id].pack, 'quality')
  }
  assert.match(RULES.QUALITY_NO_ERROR_EXAMPLE.description, /says nothing about how the service handles errors/)
  assert.match(RULES.QUALITY_NO_IDEMPOTENCY_EXAMPLE.description, /not something an export can show/)
})

test('a quality finding never hides or replaces a security finding', () => {
  const collection = build([
    req('Leaky', 'POST', 'http://api.example.com/users', { header: [{ key: 'X-API-Key', value: 'k3y-1234567890abcdef' }] }),
  ])
  const all = ids(runAudit(parseCollection(collection), { rulePacks: { enabled: ['quality'] } }))
  assert.ok(all.includes('HARDCODED_API_KEY'))
  assert.ok(all.includes('INSECURE_HTTP'))
  assert.ok(all.includes('QUALITY_NO_IDEMPOTENCY_EXAMPLE'))
})
