import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
// @ts-expect-error plain ES module without type declarations
import { median, percentile, compareToBaseline, TOLERANCES } from '../scripts/benchStats.mjs'

test('median and percentile use the middle and the nearest rank', () => {
  assert.equal(median([5, 1, 3]), 3)
  assert.equal(median([4, 1, 3, 2]), 2.5)
  const nine = [1, 2, 3, 4, 5, 6, 7, 8, 100]
  assert.equal(percentile(nine, 50), 5)
  // With nine samples the 95th percentile is the slowest run.
  assert.equal(percentile(nine, 95), 100)
  assert.equal(percentile([7], 95), 7)
})

test('a deliberately slower or larger run fails its budget and a normal run does not', () => {
  assert.equal(compareToBaseline(5.2, 5, TOLERANCES.default).exceeded, false)
  assert.equal(compareToBaseline(6.5, 5, TOLERANCES.default).exceeded, true)
  assert.equal(compareToBaseline(14, 10, TOLERANCES.p95).exceeded, false)
  assert.equal(compareToBaseline(16, 10, TOLERANCES.p95).exceeded, true)
  assert.equal(compareToBaseline(180, 100, TOLERANCES.memory).exceeded, true)
  assert.equal(compareToBaseline(1, undefined, TOLERANCES.default).exceeded, false)
})

test('the baseline records the typical, slow and memory budgets and the harness discloses its profile', () => {
  const baseline = JSON.parse(fs.readFileSync('scripts/bench-baseline.json', 'utf8')) as { engine: Record<string, number> }
  for (const key of ['parseAuditRatio', 'medianRatio', 'p95Ratio', 'peakRssMB', 'peakHeapMB', 'transferKB'])
    assert.ok(baseline.engine[key] > 0, key)
  const source = fs.readFileSync('scripts/bench.mjs', 'utf8')
  for (const word of ['samples', 'warmupRuns', 'state', 'cpu', 'memoryGB']) assert.match(source, new RegExp(word), word)
})
