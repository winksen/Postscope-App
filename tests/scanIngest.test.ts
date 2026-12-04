import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { INGEST_SCHEMA, MAX_INGEST_BYTES, validateScanIngest } from '../src/lib/scanIngest'
import { FAKE } from './fixtures'

const fp = (n: number) => n.toString(16).padStart(64, '0')
const valid = () => ({
  schema: INGEST_SCHEMA,
  version: 1,
  project: 'prj_0123456789abcdef',
  run: {
    origin: 'ci',
    repository: 'acme/api',
    ref: 'refs/heads/main',
    commit: 'a'.repeat(40),
    runId: '12345',
    startedAt: '2026-03-10T12:00:00Z',
  },
  collection: { name: 'Billing', sha256: fp(7), bytes: 1200, requests: 14 },
  engine: { version: '0.5.1', rulesetDigest: 'abcdef0123456789' },
  policy: { digest: 'abcdef0123456789', mode: 'governed' },
  score: { total: 82, security: 80, hygiene: 90 },
  analysis: 'complete',
  findings: [{ ruleId: 'HARDCODED_PASSWORD', severity: 'critical', fingerprint: fp(1), requestId: 'req-1', location: 'body' }],
})
const check = (doc: unknown) => validateScanIngest(JSON.stringify(doc))
const problemsOf = (doc: unknown) => {
  const result = check(doc)
  assert.equal(result.ok, false)
  return result.ok ? [] : result.problems
}

test('a well formed document is accepted and normalized', () => {
  const result = check(valid())
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.scan.findings.length, 1)
    assert.equal(result.scan.policy.mode, 'governed')
  }
})

test('size, syntax and version are checked before anything else', () => {
  assert.equal(validateScanIngest('{', 1).ok, false)
  assert.match(
    validateScanIngest('{}', MAX_INGEST_BYTES + 1).ok
      ? ''
      : (validateScanIngest('{}', MAX_INGEST_BYTES + 1) as { problems: string[] }).problems[0],
    /larger than/
  )
  assert.match(problemsOf({ ...valid(), version: 2 })[0], /not supported/)
  assert.match(problemsOf({ ...valid(), schema: 'other' })[0], /schema must be/)
  assert.equal(validateScanIngest('[]').ok, false)
})

test('a full report, a SARIF file or a collection is not an ingestion document', () => {
  for (const doc of [{ reportVersion: 2 }, { runs: [] }, { info: { name: 'x' }, item: [] }])
    assert.match(problemsOf(doc)[0], /not an ingestion document/)
})

test('unknown fields and credential bearing fields are rejected at every level', () => {
  assert.ok(problemsOf({ ...valid(), extra: 1 }).some((p) => /extra is not a known field/.test(p)))
  const withEvidence = valid()
  Object.assign(withEvidence.findings[0], { evidence: ['x'] })
  assert.ok(problemsOf(withEvidence).some((p) => /never carries evidence/.test(p)))
  for (const key of ['preview', 'value', 'password', 'authorization', 'rawJson', 'headers']) {
    const doc = valid()
    Object.assign(doc.run, { [key]: 'x' })
    assert.ok(
      problemsOf(doc).some((p) => p.includes(`run.${key}`)),
      key
    )
  }
  assert.ok(problemsOf(JSON.parse('{"__proto__":{"x":1},"schema":"postscope-scan-ingest","version":1}')).length > 0)
})

test('values that look like credentials or markup are rejected', () => {
  const secret = valid()
  secret.findings[0].location = `body ${FAKE.githubToken}`
  assert.ok(problemsOf(secret).some((p) => /credential/.test(p)))
  const markup = valid()
  markup.collection.name = '<img src=x onerror=alert(1)>'
  assert.ok(problemsOf(markup).some((p) => /not accepted/.test(p)))
  const control = valid()
  control.run.runId = 'a\u0007b'
  assert.ok(problemsOf(control).some((p) => /not accepted/.test(p)))
})

test('identifiers, enums and ranges are enforced', () => {
  const cases: Array<[string, (doc: ReturnType<typeof valid>) => void]> = [
    ['project', (d) => (d.project = 'prj_short')],
    ['commit', (d) => (d.run.commit = 'zz')],
    ['sha256', (d) => (d.collection.sha256 = 'abc')],
    ['score', (d) => (d.score.total = 101)],
    ['analysis', (d) => (d.analysis = 'done')],
    ['mode', (d) => (d.policy.mode = 'strict')],
    ['ruleId', (d) => (d.findings[0].ruleId = 'MADE_UP_RULE')],
    ['severity', (d) => (d.findings[0].severity = 'high')],
    ['fingerprint', (d) => (d.findings[0].fingerprint = 'nothex')],
    ['origin', (d) => (d.run.origin = 'browser')],
  ]
  for (const [name, mutate] of cases) {
    const doc = valid()
    mutate(doc)
    assert.ok(problemsOf(doc).length > 0, name)
  }
  const twice = valid()
  twice.findings.push({ ...twice.findings[0] })
  assert.ok(problemsOf(twice).some((p) => /appears twice/.test(p)))
  const many = valid()
  many.findings = Array.from({ length: 5001 }, (_, i) => ({
    ruleId: 'HARDCODED_PASSWORD',
    severity: 'critical',
    fingerprint: fp(i + 1),
    requestId: 'r',
    location: 'l',
  }))
  assert.ok(problemsOf(many).some((p) => /at most 5000/.test(p)))
})

test('the published JSON schema agrees with the validator on its constants', () => {
  const schema = JSON.parse(fs.readFileSync('docs/schemas/postscope-ingest.v1.schema.json', 'utf8'))
  assert.equal(schema.properties.schema.const, INGEST_SCHEMA)
  assert.equal(schema.properties.findings.maxItems, 5000)
  assert.equal(schema.additionalProperties, false)
})
