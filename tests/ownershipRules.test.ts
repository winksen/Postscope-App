import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseOwnershipRules, previewOwnership, resolveOwner } from '../src/lib/ownershipRules'

const team = (group: string) => ({ group })
const rules = parseOwnershipRules([
  { id: 'all-billing', collection: 'Billing*', owner: team('billing') },
  { id: 'refunds', collection: 'Billing*', folder: 'Refunds*', owner: team('payments') },
  { id: 'refund-create', collection: 'Billing*', folder: 'Refunds*', request: 'Create*', owner: team('refund-api') },
])

test('the most specific rule wins whatever the order of the list', () => {
  const path = ['Billing API', 'Refunds', 'Create refund']
  const outcome = resolveOwner(rules, path)
  assert.equal(outcome.kind, 'matched')
  if (outcome.kind === 'matched') {
    assert.equal(outcome.rule, 'refund-create')
    assert.deepEqual(outcome.considered, ['refund-create', 'refunds', 'all-billing'])
  }
  const reversed = resolveOwner([...rules].reverse(), path)
  assert.equal(reversed.kind === 'matched' && reversed.rule, 'refund-create')
  assert.equal((resolveOwner(rules, ['Billing API', 'Invoices', 'List']) as { rule: string }).rule, 'all-billing')
})

test('an explicit priority outranks specificity, and a tie between owners is ambiguous', () => {
  const withPriority = parseOwnershipRules([
    { id: 'broad', collection: '*', owner: team('platform'), priority: 10 },
    { id: 'narrow', collection: 'Billing*', request: 'Create*', owner: team('billing') },
  ])
  assert.equal((resolveOwner(withPriority, ['Billing', 'Create']) as { rule: string }).rule, 'broad')
  const tie = parseOwnershipRules([
    { id: 'a', request: 'Create*', owner: team('one') },
    { id: 'b', request: 'Create*', owner: team('two') },
    { id: 'c', request: 'Create*', owner: team('two') },
  ])
  const outcome = resolveOwner(tie, ['Billing', 'Create'])
  assert.equal(outcome.kind, 'ambiguous')
  assert.equal(resolveOwner(tie.slice(0, 2), ['Billing', 'Create']).kind, 'ambiguous')
  assert.equal(resolveOwner(tie.slice(1), ['Billing', 'Create']).kind, 'matched', 'the same owner twice is not ambiguous')
})

test('unmatched and unknown paths are explained, and manual owners are kept', () => {
  const preview = previewOwnership(rules, [
    { workflowId: 'w1', path: ['Billing API', 'Refunds', 'Create refund'] },
    { workflowId: 'w2', path: ['Other', 'Thing'] },
    { workflowId: 'w3' },
    { workflowId: 'w4', path: ['Billing API', 'Invoices', 'List'], current: { type: 'group', group: 'someone' }, currentSource: 'manual' },
    { workflowId: 'w5', path: ['Billing API', 'Invoices', 'List'], current: { type: 'group', group: 'billing' }, currentSource: 'rule' },
    { workflowId: 'w6', path: ['Billing API', 'Invoices', 'List'], current: { type: 'group', group: 'old' }, currentSource: 'rule' },
  ])
  assert.deepEqual(
    preview.changes.map((c) => [c.workflowId, c.rule]),
    [
      ['w1', 'refund-create'],
      ['w6', 'all-billing'],
    ]
  )
  assert.deepEqual(preview.unmatched, ['w2', 'w3'])
  assert.equal(preview.keptManual, 1)
  assert.equal(preview.unchanged, 1)
})

test('rules are validated', () => {
  assert.throws(() => parseOwnershipRules([{ id: 'x', owner: team('a') }]), /at least one/)
  assert.throws(() => parseOwnershipRules([{ id: 'X Y', collection: 'a', owner: team('a') }]), /slug/)
  assert.throws(
    () =>
      parseOwnershipRules([
        { id: 'x', collection: 'a', owner: team('a') },
        { id: 'x', collection: 'b', owner: team('a') },
      ]),
    /used twice/
  )
  assert.throws(() => parseOwnershipRules([{ id: 'x', collection: 'a' }]), /owner/)
  assert.throws(() => parseOwnershipRules([{ id: 'x', collection: 'a', owner: team('a'), priority: 1000 }]), /priority/)
})
