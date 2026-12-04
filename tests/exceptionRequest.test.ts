import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exceptionInForce, validateExceptionRequest } from '../src/lib/exceptionRequest'

const id = 'fo1_' + 'a'.repeat(24)
const good = { workflowIds: [id], justification: 'Compensating control: the gateway strips this header.', expires: '2026-06-30' }

test('a complete request is accepted and normalized', () => {
  const { request, problems } = validateExceptionRequest({ ...good, attachments: ['https://tracker.example.com/RISK-1?x=1'] }, '2026-01-10')
  assert.deepEqual(problems, [])
  assert.deepEqual(request?.attachments, ['https://tracker.example.com/RISK-1'])
  assert.deepEqual(request?.workflowIds, [id])
})

test('missing rationale, broad scope and invalid expiry are all refused with every reason', () => {
  const bad = validateExceptionRequest({ workflowIds: [], justification: 'ok', expires: '2024-01-01' }, '2026-01-10')
  assert.equal(bad.request, undefined)
  assert.equal(bad.problems.length, 3)
  assert.match(bad.problems.join(' '), /Name the findings/)
  assert.match(bad.problems.join(' '), /at least 20 characters/)
  assert.match(bad.problems.join(' '), /future day/)
  assert.match(
    validateExceptionRequest(
      { ...good, workflowIds: Array.from({ length: 21 }, (_, i) => 'fo1_' + i.toString(16).padStart(24, '0')) },
      '2026-01-10'
    ).problems.join(),
    /at most 20/
  )
  assert.match(validateExceptionRequest({ ...good, workflowIds: ['*'] }, '2026-01-10').problems.join(), /workflow id/)
  assert.match(validateExceptionRequest({ ...good, expires: '2030-01-01' }, '2026-01-10').problems.join(), /365 days/)
  assert.match(validateExceptionRequest({ ...good, expires: '2026-02-30' }, '2026-01-10').problems.join(), /real date/)
  assert.match(validateExceptionRequest({ ...good, expires: undefined }, '2026-01-10').problems.join(), /expiry date is required/)
  assert.match(
    validateExceptionRequest({ ...good, justification: '<b>this is long enough but markup</b>' }, '2026-01-10').problems.join(),
    /plain text/
  )
  assert.match(validateExceptionRequest({ ...good, attachments: ['http://x.example.com'] }, '2026-01-10').problems.join(), /https/)
})

test('only an approved exception before its expiry day is in force', () => {
  assert.equal(exceptionInForce('requested', '2026-06-30', '2026-01-10'), false)
  assert.equal(exceptionInForce('approved', '2026-06-30', '2026-06-30'), true)
  assert.equal(exceptionInForce('approved', '2026-06-30', '2026-07-01'), false)
  assert.equal(exceptionInForce('revoked', '2026-06-30', '2026-01-10'), false)
})
