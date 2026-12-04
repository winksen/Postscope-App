import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { MAX_NODES, MAX_OPENAPI_BYTES, parseOpenApiText } from '../src/lib/openapi/parse'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'

const read = (name: string) => fs.readFileSync(`tests/fixtures/openapi/${name}`, 'utf8')
const normalized = (text: string) => {
  const result = parseOpenApiText(text)
  assert.ok(result.ok, result.ok ? '' : result.problem)
  return result.ok ? normalizeOpenApi(result.version, result.document) : null
}
const problem = (text: string) => {
  const result = parseOpenApiText(text)
  assert.equal(result.ok, false)
  return result.ok ? '' : result.problem
}

test('equivalent JSON and YAML documents give the same normalized operations', () => {
  const fromYaml = normalized(read('petstore.yaml'))
  const fromJson = normalized(read('petstore.json'))
  assert.deepEqual(fromYaml, fromJson)
  assert.equal(parseOpenApiText(read('petstore.yaml')).ok && (parseOpenApiText(read('petstore.yaml')) as { format: string }).format, 'yaml')
  assert.equal((parseOpenApiText(read('petstore.json')) as { format: string }).format, 'json')
  assert.deepEqual(
    fromYaml?.operations.map((op) => `${op.method} ${op.path}`),
    ['GET /pets', 'POST /pets', 'GET /pets/{petId}']
  )
})

test('normalization merges path level parameters, security inheritance and unresolved references', () => {
  const api = normalized(read('petstore.yaml'))
  assert.ok(api)
  const [list, create, get] = api.operations
  assert.deepEqual(list.security, ['bearerAuth'], 'the document level requirement is inherited')
  assert.deepEqual(create.security, [], 'an explicit empty list means no authentication')
  assert.deepEqual(
    get.parameters.map((p) => `${p.in}:${p.name}:${p.required}`),
    ['path:petId:true', 'query:expand:false']
  )
  assert.equal(get.unresolvedRefs, 1)
  assert.ok(api.diagnostics.some((line) => /1 parameter reference\(s\) were not resolved/.test(line)))
  assert.deepEqual(api.servers, ['https://api.example.com/v1'])
  assert.deepEqual(api.securitySchemes, [{ name: 'bearerAuth', type: 'http', scheme: 'bearer' }])
})

test('unsupported and unclear versions fail with a clear message', () => {
  assert.match(problem('swagger: "2.0"\npaths: {}\n'), /Swagger 2.0 .* not supported/)
  assert.match(problem('openapi: 3.0\npaths: {}\n'), /must be text such as "3.0.3"/)
  assert.match(problem('openapi: "4.0.0"\npaths: {}\n'), /4.0.0 is not supported/)
  assert.match(problem('paths: {}\n'), /no "openapi" version/)
  assert.match(problem('- a\n- b\n'), /object at the top level/)
  assert.ok(parseOpenApiText('openapi: "3.1.0"\npaths: {}\n').ok)
})

test('executable and custom YAML tags are rejected, and nothing is executed', () => {
  assert.match(problem('openapi: "3.0.3"\nx: !!js/function "function(){ throw 1 }"\npaths: {}\n'), /not valid/)
  assert.match(problem('openapi: "3.0.3"\nx: !!python/object/apply:os.system ["echo"]\npaths: {}\n'), /not valid/)
  assert.match(problem('openapi: "3.0.3"\nx: !custom value\npaths: {}\n'), /not valid/)
})

test('duplicate keys, bad syntax and an empty document are errors', () => {
  assert.match(problem('openapi: "3.0.3"\npaths: {}\npaths: {}\n'), /not valid/)
  assert.match(problem('openapi: "3.0.3"\n  bad: : indent\n'), /not valid/)
  assert.match(problem('{"openapi": "3.0.3",'), /JSON is not valid/)
  assert.match(problem('   \n'), /empty/)
})

test('an alias bomb is refused by its expanded size, not read into memory', () => {
  const lines = ['openapi: "3.0.3"', 'paths: {}', 'x-a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol","lol"]']
  let previous = 'a'
  for (let level = 0; level < 8; level += 1) {
    const name = `b${level}`
    lines.push(`x-${name}: &${name} [${Array(10).fill(`*${previous}`).join(',')}]`)
    previous = name
  }
  assert.match(problem(lines.join('\n')), /expands to more than/)
  assert.ok(MAX_NODES > 0)
})

test('a circular alias and excessive nesting are refused', () => {
  assert.match(problem('openapi: "3.0.3"\npaths: {}\nx: &a\n  child: *a\n'), /circular alias/)
  assert.match(problem(`openapi: "3.0.3"\npaths: {}\nx: ${'['.repeat(80)}${']'.repeat(80)}\n`), /nested more than 64/)
  assert.match(problem(`openapi: "3.0.3"\npaths: {}\nx: ${'['.repeat(150)}${']'.repeat(150)}\n`), /nesting exceeded/)
})

test('a document over the size limit is refused before it is parsed', () => {
  assert.match(problem(`openapi: "3.0.3"\n# ${'x'.repeat(MAX_OPENAPI_BYTES)}\n`), /larger than/)
})

test('references to network addresses are refused and local references are kept unresolved', () => {
  assert.match(
    problem('openapi: "3.0.3"\npaths:\n  /a:\n    get:\n      parameters:\n        - $ref: "https://evil.example/p.yaml#/x"\n'),
    /network address/
  )
  assert.match(
    problem('openapi: "3.0.3"\npaths:\n  /a:\n    get:\n      parameters:\n        - $ref: "//evil.example/p.yaml"\n'),
    /network address/
  )
  const local = normalized('openapi: "3.0.3"\npaths:\n  /a:\n    get:\n      parameters:\n        - $ref: "./params.yaml#/x"\n')
  assert.equal(local?.operations[0].unresolvedRefs, 1)
})

test('YAML scalars follow the core schema: dates stay text and merge keys are not expanded', () => {
  const result = parseOpenApiText('openapi: "3.0.3"\ninfo:\n  title: T\n  x-released: 2024-01-31\npaths: {}\n')
  assert.ok(result.ok)
  if (result.ok) assert.equal((result.document.info as Record<string, unknown>)['x-released'], '2024-01-31')
  const merged = parseOpenApiText('openapi: "3.0.3"\npaths: {}\nx-base: &b {a: 1}\nx-child:\n  <<: *b\n  c: 2\n')
  assert.ok(merged.ok)
  if (merged.ok) assert.deepEqual(merged.document['x-child'], { '<<': { a: 1 }, c: 2 })
})
