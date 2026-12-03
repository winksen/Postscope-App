import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FINDING_STATUSES, allowedTransitions, canTransition, statusAfterScan } from '../src/lib/findingLifecycle'

test('people never choose verified resolved, and every other move is explicit', () => {
  for (const from of FINDING_STATUSES) assert.equal(canTransition(from, 'verified_resolved'), false)
  assert.deepEqual([...allowedTransitions('open')], ['in_progress', 'accepted_risk'])
  assert.equal(canTransition('verified_resolved', 'open'), true)
  assert.equal(canTransition('verified_resolved', 'accepted_risk'), false)
})

test('a scan verifies what disappeared and reopens what came back', () => {
  assert.equal(statusAfterScan('in_progress', true, false), 'verified_resolved')
  assert.equal(statusAfterScan('accepted_risk', true, false), 'verified_resolved')
  assert.equal(statusAfterScan('verified_resolved', false, true), 'open')
  assert.equal(statusAfterScan('accepted_risk', true, true), 'accepted_risk')
  assert.equal(statusAfterScan('open', false, false), 'open')
})
