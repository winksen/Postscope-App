import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'
import { matchOperations } from '../src/lib/openapi/match'
import { AUTH_DRIFT_NOTICE, compareAuthDrift, type AuthRequest } from '../src/lib/openapi/authDrift'

const schemes = {
  bearerAuth: { type: 'http', scheme: 'bearer' },
  basicAuth: { type: 'http', scheme: 'basic' },
  keyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
  keyQuery: { type: 'apiKey', in: 'query', name: 'api_key' },
  oauth: { type: 'oauth2', flows: {} },
}
const doc = (paths: Record<string, object>, security?: object[]) =>
  normalizeOpenApi('3.0.3', { openapi: '3.0.3', ...(security ? { security } : {}), components: { securitySchemes: schemes }, paths })

function run(api: ReturnType<typeof doc>, requests: Array<AuthRequest & { method?: string; path: string }>) {
  const matched = matchOperations(
    api,
    requests.map((r) => ({ id: r.id, method: r.method ?? 'GET', url: r.path }))
  )
  return compareAuthDrift(api, matched, requests)
}

test('an inherited document level requirement is satisfied by the matching scheme and flagged when the request has none', () => {
  const api = doc({ '/a': { get: {} } }, [{ bearerAuth: [] }])
  const result = run(api, [
    { id: 'ok', path: '/a', auth: 'bearer' },
    { id: 'oauth', path: '/a', auth: 'oauth2' },
    { id: 'none', path: '/a', auth: 'noauth' },
  ])
  assert.equal(result.consistent, 2)
  assert.deepEqual(
    result.drifts.map((d) => [d.requestId, d.kind, d.severity]),
    [['none', 'missing-auth', 'warning']]
  )
})

test('optional authentication (an empty requirement) is never drift, with or without credentials', () => {
  const api = doc({ '/a': { get: { security: [{ bearerAuth: [] }, {}] } } })
  const result = run(api, [
    { id: 'with', path: '/a', auth: 'bearer' },
    { id: 'without', path: '/a', auth: 'noauth' },
  ])
  assert.deepEqual(result.drifts, [])
  assert.equal(result.consistent, 2)
})

test('alternatives: any one declared scheme satisfies the operation', () => {
  const api = doc({ '/a': { get: { security: [{ bearerAuth: [] }, { keyHeader: [] }] } } })
  const result = run(api, [
    { id: 'bearer', path: '/a', auth: 'bearer' },
    {
      id: 'key',
      path: '/a',
      auth: 'apikey',
      authFields: [
        { key: 'in', value: 'header' },
        { key: 'key', value: 'X-API-Key' },
        { key: 'value', value: '{{k}}' },
      ],
    },
    { id: 'basic', path: '/a', auth: 'basic' },
  ])
  assert.deepEqual(
    result.drifts.map((d) => [d.requestId, d.kind]),
    [['basic', 'scheme-mismatch']]
  )
  assert.match(result.drifts[0].declared, /bearerAuth \(bearer\) or keyHeader \(API key in the header, X-API-Key\)/)
})

test('multiple schemes required together: one of them is only a partial match', () => {
  const api = doc({ '/a': { get: { security: [{ bearerAuth: [], keyHeader: [] }] } } })
  const result = run(api, [{ id: 'one', path: '/a', auth: 'bearer' }])
  assert.deepEqual(
    result.drifts.map((d) => [d.kind, d.severity]),
    [['partial-scheme', 'info']]
  )
  assert.match(result.drifts[0].message, /bearerAuth and keyHeader together/)
})

test('an API key in the wrong place is reported, and a key set by hand is recognized', () => {
  const api = doc({ '/h': { get: { security: [{ keyHeader: [] }] } }, '/q': { get: { security: [{ keyQuery: [] }] } } })
  const result = run(api, [
    { id: 'wrong', path: '/h', auth: 'apikey', authFields: [{ key: 'in', value: 'query' }] },
    { id: 'manual-header', path: '/h', auth: 'noauth', headers: [{ key: 'x-api-key', value: '{{k}}' }] },
    { id: 'manual-query', path: '/q?api_key={{k}}', auth: 'noauth', url: '/q?api_key={{k}}' },
  ])
  assert.deepEqual(
    result.drifts.map((d) => [d.requestId, d.kind]),
    [['wrong', 'api-key-location']]
  )
  assert.equal(result.consistent, 2)
})

test('an Authorization header set by hand counts as the scheme it names', () => {
  const api = doc({ '/a': { get: { security: [{ basicAuth: [] }] } } })
  const result = run(api, [
    { id: 'basic', path: '/a', auth: 'noauth', headers: [{ key: 'Authorization', value: 'Basic {{cred}}' }] },
    { id: 'bearer', path: '/a', auth: 'noauth', headers: [{ key: 'authorization', value: 'Bearer {{t}}' }] },
  ])
  assert.deepEqual(
    result.drifts.map((d) => [d.requestId, d.kind]),
    [['bearer', 'scheme-mismatch']]
  )
})

test('an operation that declares no authentication is noted, not flagged, when the request sends credentials', () => {
  const api = doc({ '/public': { get: { security: [] } } }, [{ bearerAuth: [] }])
  const result = run(api, [
    { id: 'a', path: '/public', auth: 'bearer' },
    { id: 'b', path: '/public', auth: 'noauth' },
  ])
  assert.deepEqual(
    result.drifts.map((d) => [d.requestId, d.kind, d.severity]),
    [['a', 'undeclared-auth', 'info']]
  )
})

test('a scheme the document does not define cannot be compared', () => {
  const api = normalizeOpenApi('3.0.3', { openapi: '3.0.3', paths: { '/a': { get: { security: [{ ghost: [] }] } } } })
  const result = run(api, [{ id: 'a', path: '/a', auth: 'bearer' }])
  assert.deepEqual(
    result.drifts.map((d) => d.kind),
    ['unknown-scheme']
  )
})

test('requests that are not matched are skipped, and every drift is labelled as a contract mismatch, never a vulnerability', () => {
  const api = doc({ '/a': { get: { security: [{ bearerAuth: [] }] } } })
  const result = run(api, [
    { id: 'lost', path: '/nowhere', auth: 'noauth' },
    { id: 'seen', path: '/a', auth: 'noauth' },
  ])
  assert.equal(result.skipped, 1)
  assert.equal(result.notice, AUTH_DRIFT_NOTICE)
  assert.match(result.notice, /Runtime authorization was not tested/)
  for (const drift of result.drifts) {
    assert.equal(drift.basis, 'declared-contract-mismatch')
    assert.notEqual(drift.severity, 'critical' as string)
    assert.ok(!/vulnerab|exploit/i.test(drift.message), drift.message)
  }
})

test('credential values never appear in a drift', () => {
  const api = doc({ '/a': { get: { security: [{ basicAuth: [] }] } } })
  const result = run(api, [
    {
      id: 'a',
      path: '/a',
      auth: 'apikey',
      authFields: [
        { key: 'value', value: 'sup3r-secret-value' },
        { key: 'in', value: 'header' },
      ],
    },
  ])
  assert.ok(!JSON.stringify(result).includes('sup3r-secret-value'))
})
