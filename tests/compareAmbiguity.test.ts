import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { compareCollections } from '../src/lib/compare'
import { buildComparisonMarkdown, buildComparisonText } from '../src/lib/compareReport'
import { buildProvenance } from '../src/lib/provenance'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { FAKE } from './fixtures'

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const get = (name: string, url: string, header: string) => ({
  name,
  request: { method: 'GET', url, description: 'd', header: header ? [{ key: 'X-API-Key', value: header }] : [] },
})
const build = (items: unknown[]) => ({
  info: { name: 'Dup', schema: SCHEMA },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] },
  item: items,
})
const input = (collection: Record<string, unknown>) => {
  const parsed = parseCollection(collection)
  return { parsed, findings: runAudit(parsed) }
}
const URL = 'https://api.example.com/items'

test('reordered duplicate requests are not paired by position and cannot inherit another request findings', () => {
  // Two requests share a method and URL. In the older file the first leaks a key; in the newer file the order is swapped and renamed.
  const older = input(build([get('Leaky copy', URL, FAKE.apiKey), get('Clean copy', URL, '')]))
  const newer = input(build([get('Clean copy v2', URL, ''), get('Leaky copy v2', URL, FAKE.apiKey)]))
  const result = compareCollections(older, newer)
  assert.equal(result.ambiguous.length, 1)
  assert.equal(result.ambiguous[0].before.length, 2)
  assert.equal(result.ambiguous[0].after.length, 2)
  assert.equal(result.requests.changed.length, 0, 'nothing was paired')
  assert.equal(result.requests.removed.length, 2)
  assert.equal(result.requests.added.length, 2)
  assert.ok(
    result.findings.added.some((finding) => finding.ruleId === 'HARDCODED_API_KEY'),
    'the leaking request shows as new, not as carried over'
  )
  assert.ok(result.findings.resolved.some((finding) => finding.ruleId === 'HARDCODED_API_KEY'))
})

test('a mapping pairs exactly what the person chose', () => {
  const older = input(build([get('Leaky copy', URL, FAKE.apiKey), get('Clean copy', URL, '')]))
  const newer = input(build([get('Clean copy v2', URL, ''), get('Leaky copy v2', URL, FAKE.apiKey)]))
  const ids = (side: typeof older) => Object.fromEntries(side.parsed.requests.map((request) => [request.name, request.id]))
  const before = ids(older)
  const after = ids(newer)
  const mapped = compareCollections(older, newer, {
    mapping: { [before['Leaky copy']]: after['Leaky copy v2'], [before['Clean copy']]: after['Clean copy v2'] },
  })
  assert.equal(mapped.ambiguous.length, 0)
  assert.ok(mapped.requests.changed.every((change) => change.matchedBy === 'mapping'))
  assert.equal(mapped.findings.added.length, 0, 'the same leak in the same mapped request is not new')
  assert.equal(mapped.findings.resolved.length, 0)
  const half = compareCollections(older, newer, { mapping: { [before['Leaky copy']]: after['Leaky copy v2'] } })
  assert.equal(half.ambiguous.length, 1, 'the unmapped pair is still reported')
  assert.equal(half.ambiguous[0].before.length, 1)
  const wrong = compareCollections(older, newer, { mapping: { [before['Leaky copy']]: 'does-not-exist' } })
  assert.equal(wrong.ambiguous.length, 1, 'a mapping to a missing request pairs nothing')
})

test('a unique method and URL still pairs automatically, and renames keep their findings', () => {
  const older = input(build([get('Fetch items', URL, FAKE.apiKey)]))
  const newer = input(build([get('Fetch all items', URL, FAKE.apiKey)]))
  const result = compareCollections(older, newer)
  assert.equal(result.ambiguous.length, 0)
  assert.equal(result.requests.changed[0].matchedBy, 'url')
  assert.equal(result.findings.added.length, 0)
})

test('policy changes are reported separately from input changes', () => {
  const collection = build([get('Fetch items', URL, FAKE.apiKey)])
  const parsedBefore = parseCollection(collection)
  const parsedAfter = parseCollection(collection)
  const prov = (parsed: ReturnType<typeof parseCollection>, audit: Parameters<typeof runAudit>[1]) =>
    buildProvenance({
      parsed,
      audit: audit ?? {},
      weights: DEFAULT_SCORE_WEIGHTS,
      packs: ['core'],
      sourceText: JSON.stringify(collection),
      appVersion: '1.0.0',
      origin: 'cli',
    })
  const before = { parsed: parsedBefore, findings: runAudit(parsedBefore), provenance: prov(parsedBefore, {}) }
  const after = {
    parsed: parsedAfter,
    findings: runAudit(parsedAfter, { disabledRules: ['HARDCODED_API_KEY'] }),
    provenance: prov(parsedAfter, { disabledRules: ['HARDCODED_API_KEY'] }),
  }
  const result = compareCollections(before, after)
  assert.equal(result.comparability?.policyChanged, true)
  assert.equal(result.comparability?.inputChanged, false)
  assert.match(result.comparability?.notes.join('\n') ?? '', /policy differs/)
  assert.match(result.comparability?.notes.join('\n') ?? '', /file is identical: every difference in findings comes from the policy/)
  assert.ok(result.findings.resolved.length > 0, 'the finding looks resolved, which is why the note matters')
  assert.match(buildComparisonText(result), /Note: The effective policy differs/)
  assert.match(buildComparisonMarkdown(result), /## Comparability/)
  const same = compareCollections(before, { ...before, provenance: prov(parseCollection(collection), {}) })
  assert.deepEqual(same.comparability?.notes, [])
  assert.equal(
    compareCollections({ parsed: parsedBefore, findings: [] }, { parsed: parsedAfter, findings: [] }).comparability,
    null,
    'unknown without provenance'
  )
})
