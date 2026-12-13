import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { measure, METRICS, overBudget, summarize, type Budgets, type Metric, type Summary } from '../scripts/budgets'
import { cleanCollection } from './fixtures'

const budgets = JSON.parse(readFileSync(new URL('../scripts/budgets.json', import.meta.url), 'utf8')) as Budgets
const flat = (value: number) => Object.fromEntries(METRICS.map((metric) => [metric, { p50: value, p95: value }])) as Record<Metric, Summary>

test('every metric has a limit and the limits have a stated reason', () => {
  for (const metric of METRICS) assert.ok(budgets.limits[metric] > 0, metric)
  assert.ok(budgets.reason.length > 20)
})

test('a seeded regression fails the budget it belongs to and no other', () => {
  const result = flat(0)
  result.export = { p50: budgets.limits.export * 2, p95: 0 }
  const failures = overBudget({ fixture: result }, budgets)
  assert.equal(failures.length, 1)
  assert.match(failures[0], /fixture export/)
})

test('a small input is measured on every metric', async () => {
  const result = await measure(JSON.stringify(cleanCollection()), 2, 10)
  for (const metric of METRICS) assert.ok(result[metric].p95 >= result[metric].p50, metric)
  assert.deepEqual(summarize([3, 1, 2]), { p50: 2, p95: 3 })
})
