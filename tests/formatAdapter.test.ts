import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CAPABILITIES,
  adapterGaps,
  detectAdapters,
  listAdapters,
  postmanAdapter,
  registerAdapter,
  unsupportedCapabilities,
  type AdapterInfo,
  type FormatAdapter,
} from '../src/lib/formatAdapter'
import { buildCoverage } from '../src/lib/coverage'
import { parseCollection } from '../src/lib/parser'
import { cleanCollection, kitchenSinkCollection } from './fixtures'

test('the Postman adapter returns exactly what the existing parser returns', () => {
  for (const fixture of [cleanCollection(), kitchenSinkCollection()]) {
    const viaAdapter = postmanAdapter.parse(fixture)
    assert.deepEqual(viaAdapter.parsed, parseCollection(fixture))
    assert.deepEqual(viaAdapter.warnings, parseCollection(fixture).parseWarnings ?? [])
    assert.equal(viaAdapter.adapter.id, 'postman')
  }
})

test('the Postman adapter states every capability as full and has no gaps', () => {
  assert.equal(CAPABILITIES.length, Object.keys(postmanAdapter.info.capabilities).length)
  for (const capability of CAPABILITIES) assert.equal(postmanAdapter.info.capabilities[capability], 'full', capability)
  assert.deepEqual(unsupportedCapabilities(postmanAdapter.info), [])
  assert.deepEqual(adapterGaps(postmanAdapter.info), [])
})

test('detection recognizes a Postman collection and nothing else, and never throws', () => {
  assert.deepEqual(
    detectAdapters(cleanCollection()).map((adapter) => adapter.info.id),
    ['postman']
  )
  for (const other of [null, 3, 'text', [], {}, { openapi: '3.0.0' }, { item: 'x' }])
    assert.deepEqual(detectAdapters(other), [], JSON.stringify(other))
})

const partial: AdapterInfo = {
  id: 'example',
  name: 'Example format',
  formats: ['Example'],
  capabilities: {
    requests: 'full',
    folders: 'full',
    auth: 'partial',
    headers: 'full',
    bodies: 'none',
    scripts: 'none',
    variables: 'full',
    environments: 'none',
    savedResponses: 'none',
    sourcePointers: 'full',
    repair: 'none',
  },
  notes: { auth: 'only bearer and basic are read', bodies: 'request bodies are not parsed', repair: 'read only' },
}

test('capabilities that are not full are listed in order, with a default note when the adapter gives none', () => {
  const list = unsupportedCapabilities(partial)
  assert.deepEqual(
    list.map((item) => item.capability),
    ['auth', 'bodies', 'scripts', 'environments', 'savedResponses', 'repair']
  )
  assert.equal(list[0].note, 'only bearer and basic are read')
  assert.equal(list[2].note, 'not read', 'a missing note still says something')
})

test('a partial adapter makes the analysis partial and a clean result is never a complete one', () => {
  const gaps = adapterGaps(partial)
  assert.match(gaps[0], /Example format: auth is only partly analyzed \(only bearer and basic are read\)/)
  assert.match(gaps[1], /bodies is not analyzed/)
  const coverage = buildCoverage({ requests: 5, audit: {}, packs: [], active: 0, suppressed: 0, adapterGaps: gaps })
  assert.equal(coverage.analysis, 'partial')
  assert.equal(coverage.verdict, 'clean_with_gaps')
  assert.ok(coverage.gaps.some((gap) => /bodies is not analyzed/.test(gap)))
  const complete = buildCoverage({
    requests: 5,
    audit: {},
    packs: [],
    active: 0,
    suppressed: 0,
    adapterGaps: adapterGaps(postmanAdapter.info),
  })
  assert.equal(complete.analysis, 'complete')
  assert.equal(complete.verdict, 'clean')
})

test('registering an adapter adds it once and ids are unique', () => {
  const adapter: FormatAdapter = {
    info: { ...partial, id: 'example-registered' },
    detect: (json) => typeof json === 'object' && json !== null && 'example' in json,
    parse: () => {
      throw new Error('not implemented')
    },
  }
  registerAdapter(adapter)
  assert.ok(listAdapters().some((info) => info.id === 'example-registered'))
  assert.throws(() => registerAdapter(adapter), /already registered/)
  assert.deepEqual(
    detectAdapters({ example: true }).map((item) => item.info.id),
    ['example-registered']
  )
  assert.deepEqual(
    detectAdapters(cleanCollection()).map((item) => item.info.id),
    ['postman'],
    'a new adapter does not claim a Postman collection'
  )
})
