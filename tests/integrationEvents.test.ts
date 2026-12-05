import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  ACTOR_KINDS,
  buildEvent,
  EVENT_SCHEMA_VERSION,
  EVENT_TYPES,
  eventIdFor,
  MAX_EVENT_BYTES,
  parseEvent,
  serializeEvent,
  SUBJECT_KINDS,
  validateEvent,
  type BuildEventInput,
} from '../src/lib/integrationEvents'
import { occurrenceFingerprint } from '../src/lib/occurrences'

const finding = (over: Partial<BuildEventInput> = {}): BuildEventInput => ({
  type: 'finding.status_changed',
  occurredAt: new Date('2026-05-01T10:00:00.000Z'),
  projectId: 'prj_1',
  actor: { kind: 'user', id: 'usr_1' },
  subject: {
    kind: 'finding',
    ruleId: 'secrets.hardcoded',
    severity: 'critical',
    occurrence: occurrenceFingerprint('secrets.hardcoded', 'r1', 'header'),
  },
  change: { from: 'open', to: 'in_progress' },
  link: '/projects/prj_1/findings',
  sourceKey: 'status-record-7',
  ...over,
})
const built = (over: Partial<BuildEventInput> = {}) => {
  const result = buildEvent(finding(over))
  assert.ok(result.ok, result.ok ? '' : result.problems.join('; '))
  return result.ok ? result.event : (undefined as never)
}
const problems = (value: unknown) => {
  const result = validateEvent(value)
  assert.equal(result.ok, false)
  return result.ok ? [] : result.problems
}

test('a finding event and a review event are built and carry only references', () => {
  const event = built()
  assert.equal(event.schemaVersion, EVENT_SCHEMA_VERSION)
  assert.match(event.eventId, /^evt_[0-9a-f]{32}$/)
  assert.deepEqual(Object.keys(event).sort(), [
    'actor',
    'change',
    'eventId',
    'link',
    'occurredAt',
    'projectId',
    'schemaVersion',
    'subject',
    'type',
  ])
  const review = built({
    type: 'review.decided',
    subject: { kind: 'review', reviewId: 'rev_1', collectionId: 'col_1' },
    change: { to: 'approve' },
    actor: { kind: 'service', id: 'ci-bot' },
    link: undefined,
  })
  assert.equal(review.subject.reviewId, 'rev_1')
  assert.ok(!('link' in review))
})

test('the same change always has the same event id and the same bytes, and a different change does not', () => {
  const a = built()
  const b = built()
  assert.equal(a.eventId, b.eventId)
  assert.equal(serializeEvent(a), serializeEvent(b))
  assert.notEqual(built({ sourceKey: 'status-record-8' }).eventId, a.eventId)
  assert.notEqual(built({ projectId: 'prj_2' }).eventId, a.eventId)
  assert.notEqual(built({ type: 'finding.resolved' }).eventId, a.eventId)
  assert.equal(eventIdFor('finding.resolved', 'prj_1', 'x'), eventIdFor('finding.resolved', 'prj_1', 'x'))
})

test('serialised events round trip through the receiver parser', () => {
  const event = built()
  const parsed = parseEvent(serializeEvent(event))
  assert.ok(parsed.ok)
  assert.deepEqual(parsed.ok && parsed.event, event)
  assert.equal(serializeEvent(event), serializeEvent(JSON.parse(serializeEvent(event))), 'key order does not matter')
})

test('unsupported and missing versions are rejected with the supported list', () => {
  const event = built()
  for (const version of [0, 2, '1', null, undefined]) {
    const list = problems({ ...event, schemaVersion: version })
    assert.match(list[0], /not supported \(supported: 1\)/)
  }
})

test('secret sentinels are rejected wherever they are put, and never echoed back', () => {
  const sentinel = ['AK', 'IA', 'IOSFODNN7', 'EXAMPLE'].join('')
  const bearer = ['gh', 'p_', 'a'.repeat(36)].join('')
  const event = built()
  const cases: Array<[string, Record<string, unknown>]> = [
    ['link', { link: `/x/${sentinel}` }],
    ['project id', { projectId: bearer }],
    ['actor id', { actor: { kind: 'user', id: bearer } }],
    ['rule id', { subject: { ...event.subject, ruleId: sentinel } }],
    ['extra field', { token: bearer }],
    ['extra field in subject', { subject: { ...event.subject, evidence: bearer } }],
    ['extra field in change', { change: { to: 'open', note: bearer } }],
    ['nested object', { subject: { ...event.subject, extra: { deep: sentinel } } }],
  ]
  for (const [label, override] of cases) {
    const list = problems({ ...event, ...override })
    assert.ok(list.length > 0, label)
    assert.ok(
      !JSON.stringify(list).includes(sentinel) && !JSON.stringify(list).includes(bearer),
      `${label}: the problem list does not repeat the secret`
    )
  }
  assert.ok(
    problems({ ...event, link: `/x/${sentinel}` }).some((p) => /credential/.test(p)),
    'a value that passes the pattern is still caught by the detectors'
  )
})

