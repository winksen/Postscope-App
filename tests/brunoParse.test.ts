import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseBru } from '../src/lib/bruno/parse'
import { brunoAdapter, parseBrunoCollection } from '../src/lib/bruno/collection'
import { detectAdapters, registerAdapter, listAdapters } from '../src/lib/formatAdapter'
import { readBrunoDirectory } from '../server/brunoReader'
import { runAudit } from '../src/lib/auditor'

const ROOT = 'tests/fixtures/bruno'
const collection = () => parseBrunoCollection(readBrunoDirectory(ROOT).files)

test('requests keep method, url, headers, auth, body and scripts, and disabled headers stay marked', () => {
  const result = collection()
  const items = result.postman.item as Array<Record<string, unknown>>
  assert.deepEqual(
    items.map((item) => item.name),
    ['misc', 'users']
  )
  const users = items[1].item as Array<{ name: string; request: Record<string, unknown>; event?: unknown[] }>
  assert.deepEqual(
    users.map((item) => item.name),
    ['List users', 'Create user']
  )
  const list = users[0].request as {
    method: string
    url: string
    header: Array<{ key: string; disabled?: boolean }>
    auth: { type: string; bearer: Array<{ value: string }> }
  }
  assert.equal(list.method, 'GET')
  assert.equal(list.url, '{{baseUrl}}/users?page=1')
  assert.deepEqual(
    list.header.map((h) => [h.key, h.disabled ?? false]),
    [
      ['Accept', false],
      ['X-Disabled', true],
    ]
  )
  assert.equal(list.auth.bearer[0].value, '{{token}}')
  const create = users[1] as unknown as {
    request: { auth: { type: string }; body: { mode: string; raw: string } }
    event: Array<{ listen: string }>
  }
  assert.equal(create.request.auth.type, 'basic')
  assert.equal(create.request.body.mode, 'raw')
  assert.match(create.request.body.raw, /"password": "\{\{userPassword\}\}"/)
  assert.deepEqual(
    create.event.map((e) => e.listen),
    ['prerequest', 'test']
  )
})

test('the shared analysis runs on a Bruno collection and finds the plaintext password', () => {
  const adapted = brunoAdapter.parse({ format: 'bruno', files: readBrunoDirectory(ROOT).files })
  assert.equal(adapted.adapter.id, 'bruno')
  const findings = runAudit(adapted.parsed)
  assert.ok(
    findings.some((finding) => finding.ruleId === 'BASIC_AUTH_PLAINTEXT'),
    findings.map((f) => f.ruleId).join()
  )
  assert.ok(
    findings.every((finding) => !JSON.stringify(finding).includes('BRUNO_PLAINTEXT_PASSWORD')),
    'the password value is not copied into a finding'
  )
})

