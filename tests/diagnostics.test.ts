import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { diagnose, diagnosticLine } from '../cli/diagnostics'
import { FAKE } from './fixtures'

/** The pattern documented for editor problem matchers. */
const MATCHER = /^(.*?):(\d+):(\d+): (error|warning|info) (\S+): (.*)$/

const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ps diag é '))
const lineOf = (file: string, line: number) => fs.readFileSync(file, 'utf8').split('\n')[line - 1]

test('a Postman finding points at the line of the value, in a path with spaces and Unicode', () => {
  const file = path.join(workspace(), 'équipe api.postman_collection.json')
  const collection = {
    info: { name: 'c' },
    item: [
      { name: 'a', request: { method: 'GET', url: 'https://x.test', header: [{ key: 'Authorization', value: `Bearer ${FAKE.bearer}` }] } },
    ],
  }
  fs.writeFileSync(file, JSON.stringify(collection, null, 2))
  const [first] = diagnose(file)
  const match = MATCHER.exec(diagnosticLine(first))
  assert.ok(match, diagnosticLine(first))
  assert.ok(match[1].endsWith('équipe api.postman_collection.json'))
  assert.match(lineOf(file, Number(match[2])), /Authorization|Bearer/)
  assert.ok(!diagnosticLine(first).includes(FAKE.bearer))
})

test('an OpenAPI example that breaks its schema points into the document', () => {
  const file = path.join(workspace(), 'openapi.json')
  const document = {
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths: {
      '/a': {
        post: {
          requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['name'] }, example: { age: 1 } } } },
          responses: {},
        },
      },
    },
  }
  fs.writeFileSync(file, JSON.stringify(document, null, 2))
  const [first] = diagnose(file)
  assert.equal(first.severity, 'warning')
  assert.ok(first.line > 1)
})

test('a Bruno finding points at the .bru line', () => {
  const root = workspace()
  fs.writeFileSync(path.join(root, 'bruno.json'), JSON.stringify({ version: '1', name: 'b', type: 'collection' }))
  fs.writeFileSync(
    path.join(root, 'get.bru'),
    `meta {\n  name: get\n  type: http\n}\n\nget {\n  url: https://x.test/a\n  body: none\n  auth: none\n}\n\nheaders {\n  Authorization: Bearer ${FAKE.bearer}\n}\n`
  )
  const [first] = diagnose(root)
  assert.ok(first.file.endsWith('/get.bru'))
  assert.equal(first.line, 13)
})
