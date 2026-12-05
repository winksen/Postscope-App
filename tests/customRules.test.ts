import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { CUSTOM_RULE_LIMITS, EVALUATION_LIMITS, checkPattern, evaluateCustomRules, parseCustomRules } from '../src/lib/customRules'
import { parseProjectConfig } from '../src/lib/projectConfig'

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const request = (name: string, method: string, url: string, header: Array<{ key: string; value: string }> = []) => ({
  name,
  request: { method, url, header, description: `Describes ${name} in some detail.` },
})
const collection = parseCollection({
  info: { name: 'Team API', schema: SCHEMA },
  variable: [{ key: 'apiVersion', value: 'v2' }],
  item: [
    {
      name: 'Billing',
      item: [request('List invoices', 'GET', 'https://api.example.com/v2/invoices?limit=10', [{ key: 'X-Team', value: 'billing' }])],
    },
    {
      name: 'Users',
      item: [
        request('Create user', 'POST', 'https://api.example.com/v1/users'),
        request('Delete user', 'DELETE', 'https://api.example.com/v2/users/1', [{ key: 'X-Team', value: 'users' }]),
      ],
    },
  ],
})

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'CUSTOM_TEAM_HEADER',
  title: 'Team header is required',
  description: 'Every request names its owning team.',
  recommendation: 'Add the X-Team header.',
  severity: 'warning',
  action: 'report',
  check: { selector: 'request.header', name: 'X-Team', op: 'present' },
  ...over,
})
const accepted = (...rules: unknown[]) => {
  const result = parseCustomRules({ version: 1, rules })
  assert.ok(result.ok, JSON.stringify(result))
  return result.ok ? result.set.rules : []
}
const errorsOf = (...rules: unknown[]) => {
  const result = parseCustomRules({ version: 1, rules })
  assert.equal(result.ok, false)
  return result.ok ? '' : result.errors.join('\n')
}

test('a valid rule is accepted and defaults are filled in; an array is taken as version 1', () => {
  const [parsed] = accepted(rule())
  assert.equal(parsed.enabled, true)
  assert.equal(parsed.action, 'report')
  assert.equal(parseCustomRules([rule()]).ok, true)
  assert.equal(parseCustomRules({ version: 1, rules: [] }).ok, true)
})

test('the document is closed: unknown keys, versions and shapes are refused', () => {
  assert.equal(parseCustomRules(null).ok, false)
  assert.equal(parseCustomRules({ version: 2, rules: [] }).ok, false)
  assert.equal(parseCustomRules({ version: 1, rules: {} }).ok, false)
  assert.match(errorsOf({ ...rule(), script: 'x' }), /unknown key "script"/)
  assert.match(errorsOf({ ...rule(), check: { selector: 'request.name', op: 'present', run: 'x' } }), /unknown key "run"/)
  assert.match(errorsOf({ ...rule(), where: { eval: 1 } }), /unknown key "eval"/)
  assert.match(String((parseCustomRules({ version: 1, rules: [], extra: 1 }) as { errors: string[] }).errors), /unknown key "extra"/)
  const polluted = JSON.parse('{"version":1,"rules":[{"__proto__":{"x":1},"id":"CUSTOM_X_Y"}]}')
  assert.equal(parseCustomRules(polluted).ok, false)
  assert.equal(({} as Record<string, unknown>).x, undefined)
  assert.equal(
    parseCustomRules({ version: 1, rules: Array.from({ length: CUSTOM_RULE_LIMITS.rules + 1 }, (_, i) => rule({ id: `CUSTOM_R_${i}A` })) })
      .ok,
    false
  )
})

test('invalid selectors are rejected, including paths, code and anything that reaches outside the collection', () => {
  for (const selector of [
    'request.headers',
    'file',
    'fs.readFile',
    'process.env',
    'request.script',
    '$.item[0]',
    'request.name; fetch(1)',
    '../etc/passwd',
    'http://169.254.169.254/',
    '',
    7,
    null,
  ]) {
    assert.match(errorsOf(rule({ check: { selector, op: 'present' } })), /selector is not a known selector/, String(selector))
  }
  assert.match(errorsOf(rule({ check: { selector: 'request.header', op: 'present' } })), /name is required/)
  assert.match(errorsOf(rule({ check: { selector: 'request.header', name: 'X Bad;Name', op: 'present' } })), /name is required/)
  assert.match(errorsOf(rule({ check: { selector: 'request.name', name: 'x', op: 'present' } })), /only for header/)
})

