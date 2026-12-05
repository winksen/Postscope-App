import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brunoAdapter, BRUNO_VARIABLE_PRECEDENCE, parseBrunoCollection } from '../src/lib/bruno/collection'
import { readBrunoDirectory } from '../server/brunoReader'
import { runAudit } from '../src/lib/auditor'

const input = () => ({ format: 'bruno' as const, files: readBrunoDirectory('tests/fixtures/bruno').files })
type Req = {
  name: string
  request: { auth?: { type: string }; header: Array<{ key: string; value: string }> }
  variable?: Array<{ key: string; value: string }>
}

test('folder and collection authentication, headers and variables follow the documented precedence', () => {
  const result = parseBrunoCollection(input().files)
  const postman = result.postman as {
    auth: { type: string }
    variable: Array<{ key: string; value: string }>
    item: Array<{
      name: string
      auth?: { type: string; bearer?: Array<{ value: string }> }
      variable?: Array<{ key: string; value: string }>
      item: Req[]
    }>
  }
  assert.equal(postman.auth.type, 'apikey', 'collection.bru sets the collection auth')
  assert.deepEqual(postman.variable, [{ key: 'region', value: 'eu' }])
  const users = postman.item.find((folder) => folder.name === 'Users')
  assert.equal(users?.auth?.type, 'bearer')
  assert.equal(users?.auth?.bearer?.[0].value, '{{folderToken}}')
  assert.deepEqual(users?.variable, [{ key: 'region', value: 'us' }], 'folder variables override collection ones')
  const inherits = users?.item.find((item) => item.name === 'Inherits')
  assert.equal(inherits?.request.auth, undefined, 'auth: inherit leaves the request without its own auth')
  // Headers: collection, then folder, then request; the nearest value of a name wins and the others stay.
  assert.deepEqual(
    inherits?.request.header.map((h) => [h.key, h.value]),
    [
      ['X-Collection', 'yes'],
      ['X-Trace', 'request'],
    ]
  )
  const list = users?.item.find((item) => item.name === 'List users')
  assert.deepEqual(
    list?.request.header.map((h) => h.key),
    ['X-Collection', 'X-Trace', 'Accept', 'X-Disabled']
  )
  assert.equal(list?.request.header.find((h) => h.key === 'X-Trace')?.value, 'folder')
  const create = users?.item.find((item) => item.name === 'Create user')
  assert.deepEqual(create?.variable, [{ key: 'requestId', value: '42' }], 'request variables are applied')
  assert.deepEqual(BRUNO_VARIABLE_PRECEDENCE, ['runtime', 'request', 'folder', 'environment', 'collection'])
})

test('the shared analysis sees inherited authentication per request', () => {
  const adapted = brunoAdapter.parse(input())
  const byName = (name: string) => adapted.parsed.requests.find((request) => request.name === name)
  assert.equal(byName('Inherits')?.auth, 'bearer')
  assert.equal(byName('Inherits')?.authSource, 'folder')
  assert.equal(byName('Collection auth')?.auth, 'apikey')
  assert.equal(byName('Collection auth')?.authSource, 'collection')
  assert.equal(byName('List users')?.authSource, 'request')
})

test('environments are read as nonsecret manifests, secrets stay unknown, and the first or the named one is selected', () => {
  const adapted = brunoAdapter.parse(input())
  const environments = adapted.parsed.environments ?? []
  assert.deepEqual(
    environments.map((e) => e.name),
    ['local', 'prod']
  )
  const local = environments[0].variables
  assert.deepEqual(
    local.filter((v) => v.type !== 'secret').map((v) => [v.key, v.value]),
    [
      ['baseUrl', 'http://localhost:3000'],
      ['region', 'local'],
    ]
  )
  assert.deepEqual(
    local.filter((v) => v.type === 'secret').map((v) => [v.key, v.value]),
    [
      ['token', ''],
      ['apiKey', ''],
    ]
  )
  assert.equal(adapted.parsed.activeEnvironment, 0)
  assert.equal(brunoAdapter.parse({ ...input(), environment: 'prod' }).parsed.activeEnvironment, 1)
  const missing = brunoAdapter.parse({ ...input(), environment: 'staging' })
  assert.equal(missing.parsed.activeEnvironment, undefined)
  assert.ok((missing.parsed.parseWarnings ?? []).some((w) => /environment staging was not found/.test(w)))
})

test('an unresolved runtime secret is not reported as a leaked value', () => {
  const findings = runAudit(brunoAdapter.parse(input()).parsed)
  assert.ok(!findings.some((f) => /token|apiKey/.test(JSON.stringify(f.evidence)) && f.ruleId === 'SECRET_IN_ENVIRONMENT'))
})

test('each collection keeps its own variables and environments', () => {
  const make = (base: string, region: string) =>
    parseBrunoCollection([
      { path: 'bruno.json', text: '{"version":"1","name":"C"}' },
      { path: 'collection.bru', text: `vars:pre-request {\n  region: ${region}\n}\n` },
      { path: 'environments/e.bru', text: `vars {\n  baseUrl: ${base}\n}\n` },
      { path: 'a.bru', text: 'meta {\n  name: A\n}\nget {\n  url: {{baseUrl}}/a\n  auth: none\n}\n' },
    ])
  const one = make('https://one.example.com', 'eu')
  const two = make('https://two.example.com', 'us')
  assert.deepEqual(one.environments[0].variables, [{ key: 'baseUrl', value: 'https://one.example.com' }])
  assert.deepEqual(two.environments[0].variables, [{ key: 'baseUrl', value: 'https://two.example.com' }])
  assert.deepEqual((one.postman as { variable: unknown }).variable, [{ key: 'region', value: 'eu' }])
  assert.deepEqual((two.postman as { variable: unknown }).variable, [{ key: 'region', value: 'us' }])
})

test('an unsupported folder authentication mode is reported with its line', () => {
  const result = parseBrunoCollection([
    { path: 'sub/folder.bru', text: 'auth {\n  mode: oauth2\n}\n' },
    { path: 'a.bru', text: 'meta {\n  name: A\n}\nget {\n  url: x\n  auth: inherit\n}\n' },
  ])
  assert.ok(result.warnings.some((w) => w.file === 'sub/folder.bru' && w.line === 2 && /oauth2 is not supported/.test(w.message)))
})
