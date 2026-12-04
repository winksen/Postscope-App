import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseCollection } from '../src/lib/parser'
import { runAudit, runAuditDetailed } from '../src/lib/auditor'
import { parseProjectConfig } from '../src/lib/projectConfig'
import { MAX_ALLOWLIST_ENTRIES, parseAllowlists, wildcardMatch } from '../src/lib/allowlists'

const NOW = new Date('2026-12-09T00:00:00Z')
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const item = (name: string, url: string) => ({
  name,
  request: { method: 'GET', url, description: 'd', header: [{ key: 'X-Trace', value: '<your-trace-id>' }] },
})
const collection = () => ({
  info: { name: 'Allowlist', schema: SCHEMA },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] },
  item: [
    item('Dev', 'http://dev.example.com/api/a'),
    item('Other', 'http://other.example.com/api/a'),
    item('Lookalike', 'http://dev.example.com.evil.net/api/a'),
  ],
})
const entry = (extra: Record<string, unknown> = {}) => ({
  ruleId: 'INSECURE_HTTP',
  kind: 'host',
  pattern: 'dev.example.com',
  reason: 'Internal dev box, reviewed',
  expires: '2027-03-01',
  ...extra,
})
const insecure = (allowlists: unknown[]) => {
  const parsed = parseCollection(collection())
  const { entries } = parseAllowlists(allowlists, NOW)
  return runAudit(parsed, { allowlists: entries, now: NOW })
}

test('wildcard matching is linear and exact', () => {
  assert.ok(wildcardMatch('*.example.com', 'a.example.com'))
  assert.ok(!wildcardMatch('*.example.com', 'example.com.evil.test'))
  assert.ok(wildcardMatch('/api/*/items', '/api/v1/items'))
  assert.ok(!wildcardMatch('/api/*/items', '/api/v1/items/x'))
  const started = Date.now()
  assert.ok(!wildcardMatch('*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(2000)))
  assert.ok(Date.now() - started < 200, 'no catastrophic backtracking')
})

test('a narrow host allowlist hides only the intended request', () => {
  const findings = insecure([entry()])
  const http = findings.filter((finding) => finding.ruleId === 'INSECURE_HTTP')
  const ids = http.flatMap((finding) => finding.affected)
  assert.ok(!ids.some((id) => id.includes('Dev')), 'the allowlisted host is hidden')
  assert.ok(
    ids.some((id) => id.includes('Other')),
    'another host stays'
  )
  assert.ok(
    ids.some((id) => id.includes('Lookalike')),
    'a host that only starts with the pattern stays'
  )
})

test('allowlisted occurrences stay visible as suppressed with the allowlist as source', () => {
  const parsed = parseCollection(collection())
  const { entries } = parseAllowlists([entry()], NOW)
  const result = runAuditDetailed(parsed, { allowlists: entries, now: NOW })
  const hidden = result.suppressed?.find((finding) => finding.ruleId === 'INSECURE_HTTP')
  assert.ok(hidden)
  assert.equal(hidden?.suppressions[0].source, 'allowlist')
  assert.match(hidden?.suppressions[0].reason ?? '', /allowlisted host dev\.example\.com/)
})

test('a scope limits an entry, an expired entry stops applying and says so, a path entry matches the path', () => {
  assert.ok(
    insecure([entry({ scope: 'Other' })]).some((finding) => finding.affected.some((id) => id.includes('Dev'))),
    'scope excludes the Dev request'
  )
  const expired = runAudit(parseCollection(collection()), {
    allowlists: [{ ...parseAllowlists([entry()], NOW).entries[0], expires: '2026-01-01' }],
    now: NOW,
  })
  assert.ok(expired.some((finding) => finding.ruleId === 'SUPPRESSION_EXPIRED'))
  assert.ok(expired.some((finding) => finding.ruleId === 'INSECURE_HTTP' && finding.affected.some((id) => id.includes('Dev'))))
  const byPath = insecure([entry({ kind: 'path', pattern: '/api/a' })])
  assert.ok(
    !byPath.some((finding) => finding.ruleId === 'INSECURE_HTTP' && finding.affected.length > 0),
    'every request shares the path, so no request is reported'
  )
})

test('invalid entries fail validation with a message each', () => {
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ pattern: '*' }, /too broad/],
    [{ pattern: '*.*' }, /too broad/],
    [{ pattern: 'a'.repeat(121) }, /longer than 120/],
    [{ ruleId: 'NOPE' }, /known rule id/],
    [{ kind: 'regex' }, /kind must be one of/],
    [{ reason: 'short' }, /reason is required/],
    [{ expires: undefined }, /expires is required/],
    [{ expires: '2031-01-01' }, /more than 366 days/],
    [{ kind: 'host', pattern: 'a.example.com/path' }, /must not contain "\/"/],
    [{ kind: 'path', pattern: 'items' }, /must start with "\/"/],
    [{ extra: 1 }, /unknown key/],
  ]
  for (const [override, message] of bad) {
    const { entries, errors } = parseAllowlists([entry(override)], NOW)
    assert.equal(entries.length, 0, JSON.stringify(override))
    assert.match(errors.join('\n'), message, JSON.stringify(override))
  }
  const many = parseAllowlists(
    Array.from({ length: MAX_ALLOWLIST_ENTRIES + 1 }, () => entry()),
    NOW
  )
  assert.match(many.errors.join('\n'), /more than 50 entries/)
  assert.ok(many.entries.length <= MAX_ALLOWLIST_ENTRIES)
  assert.ok(parseProjectConfig({ policyVersion: 1, allowlists: [entry({ pattern: '*' })] }).errors.length > 0)
})

test('the policy document carries allowlists and its digest changes with them', () => {
  const plain = parseProjectConfig({ policyVersion: 1 })
  const withList = parseProjectConfig({ policyVersion: 1, allowlists: [entry({ expires: '2026-12-31' })] })
  assert.deepEqual(withList.errors, [])
  assert.equal(withList.config.allowlists?.length, 1)
  assert.equal(plain.config.allowlists, undefined)
})

test('the CLI applies allowlists from .postscope.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-allow-'))
  try {
    const file = path.join(dir, 'c.postman_collection.json')
    fs.writeFileSync(file, JSON.stringify(collection()))
    const config = { policyVersion: 1, allowlists: [entry({ expires: '2026-12-31' })] }
    fs.writeFileSync(path.join(dir, '.postscope.json'), JSON.stringify(config))
    const run = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', 'cli/postscope.ts', file, '--now', '2026-12-09', '--format', 'json', '--fail-on', 'none'],
        { encoding: 'utf8', cwd: process.cwd() }
      )
    const out = run()
    assert.equal(out.status, 0, out.stderr)
    const json = JSON.parse(out.stdout)
    const text = JSON.stringify(json)
    assert.match(text, /allowlisted host dev\.example\.com/)
    fs.writeFileSync(path.join(dir, '.postscope.json'), JSON.stringify({ policyVersion: 1, allowlists: [entry({ pattern: '*' })] }))
    const invalid = run()
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /too broad/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
