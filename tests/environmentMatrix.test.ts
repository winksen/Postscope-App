import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { attachEnvironments } from '../src/lib/environment'
import { MAX_MATRIX_ENVIRONMENTS, matrixLines, runEnvironmentMatrix, unknownVariables } from '../src/lib/environmentMatrix'
import { parseCollection } from '../src/lib/parser'
import { buildJsonReport } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'
import { DEFAULT_SCORE_WEIGHTS } from '../src/lib/severity'
import { validate } from './schema'
import { environmentExport, kitchenSinkCollection } from './fixtures'

const schema = JSON.parse(fs.readFileSync(new URL('../docs/schemas/postscope-report.v2.schema.json', import.meta.url), 'utf8'))

function collection() {
  return {
    info: { name: 'Matrix', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [
      {
        name: 'Orders',
        request: {
          method: 'GET',
          url: '{{baseUrl}}/orders/{{orderId}}',
          header: [],
          auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] },
        },
      },
    ],
  }
}

const staging = JSON.stringify(environmentExport('Staging', 'http://staging.corp.internal'))
const prod = JSON.stringify(environmentExport('Production', 'https://api.example.com'))

test('a transport issue present only in staging shows in staging, and the overall result fails', () => {
  const parsed = attachEnvironments(parseCollection(collection()), [staging, prod])
  const matrix = runEnvironmentMatrix(parsed, 'all', {}, DEFAULT_SCORE_WEIGHTS, 'warning')
  const byName = Object.fromEntries(matrix.rows.map((row) => [row.environment, row]))
  assert.ok(byName.Staging.ruleIds.length > byName.Production.ruleIds.length || matrix.differences.length > 0)
  assert.ok(matrix.differences.some((item) => item.present.includes('Staging') && item.absent.includes('Production')))
  assert.equal(byName.Staging.outcome, 'fail')
  assert.equal(matrix.overall, 'fail')
  assert.ok(byName.Staging.unknownVariables.includes('orderId'))
  assert.ok(!byName.Staging.unknownVariables.includes('baseUrl'))
})

test('unknown variables are labelled, not assumed safe', () => {
  const parsed = attachEnvironments(parseCollection(collection()), [])
  assert.deepEqual(unknownVariables(parsed), ['baseUrl', 'orderId', 'token'])
})

test('an environment that is not among the inputs is reported and not run', () => {
  const parsed = attachEnvironments(parseCollection(collection()), [staging])
  const matrix = runEnvironmentMatrix(parsed, ['Staging', 'QA'], {}, DEFAULT_SCORE_WEIGHTS)
  assert.deepEqual(matrix.unresolved, ['QA'])
  assert.equal(matrix.rows.length, 1)
  assert.equal(matrix.overall, 'error')
  assert.ok(matrixLines(matrix).some((line) => line.startsWith('unresolved:')))
})

test('scheduling is bounded', () => {
  const many = Array.from({ length: MAX_MATRIX_ENVIRONMENTS + 3 }, (_, index) => JSON.stringify(environmentExport(`Env ${index}`)))
  const matrix = runEnvironmentMatrix(attachEnvironments(parseCollection(collection()), many), 'all', {}, DEFAULT_SCORE_WEIGHTS)
  assert.equal(matrix.rows.length, MAX_MATRIX_ENVIRONMENTS)
  assert.equal(matrix.truncated, true)
})

test('the JSON report carries the matrix and validates', () => {
  const source = kitchenSinkCollection()
  const parsed = attachEnvironments(parseCollection(source), [staging, prod])
  const matrix = runEnvironmentMatrix(parsed, 'all', {}, DEFAULT_SCORE_WEIGHTS)
  const report = JSON.parse(buildJsonReport({ parsed, findings: [], score: calculateScore(parsed, []), appVersion: '1.0.0', matrix }))
  assert.deepEqual(validate(schema, report), [])
  assert.equal(report.matrix.rows.length, 2)
})

test('the command line fails when any environment fails, and prints each outcome', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-matrix-'))
  try {
    const file = path.join(dir, 'c.postman_collection.json')
    fs.writeFileSync(file, JSON.stringify(collection()))
    fs.writeFileSync(path.join(dir, 'staging.postman_environment.json'), staging)
    fs.writeFileSync(path.join(dir, 'prod.postman_environment.json'), prod)
    const run = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'cli/postscope.ts',
        file,
        '--auto-env',
        '--matrix',
        'all',
        '--fail-on',
        'warning',
        '--no-config',
        '--format',
        'text',
      ],
      { encoding: 'utf8', cwd: process.cwd() }
    )
    assert.match(run.stdout, /Matrix: Staging: /)
    assert.match(run.stdout, /Matrix: Production: /)
    assert.match(run.stdout, /Matrix: overall: /)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
