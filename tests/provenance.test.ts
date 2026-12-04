import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runAuditDetailed } from '../src/lib/auditor'
import { attachEnvironments } from '../src/lib/environment'
import { parseCollection } from '../src/lib/parser'
import { resolvePolicy } from '../src/lib/policy'
import { buildProvenance, canonicalJson, policyDigest, rulesetDigest } from '../src/lib/provenance'
import { buildHtmlReport } from '../src/lib/htmlReport'
import { buildJsonReport, buildMarkdownReport, buildSarifReport } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { validate } from './schema'
import { FAKE, environmentExport, kitchenSinkCollection } from './fixtures'

const schema = JSON.parse(fs.readFileSync(new URL('../docs/schemas/postscope-report.v2.schema.json', import.meta.url), 'utf8'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-prov-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

function scan(layers: Parameters<typeof resolvePolicy>[0], environment?: Record<string, unknown>, appVersion = '1.2.3') {
  const sourceText = JSON.stringify(kitchenSinkCollection(), null, 2)
  let parsed = parseCollection(JSON.parse(sourceText))
  if (environment) parsed = attachEnvironments(parsed, [JSON.stringify(environment)])
  const { policy } = resolvePolicy(layers)
  const result = runAuditDetailed(parsed, policy.audit)
  const provenance = buildProvenance({
    appVersion,
    parsed,
    audit: policy.audit,
    weights: policy.weights,
    packs: result.packs,
    sourceText,
    activeFindings: result.findings.length,
  })
  const ctx = {
    parsed,
    findings: result.findings,
    suppressed: result.suppressed,
    score: calculateScore(parsed, result.findings),
    appVersion,
    provenance,
  }
  return { ctx, provenance, sourceText }
}

test('canonical JSON ignores key order and digests are stable', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }))
  assert.deepEqual(rulesetDigest(), rulesetDigest())
  assert.match(rulesetDigest().digest, /^[0-9a-f]{16}$/)
  assert.equal(policyDigest({}, DEFAULT_SCORE_WEIGHTS), policyDigest({ disabledRules: [] }, DEFAULT_SCORE_WEIGHTS))
  assert.notEqual(policyDigest({}, DEFAULT_SCORE_WEIGHTS), policyDigest({ disabledRules: ['MISSING_AUTH'] }, DEFAULT_SCORE_WEIGHTS))
  assert.notEqual(policyDigest({}, DEFAULT_SCORE_WEIGHTS), policyDigest({}, { ...DEFAULT_SCORE_WEIGHTS, critical: 30 }))
})

test('the same input and policy reproduce the same provenance and findings', () => {
  const a = scan({ project: { disabledRules: ['GET_WITH_BODY'] } })
  const b = scan({ project: { disabledRules: ['GET_WITH_BODY'] } })
  assert.deepEqual(a.provenance, b.provenance)
  assert.deepEqual(
    a.ctx.findings.map((finding) => finding.ruleId),
    b.ctx.findings.map((finding) => finding.ruleId)
  )
  assert.equal(a.provenance.policy.disabledRules, 1)
  assert.ok(a.provenance.packs.includes('core'))
  assert.equal(a.provenance.input.bytes, Buffer.byteLength(a.sourceText))
})

test('scans under different rules or environments are told apart', () => {
  const base = scan({})
  const other = scan({ project: { severityOverrides: { GET_WITH_BODY: 'critical' } } })
  assert.notEqual(base.provenance.policy.digest, other.provenance.policy.digest)
  assert.equal(base.provenance.engine.ruleset.digest, other.provenance.engine.ruleset.digest)
  const staging = scan({}, environmentExport('Staging'))
  assert.equal(staging.provenance.environments[0].name, 'Staging')
  assert.equal(staging.provenance.environments[0].kind, 'environment')
  assert.equal(base.provenance.environments.length, 0)
  const renamed = scan({}, environmentExport('Production'))
  assert.equal(
    renamed.provenance.environments[0].namesDigest,
    staging.provenance.environments[0].namesDigest,
    'same variable names, different environment'
  )
})

test('every report format carries the provenance and none carries an environment value', () => {
  const { ctx, provenance } = scan({}, environmentExport())
  const json = buildJsonReport(ctx)
  assert.deepEqual(validate(schema, JSON.parse(json)), [])
  assert.deepEqual(JSON.parse(json).provenance, provenance)
  const sarif = JSON.parse(buildSarifReport(ctx))
  assert.deepEqual(sarif.runs[0].properties.provenance, provenance)
  assert.match(buildMarkdownReport(ctx), /## Scan provenance[\s\S]*policy|Policy: version 1/)
  assert.match(buildHtmlReport(ctx), /Scan provenance: engine 1\.2\.3/)
  for (const output of [json, JSON.stringify(sarif), buildMarkdownReport(ctx), buildHtmlReport(ctx)]) {
    for (const value of [FAKE.clientSecret, FAKE.githubToken, 'client-12345', 'q8Zr2LmXa9PdW4sT7vBn3KcYe6'])
      assert.ok(!output.includes(value), `${value} is not in the report`)
  }
  assert.ok(!validate(schema, { ...JSON.parse(json), provenance: { ...provenance, secret: 'x' } }).length === false)
  const without = { ...ctx, provenance: undefined }
  assert.deepEqual(validate(schema, JSON.parse(buildJsonReport(without))), [], 'older callers still produce valid reports')
})

test('the command line records the same provenance as the library, and prints a one line summary', () => {
  const { sourceText } = scan({})
  const file = path.join(tmp, 'collection.postman_collection.json')
  fs.writeFileSync(file, sourceText)
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'cli/postscope.ts', file, '--format', 'json', '--fail-on', 'none', '--no-config'],
    {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: { ...process.env, APP_VERSION: '1.2.3' },
    }
  )
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(run.stdout)
  assert.deepEqual(validate(schema, report), [])
  const expected = scan({}, undefined, PACKAGE_VERSION).provenance
  expected.run.origin = /^(1|true|yes)$/i.test(process.env.CI ?? '') ? 'ci' : 'cli'
  assert.deepEqual(report.provenance, expected)
  assert.match(run.stderr, /Scan: engine \d+\.\d+\.\d+, ruleset [0-9a-f]{8}, policy [0-9a-f]{8}, input [0-9a-f]{8}/)
})
