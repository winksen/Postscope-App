import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTeamReport, teamReportJson, teamReportMarkdown } from '../src/lib/teamReport'
import type { OccurrenceRecord } from '../src/lib/occurrenceReconcile'
import type { ReviewSnapshot } from '../src/lib/reviewSnapshot'

const NOW = new Date('2026-03-10T12:00:00Z')
const snapshot = (revision = 3): ReviewSnapshot => ({
  collectionId: 'c1',
  revision,
  contentHash: 'h'.repeat(32),
  environmentsDigest: 'e'.repeat(32),
  policyVersion: 2,
  policyDigest: 'p'.repeat(16),
  rulesetDigest: 'r'.repeat(16),
  findingsDigest: 'f'.repeat(32),
})
const record = (n: number, extra: Partial<OccurrenceRecord> = {}): OccurrenceRecord => ({
  workflowId: `wf${String(n).padStart(10, '0')}`,
  fingerprint: `fp${n}`,
  ruleId: n % 2 ? 'HARDCODED_PASSWORD' : 'MISSING_AUTH',
  requestId: `Billing/Charge ${n}`,
  location: 'body',
  firstRevision: 1,
  lastRevision: 3,
  present: true,
  status: 'open',
  ...extra,
})
const input = (occurrences: OccurrenceRecord[], extra: Record<string, unknown> = {}) => ({
  projectId: 'prj_0123456789abcdef',
  collectionId: 'c1',
  revision: 3,
  current: snapshot(),
  occurrences,
  exceptions: [],
  gate: { pass: false, reason: 'no review decision exists for this collection' },
  collectionName: 'Billing Acme',
  generatedAt: NOW,
  ...extra,
})

test('every summary count is the length of a list the reader can inspect', () => {
  const records = [
    record(1, { owner: { type: 'user', subject: 'ana@corp.example' }, dueDate: '2026-03-01' }),
    record(2),
    record(3, { status: 'accepted_risk' }),
    record(4, { present: false, status: 'verified_resolved' }),
  ]
  const exceptions = [
    {
      id: 'ex1',
      state: 'approved' as const,
      expires: '2026-03-20',
      requestedBy: 'dev@corp.example',
      decidedBy: 'rev@corp.example',
      workflowIds: [records[2].workflowId],
    },
  ]
  const report = buildTeamReport(input(records, { exceptions }))
  assert.equal(report.summary.unresolved, report.unresolved.length)
  assert.equal(report.summary.acceptedWithException, report.acceptedRisks.length)
  assert.equal(report.summary.unresolved, 2, 'a resolved occurrence is not listed')
  assert.equal(
    Object.values(report.summary.bySeverity).reduce((a, b) => a + b, 0),
    report.unresolved.length
  )
  assert.equal(report.summary.unowned, report.unresolved.filter((item) => !item.owner).length)
  assert.equal(report.summary.overdue, 1)
  assert.equal(report.summary.exceptionsExpiringSoon, 1)
  assert.equal(report.acceptedRisks[0].exceptionId, 'ex1')
  assert.ok(report.nextActions.some((action) => /overdue/.test(action)))
})

test('an accepted status without an approved exception in force is reported as unresolved', () => {
  const lapsed = [{ id: 'ex1', state: 'approved' as const, expires: '2026-03-09', requestedBy: 'a', workflowIds: ['wf0000000003'] }]
  const requested = [{ id: 'ex2', state: 'requested' as const, expires: '2027-01-01', requestedBy: 'a', workflowIds: ['wf0000000003'] }]
  for (const exceptions of [lapsed, requested]) {
    const report = buildTeamReport(input([record(3, { status: 'accepted_risk' })], { exceptions }))
    assert.equal(report.summary.acceptedWithException, 0)
    assert.equal(report.unresolved[0].status, 'open')
  }
})

test('a stale scan and a stale approval are stated, and the text carries no evidence', () => {
  const old = buildTeamReport(
    input([record(1, { lastRevision: 2 })], {
      gate: { pass: false, reason: 'the approval is stale: the collection content changed', stale: ['the collection content changed'] },
    })
  )
  assert.equal(old.freshness.scanIsCurrent, false)
  assert.equal(old.freshness.scanRevision, 2)
  assert.ok(old.freshness.notes.some((note) => /revision 2.*revision 3/.test(note)))
  assert.ok(old.freshness.notes.some((note) => /approval no longer applies/.test(note)))
  const none = buildTeamReport(input([]))
  assert.equal(none.freshness.scanRevision, null)
  assert.match(none.freshness.notes[0], /nothing here can be called resolved/)
  const markdown = teamReportMarkdown(old)
  assert.match(markdown, /# Team review report/)
  assert.match(markdown, /Approval: not valid/)
})

test('the external profile drops people, names, requests and locations and applies internal identifiers', () => {
  const records = [
    record(1, { owner: { type: 'user', subject: 'ana@corp.example' } }),
    record(2, { owner: { type: 'group', group: 'payments-team' } }),
  ]
  const privacy = { profile: 'external' as const, internalIdentifiers: ['Acme'] }
  const exceptions = [
    {
      id: 'ex1',
      state: 'approved' as const,
      expires: '2026-12-01',
      requestedBy: 'dev@corp.example',
      decidedBy: 'rev@corp.example',
      workflowIds: [records[0].workflowId],
    },
  ]
  const report = buildTeamReport(input(records, { privacy, exceptions }))
  const text = teamReportJson(report, privacy) + teamReportMarkdown(report, privacy)
  for (const leak of ['ana@corp.example', 'payments-team', 'dev@corp.example', 'rev@corp.example', 'Billing', 'Charge', 'Acme', 'body'])
    assert.ok(!text.includes(leak), `external report must not contain ${leak}`)
  assert.equal(report.profile, 'external')
  const internal = teamReportJson(buildTeamReport(input(records, { exceptions })))
  assert.ok(internal.includes('ana@corp.example') && internal.includes('Billing Acme'))
})

test('a clean, current, approved collection says nothing is waiting', () => {
  const report = buildTeamReport(
    input([record(4, { present: false, status: 'verified_resolved' })], {
      gate: { pass: true, reason: 'approved for exactly this input and policy', reviewId: 'r1' },
    })
  )
  assert.equal(report.summary.unresolved, 0)
  assert.match(report.nextActions[0], /Nothing is waiting/)
})
