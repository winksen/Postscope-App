import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectionTrends, type TrendScan } from '../src/lib/trends'

const DAY = 86_400_000
const scan = (day: number, fingerprints: string[], extra: Partial<TrendScan> = {}): TrendScan => ({
  id: `s${day}`,
  receivedAt: day * DAY,
  trust: 'verified',
  collection: 'payments',
  policy: { digest: 'strict', mode: 'governed' },
  rulesetDigest: 'rules-1',
  complete: true,
  score: 100 - fingerprints.length * 10,
  findings: fingerprints.map((fingerprint) => ({ fingerprint, severity: 'warning' as const })),
  ...extra,
})

test('new and resolved are counted between complete scans made the same way', () => {
  const [trend] = collectionTrends([scan(1, ['a', 'b']), scan(3, ['b', 'c'])], 5 * DAY)
  assert.deepEqual([trend.points[0].notCompared, trend.points[0].newOccurrences], ['first_scan', null])
  assert.deepEqual([trend.points[1].newOccurrences, trend.points[1].resolvedOccurrences], [1, 1])
  assert.equal(trend.latestAgeDays, 2)
  assert.deepEqual(trend.openAgeDays, { oldest: 4, median: 2 })
  // Days without a scan have no point.
  assert.equal(trend.points.length, 2)
})

test('a weaker policy is a policy change, not a resolution', () => {
  const [trend] = collectionTrends([scan(1, ['a', 'b']), scan(2, [], { policy: { digest: 'loose', mode: 'open' } })], 2 * DAY)
  assert.deepEqual([trend.points[1].notCompared, trend.points[1].resolvedOccurrences], ['policy_changed', null])
  assert.notEqual(trend.points[0].cohort, trend.points[1].cohort)
})

test('a partial scan resolves nothing and is not the reference for the next one', () => {
  const [trend] = collectionTrends([scan(1, ['a', 'b']), scan(2, [], { complete: false }), scan(3, ['a', 'b'])], 3 * DAY)
  assert.deepEqual([trend.points[1].notCompared, trend.points[1].resolvedOccurrences], ['partial_analysis', null])
  assert.deepEqual([trend.points[2].newOccurrences, trend.points[2].resolvedOccurrences], [0, 0])
})
