import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserFile } from '../src/lib/bruno/browserReader'
import { detectFile } from '../src/lib/formatDetect'
import { decideImport } from '../src/lib/importSelection'

const file = (path: string, text: string): BrowserFile => ({ path, size: text.length, text: async () => text })

const postman = JSON.stringify({
  info: { name: 'Pay', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [{ name: 'List', request: { method: 'GET', url: 'https://api.example.com/x' } }],
})
const postmanEnvironment = JSON.stringify({ name: 'Prod', values: [{ key: 'host', value: 'x', enabled: true }] })
const brunoFiles = [
  file('bruno.json', JSON.stringify({ version: '1', name: 'Shop', type: 'collection' })),
  file('list.bru', 'meta {\n  name: List\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://api.example.com/x\n}\n'),
]

test('a Bruno folder becomes a bruno input', async () => {
  const result = await decideImport(brunoFiles, 'off')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input') assert.equal(result.input.format, 'bruno')
})

test('Bruno is refused when every import must be uploaded', async () => {
  const result = await decideImport(brunoFiles, 'on')
  assert.equal(result.kind, 'refused')
  if (result.kind === 'refused')
    assert.equal(
      result.message,
      'This deployment requires every collection to be uploaded, and Bruno collections cannot be uploaded yet. Use a Postman export or ask your administrator.'
    )
})

test('a folder with Bruno and a Postman export asks', async () => {
  const result = await decideImport([...brunoFiles, file('export.postman_collection.json', postman)], 'off')
  assert.equal(result.kind, 'choose')
  if (result.kind === 'choose') {
    assert.equal(result.options.length, 2)
    assert.deepEqual(result.options.map((o) => o.input.format).sort(), ['bruno', 'postman'])
    assert.ok(result.options.every((o) => o.label.length > 0))
  }
})

test('an Insomnia export is refused with the detector message', async () => {
  const text = JSON.stringify({ _type: 'export', resources: [] })
  const result = await decideImport([file('insomnia.json', text)], 'off')
  assert.equal(result.kind, 'refused')
  if (result.kind === 'refused') assert.equal(result.message, detectFile('insomnia.json', text).message)
})

test('an OpenAPI file alone opens the compare flow', async () => {
  const text = JSON.stringify({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: {} })
  const result = await decideImport([file('api.json', text)], 'off')
  assert.equal(result.kind, 'openapi')
  if (result.kind === 'openapi') assert.deepEqual([result.name, result.text], ['api.json', text])
})

test('Postman collection plus environment is unchanged', async () => {
  const result = await decideImport([file('c.json', postman), file('p.postman_environment.json', postmanEnvironment)], 'on')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input' && result.input.format === 'postman') {
    assert.equal(result.input.environments.length, 1)
    assert.equal(result.input.rawJson, postman)
    assert.equal(result.olderRaw, undefined)
  } else assert.fail('expected a postman input')
})

test('two Postman collections keep the compare flow, older first', async () => {
  const newer = postman.replace('Pay', 'Pay2')
  const result = await decideImport([file('old.json', postman), file('new.json', newer)], 'off')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input' && result.input.format === 'postman') {
    assert.equal(result.input.rawJson, newer)
    assert.equal(result.olderRaw, postman)
  } else assert.fail('expected a postman input')
})

test('three Postman collections and environment-only imports are refused', async () => {
  const three = await decideImport([file('a.json', postman), file('b.json', postman), file('c.json', postman)], 'off')
  assert.equal(three.kind === 'refused' && three.title, 'Add at most two collections')
  const envOnly = await decideImport([file('p.postman_environment.json', postmanEnvironment)], 'off')
  assert.equal(envOnly.kind === 'refused' && envOnly.title, 'Add a collection')
})

const strayJson = [
  file('node_modules/x/package.json', JSON.stringify({ item: [], info: {}, name: 'x' })),
  file('.git/fixture.json', 'not json {'),
  file('fixtures/items.json', JSON.stringify({ item: [{ a: 1 }], info: { name: 'f' } })),
  file('fixtures/broken.json', '{ "truncated": '),
]

test('stray JSON in a Bruno folder does not change a plain Bruno import', async () => {
  const result = await decideImport([...brunoFiles, ...strayJson], 'off')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input') assert.equal(result.input.format, 'bruno')
})

test('stray JSON in a Bruno folder keeps the exact refusal when every import must be uploaded', async () => {
  const result = await decideImport([...brunoFiles, ...strayJson], 'on')
  assert.equal(result.kind, 'refused')
  if (result.kind === 'refused') assert.ok(result.message.startsWith('This deployment requires every collection to be uploaded'))
})

test('node_modules JSON is never read', async () => {
  let read = false
  const spy: BrowserFile = { path: 'node_modules/y/big.json', size: 1, text: async () => ((read = true), '{}') }
  await decideImport([...brunoFiles, spy], 'off')
  assert.equal(read, false)
})

test('an unreadable file next to a collection refuses and names the file', async () => {
  const result = await decideImport([file('old.json', postman), file('new.json', postman.slice(0, 40))], 'off')
  assert.equal(result.kind, 'refused')
  if (result.kind === 'refused') assert.ok(result.message.startsWith('new.json'))
})

// The Postman import keeps the outcomes it had before formats were detected.

test('a valid JSON file that is not a collection is ignored next to a collection, as before', async () => {
  const pkg = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} })
  const result = await decideImport([file('package.json', pkg), file('c.json', postman)], 'off')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input' && result.input.format === 'postman') {
    assert.equal(result.input.rawJson, postman)
    assert.equal(result.olderRaw, undefined)
  } else assert.fail('expected a postman input')
})

test('a valid JSON file alone keeps the old "Not a Postman file" refusal', async () => {
  const result = await decideImport([file('package.json', JSON.stringify({ name: 'app' }))], 'off')
  assert.deepEqual(result, {
    kind: 'refused',
    title: 'Not a Postman file',
    message: 'package.json is neither a collection nor an environment export.',
  })
})

test('a Postman v1 file keeps the old "Not a Postman file" refusal', async () => {
  const v1 = JSON.stringify({ id: 'x', name: 'Old', order: [], requests: [] })
  const result = await decideImport([file('old.json', v1)], 'off')
  assert.deepEqual(result, {
    kind: 'refused',
    title: 'Not a Postman file',
    message: 'old.json is neither a collection nor an environment export.',
  })
})

test('invalid JSON alone is analyzed as a collection, so it fails with the parser message as before', async () => {
  const broken = '{ "info": '
  const result = await decideImport([file('broken.json', broken), file('p.postman_environment.json', postmanEnvironment)], 'off')
  assert.equal(result.kind, 'input')
  if (result.kind === 'input' && result.input.format === 'postman') {
    assert.equal(result.input.rawJson, broken)
    assert.equal(result.input.environments.length, 1)
  } else assert.fail('expected a postman input')
})

test('environment files keep the nesting check', async () => {
  let nested: unknown = 'x'
  for (let i = 0; i < 300; i++) nested = [nested]
  const deep = JSON.stringify({ name: 'Deep', values: [{ key: 'k', value: 'v', enabled: true, extra: nested }] })
  const result = await decideImport([file('c.json', postman), file('deep.postman_environment.json', deep)], 'off')
  assert.equal(result.kind, 'refused')
  if (result.kind === 'refused') {
    assert.equal(result.title, 'Import refused')
    assert.match(result.message, /deep\.postman_environment\.json is nested more than 256 levels deep/)
  }
})