test('every request maps back to its file and line', () => {
  const result = collection()
  const map = result.sourceMap
  assert.deepEqual(map['/item/1/item/0'], { file: 'users/list.bru', line: 7 })
  assert.deepEqual(map['/item/1/item/1'], { file: 'users/create.bru', line: 7 })
  assert.deepEqual(map['/item/0/item/0'], { file: 'misc/graph.bru', line: 7 })
  for (const source of Object.values(map)) {
    const text = fs.readFileSync(path.join(ROOT, source.file), 'utf8').split(/\r?\n/)
    assert.match(text[source.line - 1], /^(get|post|put|delete|patch) \{$/)
  }
})

test('unsupported syntax is an explicit partial analysis warning with file and line, never silent', () => {
  const result = collection()
  const messages = result.warnings.map((w) => `${w.file}:${w.line} ${w.message}`)
  assert.ok(
    messages.some((m) => /misc\/graph\.bru:\d+ Authentication mode oauth2 is not supported/.test(m)),
    messages.join('\n')
  )
  assert.ok(messages.some((m) => /misc\/graph\.bru:\d+ GraphQL requests are not analyzed/.test(m)))
  assert.ok(messages.some((m) => /misc\/graph\.bru:\d+ Body mode graphql is not supported/.test(m)))
  assert.ok(messages.some((m) => /users\/create\.bru:\d+ Request variables were read but are not applied/.test(m)))
  assert.ok(messages.some((m) => /collection\.bru:1 This file is not applied/.test(m)))
  const adapted = brunoAdapter.parse({ format: 'bruno', files: readBrunoDirectory(ROOT).files })
  const warnings = adapted.parsed.parseWarnings ?? []
  assert.ok(
    warnings.some((w) => /Bruno collection: environments is not analyzed/.test(w)),
    'adapter gaps are visible in the parse warnings'
  )
})

test('scripts are kept as text and never executed', () => {
  const marker = path.join(os.tmpdir(), `bru-ran-${Date.now()}`)
  const file = parseBru(
    'x.bru',
    `meta {\n  name: X\n  seq: 1\n}\n\nget {\n  url: http://x\n  body: none\n  auth: none\n}\n\nscript:pre-request {\n  require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n}\n`
  )
  const result = parseBrunoCollection([
    {
      path: 'x.bru',
      text: `meta {\n  name: X\n  seq: 1\n}\n\nget {\n  url: http://x\n  body: none\n  auth: none\n}\n\nscript:pre-request {\n  require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n}\n`,
    },
  ])
  assert.equal(fs.existsSync(marker), false)
  assert.equal(file.blocks.find((b) => b.name === 'script:pre-request')?.text.includes('writeFileSync'), true)
  assert.ok(result.postman)
})

test('a block that is not closed, text outside blocks and a bad line are reported', () => {
  const file = parseBru('bad.bru', 'stray text\nmeta {\n  name: A\n  oops\n}\nget {\n  url: x\n')
  assert.deepEqual(
    file.warnings.map((w) => [w.line, w.block]),
    [
      [1, ''],
      [4, 'meta'],
      [6, 'get'],
    ]
  )
  assert.deepEqual(
    file.blocks.map((b) => b.name),
    ['meta']
  )
})

test('an unknown block type is reported as unsupported', () => {
  const file = parseBru('x.bru', 'meta {\n  name: A\n}\nexample {\n  a: b\n}\n')
  assert.ok(file.warnings.some((w) => w.block === 'example' && /not supported/.test(w.message)))
})

test('a different bruno.json version and a missing bruno.json are warned about', () => {
  const request = { path: 'a.bru', text: 'meta {\n  name: A\n}\nget {\n  url: x\n  auth: none\n}\n' }
  assert.match(
    parseBrunoCollection([{ path: 'bruno.json', text: '{"version":"2","name":"N"}' }, request]).warnings[0].message,
    /version 2 is not the supported version 1/
  )
  assert.match(parseBrunoCollection([request]).warnings[0].message, /bruno.json was not found/)
  assert.match(parseBrunoCollection([{ path: 'bruno.json', text: '{' }, request]).warnings[0].message, /not valid JSON/)
})

test('the adapter is detected only for Bruno input and registers beside Postman', () => {
  if (!listAdapters().some((info) => info.id === 'bruno')) registerAdapter(brunoAdapter)
  assert.deepEqual(
    detectAdapters({ format: 'bruno', files: [] }).map((a) => a.info.id),
    ['bruno']
  )
  assert.deepEqual(
    detectAdapters({ item: [] }).map((a) => a.info.id),
    ['postman']
  )
})

test('the directory reader stays inside the folder and skips other files', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bru-'))
  try {
    const root = path.join(base, 'c')
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    fs.mkdirSync(path.join(base, 'outside'))
    fs.writeFileSync(path.join(base, 'outside', 'evil.bru'), 'meta {\n  name: Evil\n}\n')
    fs.writeFileSync(path.join(root, 'a.bru'), 'meta {\n  name: A\n}\n')
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x')
    fs.writeFileSync(path.join(root, 'node_modules', 'dep.bru'), 'meta {\n  name: Dep\n}\n')
    let linked = true
    try {
      fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'link'), 'junction')
    } catch {
      linked = false
    }
    const result = readBrunoDirectory(root)
    assert.deepEqual(
      result.files.map((f) => f.path),
      ['a.bru']
    )
    if (linked) assert.ok(result.notes.some((n) => /link: points outside/.test(n)))
    else t.diagnostic('links unavailable')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
