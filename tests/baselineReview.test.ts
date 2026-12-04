import { test } from 'node:test'
import assert from 'node:assert/strict'
import { baselineReviewLines, compareBaselines, BLANKET_ABSOLUTE } from '../src/lib/baselineReview'

const entry = (n: number, ruleId = 'MISSING_AUTH') => ({ fingerprint: n.toString(16).padStart(64, '0'), ruleId })

test('a change lists what is newly accepted, removed and accepted again', () => {
  const change = compareBaselines([entry(1), entry(2)], [entry(2), entry(3, 'GET_WITH_BODY'), entry(4)], new Set([entry(4).fingerprint]))
  assert.deepEqual(
    change.added.map((e) => e.fingerprint),
    [entry(3).fingerprint, entry(4).fingerprint]
  )
  assert.deepEqual(
    change.removed.map((e) => e.fingerprint),
    [entry(1).fingerprint]
  )
  assert.deepEqual(
    change.reappearing.map((e) => e.fingerprint),
    [entry(4).fingerprint]
  )
  assert.equal(change.unchanged, 1)
  assert.deepEqual(change.addedByRule, { GET_WITH_BODY: 1, MISSING_AUTH: 1 })
  assert.equal(change.blanket, false)
  assert.match(baselineReviewLines(change).join('\n'), /Newly accepted: 2 \(GET_WITH_BODY x1, MISSING_AUTH x1\)/)
})

test('a blanket regeneration is flagged as a policy decision', () => {
  const many = Array.from({ length: BLANKET_ABSOLUTE + 1 }, (_, i) => entry(i + 100))
  assert.equal(compareBaselines([], many).blanket, true)
  assert.equal(
    compareBaselines(
      [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6)],
      [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7), entry(8), entry(9), entry(10), entry(11)]
    ).blanket,
    true,
    'more than half of the baseline'
  )
  assert.equal(compareBaselines([entry(1), entry(2)], [entry(1), entry(2), entry(3)]).blanket, false)
  assert.match(baselineReviewLines(compareBaselines([], many)).join('\n'), /needs a reviewer/)
})
