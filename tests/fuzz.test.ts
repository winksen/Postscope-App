import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { runAudit } from '../src/lib/auditor'
import { parseBru } from '../src/lib/bruno/parse'
import { parseCustomRules } from '../src/lib/customRules'
import { parseEnvironment } from '../src/lib/environment'
import { findJwts, inspectJwt } from '../src/lib/iam/jwt'
import { normalizeOpenApi } from '../src/lib/openapi/normalize'
import { parseOpenApiText } from '../src/lib/openapi/parse'
import { parseCollection } from '../src/lib/parser'
import { redactCollection } from '../src/lib/redaction'
import { createRepairPlan } from '../src/lib/repairEngine'
import { buildJsonReport, buildSarifReport } from '../src/lib/reportExport'
import { findScriptSecrets } from '../src/lib/scriptSecrets'
import { calculateScore } from '../src/lib/scorer'
import { environmentExport, kitchenSinkCollection } from './fixtures'

/**
 * Seeded mutation fuzzing: the same seed always gives the same inputs, so a failure can be replayed. A parser may refuse
 * an input with an ordinary Error. It may not crash with a programming error, overflow the stack or take longer than
 * the budget. No input is executed and nothing uses the network.
 */
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 150)
const SEED = Number(process.env.FUZZ_SEED ?? 20261213)
const BUDGET_MS = 5000

function random(seed: number) {
  let state = seed >>> 0
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

const HOSTILE: unknown[] = [
  null,
  true,
  0,
  -1,
  1e308,
  '',
  ' ',
  '{{',
  '}}',
  '<a><b></a>',
  '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]><x>&y;</x>',
  '__proto__',
  'constructor',
  '\u0000‮\ud800',
  'a'.repeat(20_000),
  `${'['.repeat(5000)}${']'.repeat(5000)}`,
  'eyJhbGciOiJub25lIn0.eyJleHAiOiJ4In0.',
  'https://user:pass@[::1]:99999/%zz',
  [],
  {},
  [[[[[[]]]]]],
  { toString: 1 },
]

/** Replaces, removes, duplicates or deepens one random node of a copy. */
function mutate(value: unknown, next: (below: number) => number): unknown {
  const copy = JSON.parse(JSON.stringify(value)) as unknown
  const slots: { holder: Record<string, unknown>; key: string }[] = []
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    for (const key of Object.keys(node)) {
      slots.push({ holder: node as Record<string, unknown>, key })
      walk((node as Record<string, unknown>)[key])
    }
  }
  walk(copy)
  for (let change = 1 + next(6); change > 0 && slots.length; change -= 1) {
    const { holder, key } = slots[next(slots.length)]
    const kind = next(4)
    if (kind === 0) delete holder[key]
    else if (kind === 1) holder[key] = [holder[key], holder[key]]
    else holder[key] = JSON.parse(JSON.stringify(HOSTILE[next(HOSTILE.length)]))
  }
  return copy
}

function mutateText(text: string, next: (below: number) => number): string {
  let result = text
  for (let change = 1 + next(4); change > 0; change -= 1) {
    const at = next(result.length + 1)
    const chosen = HOSTILE[next(HOSTILE.length)]
    const piece = (typeof chosen === 'string' ? chosen : JSON.stringify(chosen)).slice(0, 200)
    result = result.slice(0, at) + (next(2) ? piece : '') + result.slice(at + next(40))
  }
  return result
}

const PROGRAMMING = [TypeError, RangeError, ReferenceError]

function fuzz(name: string, input: (next: (below: number) => number) => unknown, work: (value: never) => unknown) {
  test(`${name} survives ${ROUNDS} mutated inputs`, () => {
    const next = random(SEED)
    for (let round = 0; round < ROUNDS; round += 1) {
      const value = input(next)
      const start = performance.now()
      try {
        work(value as never)
      } catch (error) {
        assert.ok(
          error instanceof Error && !PROGRAMMING.some((type) => error instanceof type),
          `seed ${SEED}, round ${round}: ${error instanceof Error ? error.stack : String(error)}`
        )
      }
      const elapsed = performance.now() - start
      assert.ok(elapsed < BUDGET_MS, `seed ${SEED}, round ${round}: ${elapsed.toFixed(0)} ms`)
    }
  })
}

const audit = (json: never) => runAudit(parseCollection(json))
fuzz('Postman collection and audit', (next) => mutate(kitchenSinkCollection(), next), audit)
fuzz(
  'environment file',
  (next) => mutate(environmentExport(), next),
  (json: never) => parseEnvironment(json)
)

fuzz(
  'repair plan and reports',
  (next) => mutate(kitchenSinkCollection(), next),
  (json: never) => {
    const parsed = parseCollection(json)
    const findings = runAudit(parsed)
    createRepairPlan(json, parsed, findings)
    redactCollection(json)
    const context = { parsed, findings, score: calculateScore(parsed, findings), appVersion: 'fuzz' }
    buildJsonReport(context)
    buildSarifReport(context)
  }
)

const openapi = readFileSync('tests/fixtures/openapi/petstore.yaml', 'utf8')
fuzz(
  'OpenAPI text',
  (next) => mutateText(openapi, next),
  (text: never) => {
    const parsed = parseOpenApiText(text)
    if (parsed.ok) normalizeOpenApi(parsed.version, parsed.document)
  }
)

const bru = readFileSync('tests/fixtures/bruno/collection.bru', 'utf8')
fuzz(
  'Bruno file',
  (next) => mutateText(bru, next),
  (text: never) => parseBru('collection.bru', text)
)

const token = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIiwiZXhwIjoxODAwMDAwMDAwLCJhdWQiOiJhIn0.c2ln'
fuzz(
  'JWT inspection',
  (next) => mutateText(token, next),
  (text: never) => inspectJwt(text)
)

const rules = JSON.parse(readFileSync('examples/rule-packs/starter.json', 'utf8')) as unknown
fuzz(
  'declarative rules',
  (next) => mutate(rules, next),
  (json: never) => parseCustomRules(json)
)

test('a valid input is still handled after the hostile ones', () => {
  assert.ok(audit(kitchenSinkCollection() as never).length > 0)
})

test('a long word in a script or a value does not take quadratic time', () => {
  for (const text of ['a'.repeat(200_000), 'eyJ'.repeat(60_000)]) {
    const start = performance.now()
    findScriptSecrets(text)
    findJwts(text)
    assert.ok(performance.now() - start < 2000, text.slice(0, 6))
  }
})
