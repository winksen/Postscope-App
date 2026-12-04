import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'
import { matchOperations, type MatchRequest } from '../src/lib/openapi/match'

function api(paths: Record<string, Record<string, object>>, servers: string[] = ['https://api.example.com/v1']) {
  return normalizeOpenApi('3.0.3', { openapi: '3.0.3', servers: servers.map((url) => ({ url })), paths })
}
const request = (id: string, method: string, url: string): MatchRequest => ({ id, method, url })
const BIND = { baseUrl: 'https://api.example.com/v1' }
const spec = api({
  '/pets': { get: {}, post: {} },
  '/pets/{petId}': { get: {}, delete: {} },
  '/pets/mine': { get: {} },
  '/users/{userId}/orders/{orderId}': { get: {} },
  '/files/{name}.json': { get: {} },
})

test('parameterized paths match by method and segment, with the base URL bound explicitly', () => {
  const result = matchOperations(
    spec,
    [
      request('a', 'GET', '{{baseUrl}}/pets'),
      request('b', 'get', '{{baseUrl}}/pets/42'),
      request('c', 'GET', 'https://api.example.com/v1/users/7/orders/9?expand=1'),
      request('d', 'GET', '{{baseUrl}}/pets/42/'),
      request('e', 'GET', '{{baseUrl}}/files/report.json'),
    ],
    { bindings: BIND }
  )
  assert.deepEqual(
    result.matches.map((m) => [m.status, m.operation]),
    [
      ['exact', 'GET /pets'],
      ['exact', 'GET /pets/{petId}'],
      ['exact', 'GET /users/{userId}/orders/{orderId}'],
      ['exact', 'GET /pets/{petId}'],
      ['exact', 'GET /files/{name}.json'],
    ]
  )
})

test('a literal segment wins over a parameter for a static path, as OpenAPI defines', () => {
  const result = matchOperations(spec, [request('a', 'GET', '{{baseUrl}}/pets/mine')], { bindings: BIND })
  assert.equal(result.matches[0].status, 'exact')
  assert.equal(result.matches[0].operation, 'GET /pets/mine')
})

test('a variable where the specification has fixed text is ambiguous with two operations and never a false exact match', () => {
  const result = matchOperations(spec, [request('a', 'GET', '{{baseUrl}}/pets/{{petRef}}')], { bindings: BIND })
  assert.equal(result.matches[0].status, 'ambiguous')
  assert.deepEqual(result.matches[0].candidates, ['GET /pets/mine', 'GET /pets/{petId}'])
  assert.match(result.clarifications[0], /choose one/)
})

test('two templated operations that both fit a path are ambiguous', () => {
  const clash = api({ '/a/{x}/b': { get: {} }, '/a/b/{y}': { get: {} } })
  const result = matchOperations(clash, [request('r', 'GET', '/a/b/b')])
  assert.equal(result.matches[0].status, 'ambiguous')
  assert.deepEqual(result.matches[0].candidates, ['GET /a/b/{y}', 'GET /a/{x}/b'])
})

test('a single operation reached only by reading a variable as fixed text is probable, with the assumption stated', () => {
  const single = api({ '/pets/mine': { get: {} } })
  const result = matchOperations(single, [request('a', 'GET', '/pets/{{which}}')])
  assert.equal(result.matches[0].status, 'probable')
  assert.match(result.matches[0].assumption ?? '', /read as the literal text of \/pets\/mine/)
  assert.match(result.clarifications[0], /confirm/)
})

test('an unbound base variable is reported and nothing is guessed from its name', () => {
  const result = matchOperations(spec, [request('a', 'GET', '{{baseUrl}}/pets'), request('b', 'GET', '{{host}}/pets')], { bindings: {} })
  assert.deepEqual(
    result.matches.map((m) => [m.status, m.reason, m.variable]),
    [
      ['unmatched', 'unbound-variable', 'baseUrl'],
      ['unmatched', 'unbound-variable', 'host'],
    ]
  )
  assert.deepEqual(result.unboundVariables, ['baseUrl', 'host'])
  assert.ok(result.clarifications.some((line) => /bind \{\{baseUrl\}\}/.test(line)))
})

test('a host that is not a declared server is unmatched, and a server variable matches any value', () => {
  const result = matchOperations(spec, [
    request('a', 'GET', 'https://other.example.com/v1/pets'),
    request('b', 'GET', 'https://api.example.com/v2/pets'),
  ])
  assert.deepEqual(
    result.matches.map((m) => m.reason),
    ['server-mismatch', 'server-mismatch']
  )
  const templated = api({ '/pets': { get: {} } }, ['https://{region}.example.com/v1'])
  assert.equal(matchOperations(templated, [request('a', 'GET', 'https://eu.example.com/v1/pets')]).matches[0].status, 'exact')
  assert.equal(matchOperations(templated, [request('a', 'GET', 'https://eu.other.com/v1/pets')]).matches[0].reason, 'server-mismatch')
})

test('an unknown path and a wrong method are different results, and the allowed methods are listed', () => {
  const result = matchOperations(
    spec,
    [
      request('a', 'GET', '{{baseUrl}}/unknown'),
      request('b', 'PUT', '{{baseUrl}}/pets/42'),
      request('c', 'GET', '{{baseUrl}}/pets/1/extra'),
    ],
    { bindings: BIND }
  )
  assert.deepEqual(
    result.matches.map((m) => m.reason),
    ['no-operation', 'method-mismatch', 'no-operation']
  )
  assert.deepEqual(result.matches[1].allowed, ['DELETE', 'GET'])
})

test('operations no request reaches are listed as uncovered, and counts add up', () => {
  const result = matchOperations(spec, [request('a', 'GET', '{{baseUrl}}/pets'), request('b', 'POST', '{{baseUrl}}/nope')], {
    bindings: BIND,
  })
  assert.deepEqual(result.uncovered, [
    'DELETE /pets/{petId}',
    'GET /files/{name}.json',
    'GET /pets/mine',
    'GET /pets/{petId}',
    'GET /users/{userId}/orders/{orderId}',
    'POST /pets',
  ])
  assert.deepEqual(result.counts, { exact: 1, probable: 0, ambiguous: 0, unmatched: 1 })
})

test('relative URLs match directly, a document without servers uses the binding path, and invalid URLs are reported', () => {
  const noServers = api({ '/pets': { get: {} } }, [])
  assert.equal(matchOperations(noServers, [request('a', 'GET', '/pets')]).matches[0].status, 'exact')
  assert.equal(
    matchOperations(noServers, [request('a', 'GET', '{{baseUrl}}/pets')], { bindings: { baseUrl: 'https://x.example.com/api' } }).matches[0]
      .status,
    'exact'
  )
  assert.equal(matchOperations(noServers, [request('a', 'GET', 'pets')]).matches[0].reason, 'invalid-url')
  assert.equal(matchOperations(noServers, [request('a', 'GET', '')]).matches[0].reason, 'invalid-url')
})

test('Postman style :id segments match a template, and are ambiguous when a literal operation also fits', () => {
  const plain = api({ '/pets/{petId}': { get: {} } })
  const result = matchOperations(plain, [request('a', 'GET', '/pets/:petId'), request('b', 'GET', '/pets/a%20b')])
  assert.deepEqual(
    result.matches.map((m) => [m.status, m.operation]),
    [
      ['exact', 'GET /pets/{petId}'],
      ['exact', 'GET /pets/{petId}'],
    ]
  )
  assert.equal(matchOperations(spec, [request('c', 'GET', '{{baseUrl}}/pets/:petId')], { bindings: BIND }).matches[0].status, 'ambiguous')
})
