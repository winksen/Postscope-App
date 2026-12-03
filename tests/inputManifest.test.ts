import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runAuditDetailed } from '../src/lib/auditor'
import { attachEnvironments } from '../src/lib/environment'
import { buildInputManifest, manifestLines, parseManifestFile, selectEnvironment } from '../src/lib/inputManifest'
import { parseCollection } from '../src/lib/parser'
import { buildProvenance, gateRefusal } from '../src/lib/provenance'
import { buildMarkdownReport } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { FAKE, environmentExport, kitchenSinkCollection } from './fixtures'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-manifest-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const sourceText = JSON.stringify(kitchenSinkCollection(), null, 2)
const staging = JSON.stringify(environmentExport('Staging'))
const prod = JSON.stringify(environmentExport('Production', 'https://api.example.com'))

function attached(texts: string[], requested?: string) {
  let parsed = attachEnvironments(parseCollection(JSON.parse(sourceText)), texts)
  if (requested !== undefined) parsed = selectEnvironment(parsed, requested).parsed
  return parsed
}

test('the manifest lists ordered inputs with hashes and never values', () => {
  const manifest = buildInputManifest({ parsed: attached([staging, prod]), sourceText, environmentTexts: [staging, prod] })
  assert.deepEqual(
    manifest.inputs.map((item) => item.role),
    ['collection', 'environment', 'environment']
  )
  assert.equal(manifest.inputs.length, 3)
  assert.equal(manifest.selection.how, 'default')
  assert.equal(manifest.selection.active, 'Staging')
  const text = JSON.stringify(manifest)
  for (const secret of [FAKE.clientSecret, FAKE.githubToken, 'client-12345']) assert.ok(!text.includes(secret))
})

test('a requested environment is applied by name and an unknown name applies none', () => {
  const found = buildInputManifest({
    parsed: attached([staging, prod], 'production'),
    sourceText,
    environmentTexts: [staging, prod],
    requested: 'production',
  })
  assert.equal(found.selection.active, 'Production')
  assert.equal(found.selection.how, 'requested')
  assert.deepEqual(found.unresolved, [])

  const missing = buildInputManifest({
    parsed: attached([staging, prod], 'QA'),
    sourceText,
    environmentTexts: [staging, prod],
    requested: 'QA',
  })
  assert.equal(missing.selection.active, undefined)
  assert.equal(missing.selection.how, 'unresolved')
  assert.equal(missing.unresolved.length, 1)
  assert.ok(manifestLines(missing).some((line) => line.startsWith('unresolved:')))
})

test('the manifest digest ignores labels but changes with the selection or the content', () => {
  const a = buildInputManifest({ parsed: attached([staging, prod]), sourceText, environmentTexts: [staging, prod] })
  const b = buildInputManifest({
    parsed: attached([staging, prod]),
    sourceText,
    environmentTexts: [staging, prod],
    collectionName: 'renamed.json',
  })
  const c = buildInputManifest({
    parsed: attached([staging, prod], 'Production'),
    sourceText,
    environmentTexts: [staging, prod],
    requested: 'Production',
  })
  const d = buildInputManifest({ parsed: attached([prod, staging]), sourceText, environmentTexts: [prod, staging] })
  assert.equal(a.digest, b.digest)
  assert.notEqual(a.digest, c.digest)
  assert.notEqual(a.digest, d.digest)
})

test('an unresolved input is disclosed in the report and blocks a gate', () => {
  const parsed = attached([staging], 'QA')
  const result = runAuditDetailed(parsed, {})
  const provenance = buildProvenance({
    appVersion: '1.0.0',
    parsed,
    audit: {},
    weights: DEFAULT_SCORE_WEIGHTS,
    packs: result.packs,
    sourceText,
    environmentTexts: [staging],
    requestedEnvironment: 'QA',
    policyMode: 'governed',
    origin: 'ci',
  })
  assert.match(gateRefusal(provenance) ?? '', /unresolved/)
  const markdown = buildMarkdownReport({
    parsed,
    findings: result.findings,
    score: calculateScore(parsed, result.findings),
    appVersion: '1.0.0',
    provenance,
  })
  assert.match(markdown, /unresolved: environment "QA" was requested/)
})

test('manifest files are validated', () => {
  const parsed = parseManifestFile(
    JSON.stringify({
      collection: 'a.json',
      environments: ['e.json', { file: 'f.json', sha256: 'a'.repeat(64) }],
      globals: ['g.json'],
      activeEnvironment: 'Staging',
    })
  )
  assert.equal(parsed.environments.length, 3)
  assert.equal(parsed.environments[2].globals, true)
  assert.throws(() => parseManifestFile('{'), /not valid JSON/)
  assert.throws(() => parseManifestFile(JSON.stringify({ environments: [{ file: 'x', sha256: 'zz' }] })), /sha256/)
  assert.throws(() => parseManifestFile(JSON.stringify({ environments: 4 })), /list/)
})

function cli(args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', 'cli/postscope.ts', ...args, '--format', 'json', '--fail-on', 'none', '--no-config'],
    {
      encoding: 'utf8',
      cwd: process.cwd(),
    }
  )
}

test('the command line and the library agree on the same manifest, and never pick another environment', () => {
  const collection = path.join(tmp, 'c.postman_collection.json')
  const e1 = path.join(tmp, 'staging.postman_environment.json')
  const e2 = path.join(tmp, 'prod.postman_environment.json')
  fs.writeFileSync(collection, sourceText)
  fs.writeFileSync(e1, staging)
  fs.writeFileSync(e2, prod)
  const manifestFile = path.join(tmp, 'postscope.manifest.json')
  fs.writeFileSync(
    manifestFile,
    JSON.stringify({
      collection: 'c.postman_collection.json',
      environments: ['staging.postman_environment.json', 'prod.postman_environment.json'],
      activeEnvironment: 'Production',
    })
  )

  const run = cli(['--manifest', manifestFile])
  assert.equal(run.status, 0, run.stderr)
  const cliManifest = JSON.parse(run.stdout).provenance.manifest
  const library = buildInputManifest({
    parsed: attached([staging, prod], 'Production'),
    sourceText,
    environmentTexts: [staging, prod],
    requested: 'Production',
  })
  assert.equal(cliManifest.digest, library.digest)
  assert.equal(cliManifest.selection.active, 'Production')

  const unknown = cli([collection, '-e', e1, '-e', e2, '--use-environment', 'QA'])
  assert.equal(unknown.status, 0, unknown.stderr)
  const report = JSON.parse(unknown.stdout)
  assert.equal(report.provenance.manifest.selection.active, undefined)
  assert.equal(report.provenance.manifest.selection.how, 'unresolved')
  assert.match(unknown.stderr, /Unresolved input: environment "QA"/)
})

test('a missing or changed pinned input exits 2', () => {
  const collection = path.join(tmp, 'p.postman_collection.json')
  fs.writeFileSync(collection, sourceText)
  const missing = path.join(tmp, 'm1.json')
  fs.writeFileSync(missing, JSON.stringify({ collection: 'p.postman_collection.json', environments: ['nope.postman_environment.json'] }))
  assert.equal(cli(['--manifest', missing]).status, 2)
  const pinned = path.join(tmp, 'm2.json')
  fs.writeFileSync(pinned, JSON.stringify({ collection: { file: 'p.postman_collection.json', sha256: 'b'.repeat(64) } }))
  const run = cli(['--manifest', pinned])
  assert.equal(run.status, 2)
  assert.match(run.stderr, /sha256 does not match/)
})
