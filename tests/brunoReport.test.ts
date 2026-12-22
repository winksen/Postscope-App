import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeInput } from '../src/lib/analyzeCollection'
import { brunoReportLocations, brunoSourceText } from '../src/lib/brunoReport'
import { buildReport } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'
import type { LoadedInput } from '../src/lib/loadedInput'
import { readBrunoDirectory } from '../server/brunoReader'

const files = () => readBrunoDirectory('tests/fixtures/corpus/bruno').files
const bruno = (): LoadedInput => ({ format: 'bruno', name: 'Corpus', files: files() })
const GENERATED = new Date('2026-12-22T00:00:00.000Z')

interface SarifResult {
  ruleId: string
  locations: { physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number; startColumn?: number } } }[]
}

test('bruno source text leaves environments out and ignores file order', () => {
  const base = files()
  const text = brunoSourceText(base)
  assert.equal(brunoSourceText([...base].reverse()), text)
  assert.equal(brunoSourceText([...base, { path: 'environments/prod.bru', text: 'vars {\n  token: x\n}\n' }]), text)
  assert.notEqual(brunoSourceText(base.map((file) => ({ ...file, text: `${file.text}\n` }))), text)
})

test('bruno SARIF results point at the .bru file and line', async () => {
  const input = bruno()
  if (input.format !== 'bruno') return
  const result = await analyzeInput(input)
  const sarif = JSON.parse(
    buildReport('sarif', {
      parsed: result.parsed,
      findings: result.findings,
      score: calculateScore(result.parsed, result.findings),
      generatedAt: GENERATED,
      sourceName: 'bruno.json',
      sourceLocations: brunoReportLocations(input.files, result.parsed, result.findings),
    })
  ) as { runs: { results: SarifResult[] }[] }
  const results = sarif.runs[0].results
  const bearer = results.find((entry) => entry.ruleId === 'HARDCODED_AUTH_CREDENTIAL')
  assert.deepEqual(bearer?.locations[0].physicalLocation, { artifactLocation: { uri: 'billing/charge.bru' }, region: { startLine: 17 } })
  for (const entry of results) {
    const physical = entry.locations[0].physicalLocation
    if (physical.region) assert.match(physical.artifactLocation.uri, /\.bru$/)
    else assert.equal(physical.artifactLocation.uri, 'bruno.json')
  }
})

test('a report without source locations is unchanged', async () => {
  const input = bruno()
  const result = await analyzeInput(input)
  const ctx = {
    parsed: result.parsed,
    findings: result.findings,
    score: calculateScore(result.parsed, result.findings),
    generatedAt: GENERATED,
  }
  for (const format of ['json', 'sarif', 'markdown', 'html'] as const) {
    assert.equal(buildReport(format, { ...ctx, sourceLocations: undefined }), buildReport(format, ctx), format)
  }
})
