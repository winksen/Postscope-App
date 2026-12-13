import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { runAudit } from '../src/lib/auditor'
import { compareCollections } from '../src/lib/compare'
import { parseCollection } from '../src/lib/parser'
import { calculateScore } from '../src/lib/scorer'

/** `count` requests with one method and URL, and ids that differ on the two sides. */
function side(count: number, prefix: string) {
  const parsed = parseCollection({
    info: { name: 'c' },
    item: Array.from({ length: count }, (_, index) => ({
      name: `${prefix}${index}`,
      request: { method: 'GET', url: 'https://api.example.test/items' },
    })),
  })
  const findings = runAudit(parsed, { disabledRules: [] }).slice(0, 0)
  return { parsed, findings, score: calculateScore(parsed, findings) }
}

test('many requests with one URL stay ambiguous and compare in roughly linear time', () => {
  const time = (count: number) => {
    const before = side(count, 'a')
    const after = side(count, 'b')
    const start = performance.now()
    const comparison = compareCollections(before, after)
    const elapsed = performance.now() - start
    assert.equal(comparison.ambiguous.length, 1)
    return elapsed
  }
  time(500)
  const small = time(2000)
  const large = time(16_000)
  // Eight times the input: quadratic work would be about 64 times as long.
  assert.ok(large < Math.max(small, 20) * 32, `${small.toFixed(0)} ms then ${large.toFixed(0)} ms`)
})