test('unknown rule actions and operations are rejected; report is the only action', () => {
  for (const action of ['run', 'fetch', 'exec', 'webhook', 'fix', 'delete', '', undefined, 1])
    assert.match(errorsOf(rule({ action: action as never })), /action must be "report"/, String(action))
  assert.match(errorsOf(rule({ check: { selector: 'request.name', op: 'eval' } })), /not a known operation/)
  assert.match(errorsOf(rule({ check: { selector: 'request.name', op: 'equals' } })), /value must be a string/)
  assert.match(errorsOf(rule({ check: { selector: 'request.name', op: 'present', value: 'x' } })), /not used/)
  assert.match(errorsOf(rule({ check: { selector: 'request.name', op: 'oneOf', value: [] } })), /list of 1 to/)
  assert.match(errorsOf(rule({ check: { selector: 'request.name', op: 'minLength', value: -1 } })), /whole number/)
  assert.match(errorsOf(rule({ id: 'lowercase' })), /CUSTOM_NAME/)
  assert.match(errorsOf(rule({ id: 'HARDCODED_PASSWORD' })), /CUSTOM_NAME/, 'a custom rule cannot take over a built-in id')
  assert.match(errorsOf(rule(), rule()), /used twice/)
  assert.match(errorsOf(rule({ severity: 'high' as never })), /severity must be/)
  assert.match(errorsOf(rule({ where: { methods: ['TRACE2'] } })), /HTTP methods/)
})

test('unsafe patterns are refused before they can ever run', () => {
  const unsafe = [
    '(a+)+$',
    '(a|aa)+',
    '(.*)*',
    '(a*)*b',
    '(\\w+\\s?)*$',
    '(?=x)y',
    '(?<n>x)',
    '(?i)x',
    '(a)\\1',
    '(?:a+){2,}',
    'a{1000}',
    '.*.*.*.*',
    '[a-z]+[a-z]+[a-z]+[a-z]+',
    '(',
    '[abc',
    'a\\',
    '',
    'x'.repeat(201),
    'a\u0000b',
  ]
  for (const pattern of unsafe) assert.notEqual(checkPattern(pattern), undefined, JSON.stringify(pattern.slice(0, 20)))
  for (const pattern of unsafe.filter((p) => p.length < 50 && p.length > 0))
    assert.equal(
      parseCustomRules({ version: 1, rules: [rule({ check: { selector: 'request.url', op: 'matches', value: pattern } })] }).ok,
      false
    )
  for (const pattern of [
    '^https://',
    '^/v\\d+/',
    '(?:get|post)',
    '^[a-z]+-[a-z]+$',
    '(a|b)?c',
    '\\.internal$',
    '^.{1,40}$',
    '[\\w-]+\\.example\\.com',
  ])
    assert.equal(checkPattern(pattern), undefined, pattern)
})

test('text fields are bounded and free of control characters', () => {
  assert.match(errorsOf(rule({ title: '' })), /title must be a non-empty/)
  assert.match(errorsOf(rule({ description: 'x'.repeat(401) })), /longer than 400/)
  assert.match(errorsOf(rule({ recommendation: 'bad\u0007bell' })), /control characters/)
})

test('rules evaluate against a collection, filtered by method and folder, and report locations only', () => {
  const rules = accepted(
    rule(),
    rule({ id: 'CUSTOM_NO_V1', title: 'No v1 paths', check: { selector: 'request.path', op: 'notMatches', value: '^/v1/' } }),
    rule({
      id: 'CUSTOM_USERS_NO_DELETE',
      title: 'Deleting is not allowed',
      check: { selector: 'request.method', op: 'notEquals', value: 'DELETE' },
      where: { folder: 'Users' },
    }),
    rule({
      id: 'CUSTOM_WRITES_TEAM',
      title: 'Writes need a team',
      check: { selector: 'request.header', name: 'x-team', op: 'present' },
      where: { methods: ['post', 'delete'] },
    }),
    rule({ id: 'CUSTOM_COLLECTION_NAME', title: 'Name', check: { selector: 'collection.name', op: 'matches', value: '^Team ' } }),
    rule({
      id: 'CUSTOM_VERSION_VAR',
      title: 'Version variable',
      check: { selector: 'collection.variable', name: 'apiVersion', op: 'oneOf', value: ['v1'] },
    }),
    rule({ id: 'CUSTOM_DISABLED', title: 'Off', enabled: false, check: { selector: 'request.name', op: 'absent' } })
  )
  const { findings, truncated } = evaluateCustomRules(collection, rules)
  assert.equal(truncated, false)
  const by = Object.fromEntries(findings.map((f) => [f.ruleId, f]))
  const nameOf = (id: string) => collection.requests.find((r) => r.id === id)?.name
  assert.deepEqual(by.CUSTOM_TEAM_HEADER.affected.map(nameOf), ['Create user'])
  assert.deepEqual(by.CUSTOM_NO_V1.affected.map(nameOf), ['Create user'])
  assert.deepEqual(by.CUSTOM_USERS_NO_DELETE.affected.map(nameOf), ['Delete user'])
  assert.deepEqual(by.CUSTOM_WRITES_TEAM.affected.map(nameOf), ['Create user'])
  assert.equal(by.CUSTOM_COLLECTION_NAME, undefined, 'the collection name matches')
  assert.deepEqual(by.CUSTOM_VERSION_VAR.affected, [], 'a collection level finding names no request')
  assert.equal(by.CUSTOM_VERSION_VAR.evidence[0].location, 'collection.variable apiVersion oneOf')
  assert.equal(by.CUSTOM_DISABLED, undefined)
  assert.ok(!JSON.stringify(findings).includes('billing'), 'values are not copied into findings')
  assert.ok(!JSON.stringify(findings).includes('api.example.com'))
})

