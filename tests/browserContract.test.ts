import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compareWithContract } from '../src/lib/openapi/browserContract'
import { parseOpenApiText } from '../src/lib/openapi/parse'
import { parseCollection } from '../src/lib/parser'
import { runAuditDetailed } from '../src/lib/auditor'

const PETSTORE_YAML = readFileSync('tests/fixtures/openapi/petstore.yaml', 'utf8')
const SERVER = 'https://api.example.com/v1'
const collection = () => parseCollection(JSON.parse(readFileSync('tests/fixtures/openapi/petstore.postman_collection.json', 'utf8')))

test('matches a collection with a bound base URL', () => {
  const parsed = collection()
  const result = compareWithContract(PETSTORE_YAML, parsed, { baseUrl: SERVER })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.match.matches.length, 2)
  assert.deepEqual(
    result.match.matches.map((match) => [match.url, match.status, match.operation]),
    [
      ['{{baseUrl}}/pets', 'exact', 'GET /pets'],
      ['{{baseUrl}}/pets/42', 'exact', 'GET /pets/{petId}'],
    ]
  )
  assert.deepEqual(result.match.unboundVariables, [])
  assert.deepEqual(result.match.uncovered, ['POST /pets'])
  // The document requires a bearer token; "Get pet" sends none.
  assert.deepEqual(
    result.drift.drifts.map((drift) => [drift.operation, drift.kind]),
    [['GET /pets/{petId}', 'missing-auth']]
  )
  assert.equal(result.drift.consistent, 1)
  assert.equal(typeof result.examples.checked, 'number')
  // The local reference to a parameter is not resolved and is listed.
  assert.ok(result.diagnostics.some((line) => /reference/.test(line)))
})

test('unbound variables are named', () => {
  const result = compareWithContract(PETSTORE_YAML, collection(), {})
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.match.unboundVariables, ['baseUrl'])
  assert.equal(result.match.counts.unmatched, 2)
})

test('local references to other files are listed in diagnostics', () => {
  const text = PETSTORE_YAML.replace("$ref: '#/components/parameters/Trace'", "$ref: './common.yaml#/components/parameters/Trace'")
  const result = compareWithContract(text, collection(), { baseUrl: SERVER })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.ok(result.diagnostics.some((line) => line.includes('./common.yaml#/components/parameters/Trace')))
})

test('Swagger 2 and network refs are refused or listed', () => {
  const swagger = 'swagger: "2.0"\ninfo:\n  title: Old\n  version: "1"\npaths: {}\n'
  const swaggerResult = compareWithContract(swagger, collection(), {})
  const swaggerParse = parseOpenApiText(swagger)
  assert.equal(swaggerResult.ok, false)
  assert.equal(swaggerParse.ok, false)
  if (swaggerResult.ok || swaggerParse.ok) return
  assert.equal(swaggerResult.message, swaggerParse.problem)
  assert.match(swaggerResult.message, /Swagger 2\.0/)

  const network = PETSTORE_YAML.replace("$ref: '#/components/parameters/Trace'", "$ref: 'https://example.com/common.yaml#/Trace'")
  const networkResult = compareWithContract(network, collection(), {})
  const networkParse = parseOpenApiText(network)
  assert.equal(networkResult.ok, false)
  assert.equal(networkParse.ok, false)
  if (networkResult.ok || networkParse.ok) return
  assert.equal(networkResult.message, networkParse.problem)
  assert.match(networkResult.message, /network address/)
})

test('does not change findings', () => {
  const parsed = collection()
  const before = structuredClone(runAuditDetailed(parsed))
  const parsedBefore = structuredClone(parsed)
  const result = compareWithContract(PETSTORE_YAML, parsed, { baseUrl: SERVER })
  assert.equal(result.ok, true)
  assert.deepEqual(parsed, parsedBefore)
  assert.deepEqual(runAuditDetailed(parsed), before)
})
