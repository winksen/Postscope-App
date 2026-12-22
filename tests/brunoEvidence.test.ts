import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brunoAdapter, brunoAdapterInfo, parseBrunoCollection, type BrunoInputFile } from '../src/lib/bruno/collection'
import { applyBrunoEdit, locateEntry, locateFindings, planBrunoRepairs } from '../src/lib/bruno/evidence'
import { canUsePostmanRepair, postmanAdapter } from '../src/lib/formatAdapter'
import { runAudit } from '../src/lib/auditor'
import { FAKE } from './fixtures'

const files: BrunoInputFile[] = [
  { path: 'bruno.json', text: '{"version":"1","name":"E"}' },
  {
    path: 'api/pay.bru',
    text: [
      'meta {',
      '  name: Pay',
      '  seq: 1',
      '}',
      '',
      'post {',
      '  url: {{baseUrl}}/pay',
      '  body: json',
      '  auth: bearer',
      '}',
      '',
      'headers {',
      `  X-Api-Key: ${FAKE.apiKey}`,
      '  Accept: application/json',
      '}',
      '',
      'auth:bearer {',
      `  token: ${FAKE.bearer}`,
      '}',
      '',
      'body:json {',
      `  { "password": "${FAKE.password}" }`,
      '}',
      '',
    ].join('\r\n'),
  },
]

function run() {
  const adapted = brunoAdapter.parse({ format: 'bruno', files })
  const collection = parseBrunoCollection(files)
  const findings = runAudit(adapted.parsed)
  return { adapted, collection, findings, locations: locateFindings(files, collection.sourceMap, adapted.parsed, findings) }
}

test('every exported source location points to the expected file and line', () => {
  const { locations } = run()
  assert.ok(locations.length >= 3)
  const lines = files[1].text.split('\r\n')
  for (const location of locations) {
    assert.equal(location.file, 'api/pay.bru')
    const text = lines[location.line - 1]
    if (location.precision === 'entry') assert.match(text, /^\s+(X-Api-Key|token|url):/, `${location.location} -> ${text}`)
    else assert.match(text, /^post \{$/)
  }
  const entries = locations.filter((l) => l.precision === 'entry')
  assert.ok(
    entries.some((l) => lines[l.line - 1].includes('X-Api-Key')),
    'the header finding points at the header line'
  )
  assert.ok(
    entries.some((l) => lines[l.line - 1].includes('token:')),
    'the auth finding points at the token line'
  )
})

test('evidence previews are masked and never contain a full secret', () => {
  const { locations } = run()
  for (const location of locations) {
    for (const secret of [FAKE.apiKey, FAKE.bearer, FAKE.password]) assert.ok(!(location.preview ?? '').includes(secret), location.location)
  }
})

test('locateEntry finds headers, auth values and the url by their finding location', () => {
  const file = files[1]
  assert.equal(locateEntry(file, 'header X-Api-Key')?.line, 13)
  assert.equal(locateEntry(file, 'Bearer token')?.line, 18)
  assert.equal(locateEntry(file, 'url')?.line, 7)
  assert.equal(locateEntry(file, 'something unknown'), null)
})

test('only header and auth values get a verified text edit; every other fix is manual guidance', () => {
  const { locations } = run()
  const plan = planBrunoRepairs(files, locations)
  assert.deepEqual(plan.safe.map((edit) => [edit.block, edit.key, edit.variable]).sort(), [
    ['auth:bearer', 'token', 'token'],
    ['headers', 'X-Api-Key', 'xApiKey'],
  ])
  assert.ok(plan.manual.length >= 1)
  assert.ok(plan.manual.every((item) => /Move the value to a Bruno environment secret/.test(item.guidance)))
  assert.ok(plan.manual.every((item) => !plan.safe.some((edit) => edit.file === item.file && edit.line === item.line)))
})

test('an edit changes exactly one value and preserves every other byte, including line endings', () => {
  const { locations } = run()
  const plan = planBrunoRepairs(files, locations)
  let text = files[1].text
  for (const edit of plan.safe) {
    const before = text
    const result = applyBrunoEdit(before, edit)
    assert.equal(result.ok, true, result.reason)
    text = result.text
    const a = before.split('\r\n')
    const b = text.split('\r\n')
    assert.equal(a.length, b.length)
    assert.equal(a.filter((row, i) => row !== b[i]).length, 1)
  }
  assert.ok(text.includes('X-Api-Key: {{xApiKey}}\r\n'))
  assert.ok(text.includes('  token: {{token}}\r\n'))
  assert.ok(!text.includes(FAKE.bearer) && !text.includes(FAKE.apiKey))
  assert.ok(text.includes(FAKE.password), 'the body secret was not touched')
  assert.equal(text.split('\n').length, files[1].text.split('\n').length)
})

test('an edit is refused when the line is not the expected entry, already a variable, disabled or changed', () => {
  const edit = { file: 'api/pay.bru', line: 13, key: 'X-Api-Key', variable: 'xApiKey' }
  assert.equal(applyBrunoEdit(files[1].text, { ...edit, line: 14 }).ok, false)
  assert.equal(applyBrunoEdit(files[1].text, { ...edit, line: 99 }).ok, false)
  assert.equal(applyBrunoEdit(files[1].text, edit, 'something else').reason, 'The value changed since the plan was made.')
  const done = applyBrunoEdit(files[1].text, edit)
  assert.equal(applyBrunoEdit(done.text, edit).ok, false)
  assert.equal(applyBrunoEdit('headers {\n  ~X-Api-Key: abc\n}\n', { ...edit, line: 2 }).reason, 'The entry is disabled.')
})

test('the Postman repair engine is refused for Bruno and allowed for Postman', () => {
  assert.equal(canUsePostmanRepair(postmanAdapter.info).ok, true)
  const refused = canUsePostmanRepair(brunoAdapterInfo)
  assert.equal(refused.ok, false)
  assert.match(refused.ok ? '' : refused.reason, /not rewritten by the Postman repair engine/)
  assert.equal(brunoAdapterInfo.capabilities.repair, 'partial')
})

test('a body or script value is never pinned to an auth line, so it falls back to the request line', () => {
  const file = files[1]
  assert.equal(locateEntry(file, 'body password'), null)
  assert.equal(locateEntry(file, 'pre-request script: password assignment'), null)
  assert.equal(locateEntry(file, 'test script: bearer token'), null)
  const body = run().locations.find((location) => location.location === 'body password')
  assert.equal(body?.precision, 'request')
  assert.match(files[1].text.split('\r\n')[(body?.line ?? 0) - 1], /^post \{$/)
})