test('operations: equality is case-insensitive, length checks and lists work, and a missing value fails a present-style check', () => {
  const run = (check: unknown, where?: unknown) =>
    evaluateCustomRules(collection, accepted(rule({ check, ...(where ? { where } : {}) } as never))).findings[0]?.affected.length ?? 0
  assert.equal(run({ selector: 'request.method', op: 'equals', value: 'get' }), 2)
  assert.equal(run({ selector: 'request.method', op: 'noneOf', value: ['post', 'DELETE'] }), 2)
  assert.equal(run({ selector: 'request.name', op: 'minLength', value: 12 }), 2)
  assert.equal(run({ selector: 'request.name', op: 'maxLength', value: 12 }), 1)
  assert.equal(run({ selector: 'request.query', name: 'LIMIT', op: 'present' }), 2)
  assert.equal(run({ selector: 'request.host', op: 'equals', value: 'api.example.com' }), 0)
  assert.equal(run({ selector: 'request.auth', op: 'present' }), 0)
  assert.equal(run({ selector: 'request.body', op: 'absent' }), 0)
  assert.equal(run({ selector: 'request.description', op: 'matches', value: 'in some detail' }), 0)
})

test('a pathological input cannot hang the evaluator: values are clipped and the step budget holds', () => {
  const big = 'a'.repeat(200_000) + '!'
  const heavy = parseCollection({ info: { name: 'Big', schema: SCHEMA }, item: [request('a', 'GET', `https://example.com/${big}`)] })
  const rules = accepted(rule({ check: { selector: 'request.url', op: 'matches', value: '^(?:a|b)?[a-z]+!$' } }))
  const started = Date.now()
  const { findings } = evaluateCustomRules(heavy, rules)
  assert.ok(Date.now() - started < 1000)
  assert.equal(findings.length, 1, 'only the first characters were looked at, so the pattern did not see the end')
  const many = parseCollection({
    info: { name: 'Many', schema: SCHEMA },
    item: Array.from({ length: 500 }, (_, i) => request(`r${i}`, 'GET', `https://example.com/${i}`)),
  })
  const limited = evaluateCustomRules(many, accepted(rule({ check: { selector: 'request.name', op: 'absent' } })))
  assert.equal(limited.findings[0].affected.length, EVALUATION_LIMITS.findingsPerRule)
  assert.equal(limited.truncated, true)
})

test('a custom rule cannot read files or reach the network: the vocabulary has no such selector or action, and the module imports nothing that does', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../src/lib/customRules.ts', import.meta.url), 'utf8')
  assert.ok(
    !/\b(?:eval|Function\(|require\(|import\(|node:|fetch\(|XMLHttpRequest|WebSocket|child_process)\b/.test(
      source.replace(/^\s*\/?\*.*$/gm, '')
    ),
    'no code execution, file or network access in the evaluator'
  )
  assert.deepEqual(
    (await import('../src/lib/customRules')).SELECTOR_KINDS.filter((kind) => !/^(request|collection)\./.test(kind)),
    []
  )
})

test('the project config accepts custom rules whole or not at all', () => {
  const good = parseProjectConfig({ policyVersion: 1, customRules: { version: 1, rules: [rule()] } })
  assert.deepEqual(good.errors, [])
  assert.equal(good.config.customRules?.rules.length, 1)
  const bad = parseProjectConfig({
    policyVersion: 1,
    customRules: { version: 1, rules: [rule(), rule({ id: 'CUSTOM_OTHER', action: 'run' as never })] },
  })
  assert.match(bad.errors.join('\n'), /customRules: rules\[1\]\.action/)
  assert.equal(bad.config.customRules, undefined, 'none of the set is used')
})
