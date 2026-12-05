import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'
import { CHANGE_REVIEW_NOTICE, reviewContractChange } from '../src/lib/openapi/changeReview'

const api = (paths: Record<string, Record<string, object>>, extra: Record<string, unknown> = {}) =>
  normalizeOpenApi('3.0.3', {
    openapi: '3.0.3',
    servers: [{ url: 'https://api.example.com' }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    paths,
    ...extra,
  })

const requests = [
  { id: 'list', method: 'GET', url: '{{baseUrl}}/pets' },
  { id: 'get', method: 'GET', url: '{{baseUrl}}/pets/1' },
  { id: 'remove', method: 'DELETE', url: '{{baseUrl}}/pets/1' },
]
const options = { bindings: { baseUrl: 'https://api.example.com' } }

const before = api({
  '/pets': { get: { parameters: [{ name: 'limit', in: 'query' }] }, post: {} },
  '/pets/{id}': { get: {}, delete: {} },
})

test('a removed operation appears with the collection requests that used it, and is potentially breaking', () => {
  const after = api({ '/pets': { get: { parameters: [{ name: 'limit', in: 'query' }] }, post: {} }, '/pets/{id}': { get: {} } })
  const review = reviewContractChange(before, after, requests, options)
  const removed = review.contract.changes.find((change) => change.kind === 'operation-removed')
  assert.equal(removed?.operation, 'DELETE /pets/{id}')
  assert.equal(removed?.potentiallyBreaking, true)
  assert.deepEqual(removed?.affectedRequests, ['remove'])
  assert.deepEqual(review.collection.newlyUnmatched, ['remove'])
  assert.equal(review.contract.removed, 1)
  assert.equal(review.contract.breaking, 1)
  assert.equal(review.notice, CHANGE_REVIEW_NOTICE)
})

test('added operations are not breaking, and new coverage gaps are listed', () => {
  const after = api({ '/pets': { get: {}, post: {} }, '/pets/{id}': { get: {}, delete: {} }, '/owners': { get: {} } })
  const review = reviewContractChange(before, after, requests, options)
  assert.deepEqual(
    review.contract.changes.filter((c) => c.kind === 'operation-added').map((c) => [c.operation, c.potentiallyBreaking]),
    [['GET /owners', false]]
  )
  assert.deepEqual(review.collection.after.uncovered, ['GET /owners', 'POST /pets'])
  assert.equal(review.collection.before.operations, 4)
  assert.equal(review.collection.after.operations, 5)
})

test('required parameters, a parameter becoming required and removed parameters are classified', () => {
  const after = api({
    '/pets': {
      get: {
        parameters: [
          { name: 'limit', in: 'query', required: true },
          { name: 'tenant', in: 'header', required: true },
        ],
      },
      post: {},
    },
    '/pets/{id}': { get: {}, delete: {} },
  })
  const review = reviewContractChange(before, after, requests, options)
  const kinds = review.contract.changes.map((c) => [c.kind, c.potentiallyBreaking, c.affectedRequests])
  assert.deepEqual(kinds, [
    ['parameter-added-required', true, ['list']],
    ['parameter-became-required', true, ['list']],
  ])
  const dropped = reviewContractChange(
    before,
    api({ '/pets': { get: {}, post: {} }, '/pets/{id}': { get: {}, delete: {} } }),
    requests,
    options
  )
  assert.deepEqual(
    dropped.contract.changes.map((c) => [c.kind, c.potentiallyBreaking]),
    [['parameter-removed', false]]
  )
})

test('authentication added, removed and changed', () => {
  const open = api({
    '/a': { get: { security: [] } },
    '/b': { get: { security: [{ bearer: [] }] } },
    '/c': { get: { security: [{ bearer: [] }] } },
  })
  const closed = api({
    '/a': { get: { security: [{ bearer: [] }] } },
    '/b': { get: { security: [] } },
    '/c': { get: { security: [{ bearer: [] }, {}] } },
  })
  const review = reviewContractChange(open, closed, [], options)
  assert.deepEqual(
    review.contract.changes.map((c) => [c.operation, c.kind, c.potentiallyBreaking]),
    [
      ['GET /a', 'auth-added', true],
      ['GET /b', 'auth-removed', false],
      ['GET /c', 'auth-removed', false],
    ].sort((a, b) => Number(b[2]) - Number(a[2]) || String(a[0]).localeCompare(String(b[0])))
  )
})

test('a removed server is flagged', () => {
  const after = api({ '/pets': { get: {} } }, { servers: [{ url: 'https://api2.example.com' }] })
  const review = reviewContractChange(api({ '/pets': { get: {} } }), after, [], options)
  assert.deepEqual(
    review.contract.changes.map((c) => c.kind),
    ['server-removed']
  )
})

test('policy and format differences are reported separately and never as API changes', () => {
  const review = reviewContractChange(before, before, requests, {
    ...options,
    context: {
      before: { format: 'openapi-3.0', adapter: 'postman', policy: 'sha256:aaa' },
      after: { format: 'openapi-3.1', adapter: 'postman', policy: 'sha256:bbb' },
    },
  })
  assert.deepEqual(review.contract.changes, [])
  assert.deepEqual(review.reading, [
    { field: 'format', before: 'openapi-3.0', after: 'openapi-3.1' },
    { field: 'policy', before: 'sha256:aaa', after: 'sha256:bbb' },
  ])
  assert.equal(review.comparable, false)
  assert.equal(reviewContractChange(before, before, requests, options).comparable, true)
})

test('an unchanged contract has no changes and the same coverage on both sides', () => {
  const review = reviewContractChange(before, before, requests, options)
  assert.deepEqual(review.contract.changes, [])
  assert.deepEqual(review.collection.before, review.collection.after)
  assert.deepEqual([review.collection.newlyCovered, review.collection.newlyUncovered, review.collection.newlyUnmatched], [[], [], []])
})
