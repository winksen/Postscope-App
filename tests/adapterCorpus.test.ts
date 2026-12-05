import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { buildCoverage } from '../src/lib/coverage'
import { adapterGaps } from '../src/lib/formatAdapter'
import { brunoAdapter, brunoAdapterInfo } from '../src/lib/bruno/collection'
import { readBrunoDirectory } from '../server/brunoReader'
import { detectFile, detectFolder } from '../src/lib/formatDetect'
import { compatibilityMarkdown, FORMAT_ROWS } from '../src/lib/compatibility'

const postman = () => parseCollection(JSON.parse(fs.readFileSync('tests/fixtures/corpus/postman.json', 'utf8')))
const bruno = () => brunoAdapter.parse({ format: 'bruno', files: readBrunoDirectory('tests/fixtures/corpus/bruno').files }).parsed
const summary = (findings: ReturnType<typeof runAudit>) => findings.map((f) => `${f.ruleId}:${f.evidence?.length ?? 0}`).sort()

test('equivalent Postman and Bruno fixtures agree on the shared secret checks', () => {
  const fromPostman = runAudit(postman())
  const fromBruno = runAudit(bruno())
  assert.deepEqual(summary(fromBruno), summary(fromPostman))
  for (const rule of ['HARDCODED_API_KEY', 'HARDCODED_AUTH_CREDENTIAL', 'HARDCODED_PASSWORD', 'BASIC_AUTH_PLAINTEXT'])
    assert.ok(
      fromBruno.some((f) => f.ruleId === rule),
      `${rule} found for Bruno`
    )
  assert.deepEqual(
    bruno().requests.map((r) => [r.method, r.url, r.auth]),
    postman().requests.map((r) => [r.method, r.url, r.auth])
  )
})

test('format specific gaps are listed, so a Bruno result is never scored as a fully checked pass', () => {
  const gaps = adapterGaps(brunoAdapterInfo)
  assert.ok(gaps.length >= 5)
  const clean = buildCoverage({ requests: 2, audit: {}, packs: [], active: 0, suppressed: 0, adapterGaps: gaps })
  assert.equal(clean.verdict, 'clean_with_gaps')
  assert.equal(clean.analysis, 'partial')
  const postmanClean = buildCoverage({ requests: 2, audit: {}, packs: [], active: 0, suppressed: 0, adapterGaps: [] })
  assert.equal(postmanClean.verdict, 'clean')
  assert.ok(
    (
      brunoAdapter.parse({ format: 'bruno', files: readBrunoDirectory('tests/fixtures/corpus/bruno').files }).parsed.parseWarnings ?? []
    ).some((w) => /scripts is only partly analyzed/.test(w))
  )
})

test('the compatibility document is generated from the adapters and is in sync', () => {
  const doc = fs.readFileSync('docs/COMPATIBILITY.md', 'utf8')
  const block = /<!-- compatibility:start -->([\s\S]*?)<!-- compatibility:end -->/.exec(doc)?.[1] ?? ''
  const squash = (text: string) => text.replace(/-+/g, '-').replace(/\s+/g, '')
  assert.equal(squash(block), squash(compatibilityMarkdown()), 'regenerate docs/COMPATIBILITY.md from compatibilityMarkdown()')
  assert.ok(FORMAT_ROWS.every((row) => row.roundTrip.length > 0 && row.versions.length > 0))
  assert.ok(FORMAT_ROWS.some((row) => row.id === 'bruno' && row.capabilities.repair === 'partial'))
})

test('files are recognized by what they are', () => {
  const read = (text: unknown) => detectFile('x.json', JSON.stringify(text))
  assert.deepEqual(
    [detectFile('c.json', fs.readFileSync('tests/fixtures/corpus/postman.json', 'utf8'))].map((d) => [d.format, d.supported]),
    [['postman-collection', true]]
  )
  assert.equal(detectFile('c.json', fs.readFileSync('tests/fixtures/corpus/postman.json', 'utf8')).version, '2.1')
  assert.equal(read({ info: { schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] }).version, '2.1')
  assert.equal(read({ name: 'E', values: [] }).format, 'postman-environment')
  assert.equal(read({ openapi: '3.0.3' }).supported, true)
  assert.equal(detectFile('o.yaml', 'openapi: 3.1.0\ninfo: {}\n').supported, true)
  assert.equal(detectFile('o.yaml', 'openapi: 4.0.0\n').supported, false)
})

test('a file that is not supported gets a plain message that names what it looks like and what is supported', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['i.json', JSON.stringify({ _type: 'export', resources: [] }), /Insomnia export/],
    ['h.har', JSON.stringify({ log: { entries: [] } }), /HAR capture/],
    ['s.json', JSON.stringify({ swagger: '2.0' }), /Swagger 2.0 \(OpenAPI 2\)/],
    ['s.yaml', 'swagger: "2.0"\n', /Swagger \(OpenAPI 2\)/],
    ['v1.json', JSON.stringify({ id: 'x', requests: [] }), /old v1 format/],
    ['hop.json', JSON.stringify({ v: 1, folders: [], requests: [] }), /Hoppscotch/],
    ['one.bru', 'meta {\n  name: A\n}\n', /one Bruno request/],
    ['x.json', '{oops', /not valid JSON/],
    ['x.txt', 'hello', /does not recognize/],
    ['e.json', '  ', /empty/],
    ['n.json', '5', /not an object|does not recognize|not a collection/],
  ]
  for (const [name, text, expected] of cases) {
    const detection = detectFile(name, text)
    assert.equal(detection.supported, false, name)
    assert.match(detection.looksLike + ' ' + detection.message, expected, name)
    assert.ok(!/SyntaxError|Unexpected token|undefined/.test(detection.message), `${name}: no raw parser error`)
    assert.ok(![...detection.message].some((char) => char.charCodeAt(0) === 0x2014 || char.charCodeAt(0) === 0x2013))
  }
  assert.match(detectFile('i.json', JSON.stringify({ _type: 'export', resources: [] })).message, /PostScope reads Postman collections/)
})

test('folders are recognized, and a folder without a collection is explained', () => {
  assert.deepEqual(
    [detectFolder(['bruno.json', 'a.bru']).format, detectFolder(['bruno.json', 'a.bru']).supported],
    ['bruno-collection', true]
  )
  assert.match(detectFolder(['x/a.bru']).message, /without bruno.json/)
  assert.equal(detectFolder(['opencollection.yml']).supported, false)
  assert.match(detectFolder(['readme.md']).message, /No Bruno collection was found/)
})
