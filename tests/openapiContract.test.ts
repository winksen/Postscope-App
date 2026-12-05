import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SCHEMA_BUDGET, validateAgainstSchema } from '../src/lib/openapi/schema'
import { checkRequestsAgainstSpecification, checkSpecificationExamples } from '../src/lib/openapi/contract'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'
import { matchOperations } from '../src/lib/openapi/match'

const errors = (schema: unknown, value: unknown) => validateAgainstSchema(schema, value).errors.map((e) => `${e.path}: ${e.message}`)

test('types, required properties, enums and bounds are evaluated', () => {
  const schema = {
    type: 'object',
    required: ['name', 'age'],
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 5 },
      age: { type: 'integer', minimum: 0, maximum: 120 },
      kind: { type: 'string', enum: ['cat', 'dog'] },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 2, uniqueItems: true },
    },
  }
  assert.deepEqual(errors(schema, { name: 'Rex', age: 4, kind: 'dog', tags: ['a', 'b'] }), [])
  assert.deepEqual(errors(schema, { name: 'R', age: -1, kind: 'fish', extra: 1, tags: ['a', 'a', 'b'] }), [
    '/name: shorter than 2 characters',
    '/age: below the minimum of 0',
    '/kind: not one of the allowed values (2 listed)',
    '/extra: property is not allowed',
    '/tags: more than 2 items',
    '/tags: items are not unique',
  ])
  assert.deepEqual(errors(schema, { name: 'Rex' }), ['/age: required property is missing'])
  assert.deepEqual(errors(schema, { name: 7, age: 1.5 }), ['/name: expected string, found number', '/age: expected integer, found number'])
})

test('nullable (3.0) and type arrays (3.1) accept null, and an integer is a number', () => {
  assert.deepEqual(errors({ type: 'string', nullable: true }, null), [])
  assert.deepEqual(errors({ type: ['string', 'null'] }, null), [])
  assert.deepEqual(errors({ type: 'string' }, null), ['(value): expected string, found null'.replace('(value)', '')])
  assert.deepEqual(errors({ type: 'number' }, 3), [])
  assert.deepEqual(errors({ type: 'object', properties: { a: { type: 'string', nullable: true } } }, { a: null }), [])
})

test('allOf, anyOf and oneOf compose without false positives', () => {
  const pet = {
    allOf: [
      { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      { type: 'object', properties: { name: { type: 'string' } } },
    ],
  }
  assert.deepEqual(errors(pet, { id: 1, name: 'x' }), [])
  assert.deepEqual(errors(pet, { name: 'x' }), ['/id: required property is missing'])
  const either = { oneOf: [{ type: 'string' }, { type: 'integer' }] }
  assert.deepEqual(errors(either, 'a'), [])
  assert.deepEqual(errors(either, 3), [])
  assert.match(errors(either, true)[0], /matches none of the 2 oneOf schemas/)
  assert.match(errors({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 3)[0], /matches 2 oneOf schemas instead of one/)
  assert.deepEqual(errors({ anyOf: [{ type: 'string' }, { type: 'null' }] }, null), [])
})

test('a {{variable}} stands for a run time value and never fails a check', () => {
  assert.deepEqual(
    errors(
      { type: 'object', properties: { id: { type: 'integer' }, when: { type: 'string', format: 'date-time' } } },
      { id: '{{id}}', when: '{{now}}' }
    ),
    []
  )
})

test('keywords that are not evaluated are disclosed, and annotations and extensions are not', () => {
  const result = validateAgainstSchema(
    { type: 'string', not: { enum: ['x'] }, discriminator: {}, description: 'd', 'x-extra': 1, format: 'hostname' },
    'x'
  )
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.unsupported, ['discriminator', 'format:hostname', 'not'])
})

test('a schema larger than the budget is truncated and reported as incomplete, not as a pass', () => {
  let schema: Record<string, unknown> = { type: 'string' }
  let value: unknown = 'x'
  for (let i = 0; i < SCHEMA_BUDGET.depth + 10; i += 1) {
    schema = { type: 'object', properties: { n: schema } }
    value = { n: value }
  }
  assert.equal(validateAgainstSchema(schema, value).truncated, true)
  const wide = { type: 'array', items: { type: 'object', properties: { a: { type: 'string' } } } }
  assert.equal(
    validateAgainstSchema(
      wide,
      Array.from({ length: SCHEMA_BUDGET.nodes + 10 }, () => ({ a: 'x' }))
    ).truncated,
    true
  )
})

test('a catastrophic looking pattern is not run', () => {
  const result = validateAgainstSchema({ type: 'string', pattern: '^(a+)+$' }, `${'a'.repeat(40)}!`)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.unsupported, ['pattern'])
})

