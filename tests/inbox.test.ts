import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inboxQueryFromParams, inboxQueryToParams, parseInboxQuery, staleParts } from '../src/lib/inboxQuery'

test('queries validate, round trip through a deep link and reject unknown filters', () => {
  const query = parseInboxQuery({
    owner: { group: 'billing' },
    status: ['open', 'open', 'in_progress'],
    severity: ['critical'],
    rule: ['MISSING_AUTH'],
    preset: 'overdue',
  })
  assert.deepEqual(query.status, ['open', 'in_progress'])
  assert.deepEqual(inboxQueryFromParams(inboxQueryToParams(query)), query)
  assert.deepEqual(inboxQueryFromParams(new URLSearchParams('owner=me&preset=new')), { owner: 'me', preset: 'new' })
  assert.throws(() => parseInboxQuery({ colour: 'red' }), /Unknown filter/)
  assert.throws(() => parseInboxQuery({ status: ['done'] }), /status/)
  assert.throws(() => parseInboxQuery({ preset: 'everything' }), /preset/)
  assert.throws(() => parseInboxQuery({ owner: 'nobody' }), /owner/)
  assert.deepEqual(parseInboxQuery(undefined), {})
})

test('a view that refers to removed things says so', () => {
  const stale = staleParts({ owner: { subject: 'gone@example.com' }, rule: ['NOT_A_RULE'] }, [{ subject: 'dev@example.com' }])
  assert.equal(stale.length, 2)
  assert.match(stale.join(' '), /no longer a member/)
  assert.deepEqual(staleParts({ owner: { group: 'g' } }, [{ group: 'g' }]), [])
})