test('bodies, headers, evidence and other free text have no place in an event', () => {
  const event = built()
  for (const field of ['body', 'requestBody', 'response', 'headers', 'evidence', 'preview', 'value', 'description', 'email', 'name', 'url'])
    assert.ok(
      problems({ ...event, [field]: 'x' }).some((p) => /not part of the contract/.test(p)),
      field
    )
  assert.ok(problems({ ...event, link: 'https://example.com/x' }).length > 0, 'a link is a path, not an address')
  assert.ok(problems({ ...event, link: '/x?token=1' }).length > 0, 'no query string')
  assert.ok(problems({ ...event, actor: { kind: 'user', id: 'someone@example.com' } }).length > 0, 'no addresses as ids')
  assert.ok(problems({ ...event, change: { to: 'free text with spaces' } }).length > 0)
})

test('shape rules: required fields, enums, finding and review subjects, time format', () => {
  const event = built()
  assert.ok(problems({ ...event, type: 'finding.deleted' }).some((p) => /known event type/.test(p)))
  assert.ok(problems({ ...event, occurredAt: '2026-05-01' }).some((p) => /ISO 8601/.test(p)))
  assert.ok(problems({ ...event, occurredAt: '2026-05-01T10:00:00+02:00' }).some((p) => /ISO 8601/.test(p)))
  assert.ok(
    problems({ ...event, subject: { kind: 'finding', ruleId: 'r' } }).some((p) => /needs subject.ruleId and subject.occurrence/.test(p))
  )
  assert.ok(problems({ ...event, subject: { kind: 'review' } }).some((p) => /needs subject.reviewId/.test(p)))
  assert.ok(problems({ ...event, subject: { ...event.subject, severity: 'blocker' } }).some((p) => /severity/.test(p)))
  assert.ok(problems({ ...event, subject: { ...event.subject, occurrence: 'abc' } }).length > 0)
  assert.ok(problems({ ...event, actor: { kind: 'robot', id: 'x' } }).some((p) => /actor.kind/.test(p)))
  for (const bad of [null, 'text', 3, [], {}]) assert.equal(validateEvent(bad).ok, false)
  const { eventId, ...withoutId } = event
  void eventId
  assert.ok(problems(withoutId).some((p) => /eventId/.test(p)))
})

test('the receiver parser refuses oversized and malformed input', () => {
  assert.match((parseEvent('{not json') as { problems: string[] }).problems[0], /not valid JSON/)
  const big = JSON.stringify({ ...built(), link: `/${'a'.repeat(MAX_EVENT_BYTES)}` })
  assert.match((parseEvent(big) as { problems: string[] }).problems[0], /larger than/)
})

test('the published JSON schema agrees with the validator', () => {
  const schema = JSON.parse(fs.readFileSync('docs/schemas/postscope-event.v1.schema.json', 'utf8'))
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.schemaVersion.const, EVENT_SCHEMA_VERSION)
  assert.deepEqual(schema.properties.type.enum, [...EVENT_TYPES])
  assert.deepEqual(schema.properties.actor.properties.kind.enum, [...ACTOR_KINDS])
  assert.deepEqual(schema.properties.subject.properties.kind.enum, [...SUBJECT_KINDS])
  assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(built()).sort())
  for (const key of ['actor', 'subject', 'change']) assert.equal(schema.properties[key].additionalProperties, false)
  assert.match('x'.repeat(0) + built().eventId, new RegExp(schema.properties.eventId.pattern))
})

test('the documented example is a valid event', () => {
  const doc = fs.readFileSync('docs/INTEGRATIONS.md', 'utf8')
  const block = doc.match(/```json\n([\s\S]*?)\n```/)?.[1] ?? ''
  const example = JSON.parse(block)
  example.eventId = built().eventId
  example.subject.occurrence = built().subject.occurrence
  assert.equal(validateEvent(example).ok, true)
})