const document = {
  openapi: '3.0.3',
  paths: {
    '/pets': {
      post: {
        parameters: [{ name: 'X-Tenant', in: 'header', required: true, schema: { type: 'string' }, example: 5 }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: { name: { type: 'string' }, age: { type: 'integer', nullable: true } },
                discriminator: { propertyName: 'x' },
              },
              example: { age: 'old' },
              examples: { good: { value: { name: 'Rex', age: null } }, bad: { value: { name: 3 } } },
            },
          },
        },
        responses: { '201': { content: { 'application/json': { schema: { type: 'object', required: ['id'] }, example: { name: 'x' } } } } },
      },
    },
    '/a/b': { get: { parameters: [{ name: 'limit', in: 'query', required: true, schema: { type: 'integer' } }], responses: {} } },
  },
}

test('known-invalid examples are found with the pointer of the example, and valid nullable examples are not', () => {
  const report = checkSpecificationExamples(document)
  const found = report.issues.map((i) => [i.kind, i.pointer, i.message])
  assert.deepEqual(found, [
    [
      'example-invalid',
      '/paths/~1pets/post/requestBody/content/application~1json/example',
      'request example/name: required property is missing',
    ],
    [
      'example-invalid',
      '/paths/~1pets/post/requestBody/content/application~1json/example',
      'request example/age: expected integer or null, found string',
    ],
    [
      'example-invalid',
      '/paths/~1pets/post/requestBody/content/application~1json/examples/bad/value',
      'request example/name: expected string, found number',
    ],
    [
      'example-invalid',
      '/paths/~1pets/post/responses/201/content/application~1json/example',
      'response 201 example/id: required property is missing',
    ],
    [
      'example-parameter-invalid',
      '/paths/~1pets/post/parameters/0/example',
      'parameter X-Tenant example (value): expected string, found number',
    ],
  ])
  assert.deepEqual(report.unsupported, [{ operation: 'POST /pets', keywords: ['discriminator'] }])
  assert.equal(report.checked, 5)
})

test('requests are checked against the matched operation: content type, body, required parameters', () => {
  const api = normalizeOpenApi('3.0.3', document)
  const requests = [
    {
      id: 'good',
      method: 'POST',
      url: '/pets',
      headers: [
        { key: 'Content-Type', value: 'application/json' },
        { key: 'X-Tenant', value: 't' },
      ],
      bodyRaw: '{"name":"Rex","age":3}',
    },
    {
      id: 'bad-body',
      method: 'POST',
      url: '/pets',
      headers: [
        { key: 'content-type', value: 'application/json' },
        { key: 'X-Tenant', value: 't' },
      ],
      bodyRaw: '{"age":"x"}',
    },
    {
      id: 'bad-type',
      method: 'POST',
      url: '/pets',
      headers: [
        { key: 'Content-Type', value: 'text/plain' },
        { key: 'X-Tenant', value: 't' },
      ],
      bodyRaw: 'hello',
    },
    { id: 'no-body', method: 'POST', url: '/pets', headers: [{ key: 'X-Tenant', value: 't' }] },
    {
      id: 'no-header',
      method: 'POST',
      url: '/pets',
      headers: [{ key: 'Content-Type', value: 'application/json' }],
      bodyRaw: '{"name":"a"}',
    },
    {
      id: 'templated',
      method: 'POST',
      url: '/pets',
      headers: [
        { key: 'Content-Type', value: 'application/json' },
        { key: 'X-Tenant', value: 't' },
      ],
      bodyRaw: '{"name":{{name}},"age":{{age}}}',
    },
    { id: 'no-limit', method: 'GET', url: '/a/b?other=1' },
    { id: 'limit', method: 'GET', url: '/a/b?limit={{limit}}' },
    { id: 'unmatched', method: 'GET', url: '/elsewhere' },
  ]
  const match = matchOperations(api, requests)
  const report = checkRequestsAgainstSpecification(document, match, requests)
  assert.deepEqual(
    report.issues.map((i) => [i.requestId, i.kind]),
    [
      ['bad-body', 'body-invalid'],
      ['bad-body', 'body-invalid'],
      ['bad-type', 'content-type'],
      ['no-body', 'body-invalid'],
      ['no-header', 'missing-parameter'],
      ['no-limit', 'missing-parameter'],
    ]
  )
  assert.match(report.issues[0].message, /Body\/name: required property is missing/)
  assert.equal(report.issues[0].pointer, '/paths/~1pets/post/requestBody/content/application~1json/schema')
  assert.deepEqual(report.unsupported, [{ operation: 'POST /pets', keywords: ['discriminator'] }])
})

test('a body that is not JSON is reported unless it contains variables', () => {
  const api = normalizeOpenApi('3.0.3', document)
  const requests = [
    {
      id: 'x',
      method: 'POST',
      url: '/pets',
      headers: [
        { key: 'Content-Type', value: 'application/json' },
        { key: 'X-Tenant', value: 't' },
      ],
      bodyRaw: '{broken',
    },
  ]
  const report = checkRequestsAgainstSpecification(document, matchOperations(api, requests), requests)
  assert.deepEqual(
    report.issues.map((i) => i.kind),
    ['body-not-json']
  )
})
