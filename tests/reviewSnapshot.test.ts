import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digestOfFingerprints, reviewGate, snapshotDigest, staleReasons, type ReviewSnapshot } from '../src/lib/reviewSnapshot'

const snap: ReviewSnapshot = {
  collectionId: 'c1',
  revision: 3,
  contentHash: 'aa',
  environmentsDigest: 'bb',
  policyVersion: 2,
  policyDigest: 'cc',
  rulesetDigest: 'dd',
  findingsDigest: digestOfFingerprints(['x', 'y']),
}

test('a snapshot digest changes with any bound input', () => {
  const base = snapshotDigest(snap)
  assert.equal(snapshotDigest({ ...snap }), base)
  for (const key of Object.keys(snap) as Array<keyof ReviewSnapshot>) {
    assert.notEqual(snapshotDigest({ ...snap, [key]: typeof snap[key] === 'number' ? 99 : 'changed' }), base, key)
  }
  assert.equal(digestOfFingerprints(['y', 'x']), digestOfFingerprints(['x', 'y']))
})

test('only an approval of exactly the current snapshot passes, and the newest decision wins', () => {
  const approve = { id: 'a', decision: 'approve' as const, reviewer: 'r', at: 10, snapshot: snap }
  assert.equal(reviewGate([], snap).pass, false)
  assert.equal(reviewGate([approve], snap).pass, true)
  assert.deepEqual(staleReasons(snap, { ...snap, contentHash: 'zz', policyDigest: 'yy' }), [
    'the collection content changed',
    'the project policy changed',
  ])
  assert.match(reviewGate([approve], { ...snap, revision: 4 }).reason, /newer revision/)
  assert.equal(reviewGate([approve, { ...approve, id: 'b', decision: 'reject', at: 20 }], snap).pass, false)
  assert.equal(reviewGate([{ ...approve, id: 'b', decision: 'reject', at: 5 }, approve], snap).pass, true)
})
