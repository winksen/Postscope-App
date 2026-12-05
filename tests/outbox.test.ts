import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildEvent, type IntegrationEvent } from '../src/lib/integrationEvents'
import { backoffMs, classifyAttempt, nextAfter, OUTBOX_LIMITS, shortReason } from '../src/lib/outboxPolicy'
import { occurrenceFingerprint } from '../src/lib/occurrences'
import { openMetadataStore, SCHEMA_VERSION, type MetadataStore } from '../server/metadataStore'
import {
  claimDue,
  completeAttempt,
  deliverDue,
  enqueueEvent,
  listOutbox,
  outboxCounts,
  OutboxError,
  pruneDelivered,
  requeueDead,
} from '../server/outboxStore'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-outbox-'))
let store: MetadataStore
after(() => {
  store?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})
let n = 0
beforeEach(() => {
  store?.close()
  n += 1
  store = openMetadataStore(path.join(tmp, `m${n}.sqlite`))
  store.transaction((tx) => tx.run("INSERT INTO projects (id, name, created_at, created_by) VALUES ('prj_1', 'P', 1, 'u')"))
})

const event = (key = 'change-1', over: Partial<Parameters<typeof buildEvent>[0]> = {}): IntegrationEvent => {
  const built = buildEvent({
    type: 'finding.opened',
    occurredAt: new Date('2026-05-01T10:00:00.000Z'),
    projectId: 'prj_1',
    actor: { kind: 'system', id: 'postscope' },
    subject: {
      kind: 'finding',
      ruleId: 'secrets.hardcoded',
      severity: 'critical',
      occurrence: occurrenceFingerprint('secrets.hardcoded', 'r1', 'h'),
    },
    sourceKey: key,
    ...over,
  })
  assert.ok(built.ok)
  return built.ok ? built.event : (undefined as never)
}
const queue = (key = 'change-1', destination = 'hook-a', now = 1_000) =>
  store.transaction((tx) => enqueueEvent(tx, { event: event(key), destination, now }))

test('classification: success, transient errors, permanent errors and redirects', () => {
  assert.equal(classifyAttempt({ status: 200 }).kind, 'delivered')
  assert.equal(classifyAttempt({ status: 204 }).kind, 'delivered')
  for (const status of [408, 425, 429, 500, 502, 503]) assert.equal(classifyAttempt({ status }).kind, 'transient', String(status))
  assert.equal(classifyAttempt({ error: 'timeout' }).kind, 'transient')
  assert.equal(classifyAttempt({}).kind, 'transient')
  for (const status of [400, 401, 403, 404, 410, 422]) assert.equal(classifyAttempt({ status }).kind, 'permanent', String(status))
  const redirect = classifyAttempt({ status: 302 })
  assert.equal(redirect.kind, 'permanent')
  assert.match(redirect.kind === 'permanent' ? redirect.reason : '', /redirect/)
})

test('backoff grows exponentially, is capped, is repeatable and spreads events apart', () => {
  const waits = [1, 2, 3, 4, 5].map((attempt) => backoffMs(attempt, 'evt_a'))
  for (let i = 1; i < waits.length; i += 1) assert.ok(waits[i] > waits[i - 1], 'each wait is longer')
  assert.ok(waits[0] >= OUTBOX_LIMITS.baseDelayMs && waits[0] <= OUTBOX_LIMITS.baseDelayMs * 1.2)
  assert.equal(backoffMs(3, 'evt_a'), backoffMs(3, 'evt_a'))
  assert.notEqual(backoffMs(3, 'evt_a'), backoffMs(3, 'evt_b'))
  assert.ok(backoffMs(40, 'evt_a') <= OUTBOX_LIMITS.maxDelayMs * 1.2, 'capped')
})

test('the next state after an attempt', () => {
  assert.equal(nextAfter({ kind: 'delivered' }, 1, 'k', 100).state, 'delivered')
  assert.equal(nextAfter({ kind: 'permanent', reason: 'no' }, 1, 'k', 100).state, 'dead')
  const retry = nextAfter({ kind: 'transient', reason: 'busy' }, 2, 'k', 100)
  assert.equal(retry.state, 'pending')
  assert.ok(retry.nextAttemptAt > 100)
  const last = nextAfter({ kind: 'transient', reason: 'busy' }, OUTBOX_LIMITS.maxAttempts, 'k', 100)
  assert.equal(last.state, 'dead')
  assert.match(last.reason ?? '', /gave up after 8 attempts/)
  assert.ok(shortReason('x '.repeat(400)).length <= OUTBOX_LIMITS.maxErrorLength)
})

test('an event queued twice for the same destination is kept once, and another destination gets its own', () => {
  assert.equal(queue().created, true)
  assert.equal(queue().created, false)
  assert.equal(queue('change-1', 'hook-b').created, true)
  assert.equal(listOutbox(store, 'prj_1').length, 2)
})

test('the event is committed with the change it announces, or not at all', () => {
  store.transaction((tx) => tx.run('CREATE TABLE IF NOT EXISTS probe (v TEXT)'))
  assert.throws(() =>
    store.transaction((tx) => {
      tx.run("INSERT INTO probe (v) VALUES ('state change')")
      enqueueEvent(tx, { event: event('rolled-back'), destination: 'hook-a', now: 1 })
      throw new Error('crash before commit')
    })
  )
  assert.equal(listOutbox(store, 'prj_1').length, 0, 'no event without the change')
  assert.equal(store.transaction((tx) => tx.all('SELECT * FROM probe')).length, 0, 'no change without the event')
  store.transaction((tx) => {
    tx.run("INSERT INTO probe (v) VALUES ('state change')")
    enqueueEvent(tx, { event: event('kept'), destination: 'hook-a', now: 1 })
  })
  assert.equal(listOutbox(store, 'prj_1').length, 1)
  assert.equal(store.transaction((tx) => tx.all('SELECT * FROM probe')).length, 1)
})

test('a crash after sending and before recording neither loses the event nor repeats the external work', async () => {
  queue('change-1', 'hook-a', 1_000)
  const received = new Map<string, number>() // what the receiver does: one piece of work per idempotency key
  const receiver = (key: string) => {
    received.set(key, (received.get(key) ?? 0) + 1)
    return received.get(key) === 1 ? { status: 200 } : { status: 200 }
  }
  // Worker 1 sends, then dies before it can record the result.
  const first = claimDue(store, 2_000)
  assert.equal(first.length, 1)
  receiver(first[0].idempotencyKey)
  assert.equal(claimDue(store, 3_000).length, 0, 'while the lease holds, nobody else takes it')
  // The lease runs out; the event is still there and is sent again with the same key.
  const retry = await deliverDue(
    store,
    async (claimed) => {
      assert.equal(claimed.idempotencyKey, first[0].idempotencyKey)
      assert.equal(claimed.attempts, 2)
      return receiver(claimed.idempotencyKey)
    },
    () => 2_000 + OUTBOX_LIMITS.leaseMs + 1
  )
  assert.deepEqual(retry, { delivered: 1, retrying: 0, dead: 0 })
  assert.equal(received.size, 1, 'one external work item, however many deliveries')
  assert.equal(outboxCounts(store, 'prj_1').delivered, 1)
})

test('a late completion from a worker that lost its lease is ignored', () => {
  queue()
  const [claim] = claimDue(store, 2_000)
  const later = 2_000 + OUTBOX_LIMITS.leaseMs + 1
  const [again] = claimDue(store, later)
  assert.equal(again.id, claim.id)
  assert.equal(completeAttempt(store, claim.id, { status: 200 }, later + 1)?.state, 'delivered', 'the current holder finishes it')
  assert.equal(completeAttempt(store, claim.id, { status: 500 }, later + 2), null, 'the stale worker changes nothing')
  assert.equal(listOutbox(store, 'prj_1')[0].state, 'delivered')
})

test('transient failures are retried with backoff and then become dead after the cap, still inspectable', async () => {
  queue('c', 'hook-a', 0)
  let clock = 0
  let sent = 0
  for (let i = 0; i < OUTBOX_LIMITS.maxAttempts + 2; i += 1) {
    clock += OUTBOX_LIMITS.maxDelayMs * 2
    await deliverDue(
      store,
      async () => ((sent += 1), { status: 503 }),
      () => clock
    )
  }
  assert.equal(sent, OUTBOX_LIMITS.maxAttempts, 'no attempt beyond the cap')
  const [dead] = listOutbox(store, 'prj_1', { state: 'dead' })
  assert.equal(dead.attempts, OUTBOX_LIMITS.maxAttempts)
  assert.equal(dead.lastStatus, 503)
  assert.match(dead.lastError ?? '', /gave up after 8 attempts/)
  assert.equal(claimDue(store, clock + OUTBOX_LIMITS.maxDelayMs * 10).length, 0, 'a dead event is not sent again')
})

test('a retry waits for its backoff before it is due', async () => {
  queue('c', 'hook-a', 0)
  await deliverDue(
    store,
    async () => ({ status: 500 }),
    () => 10
  )
  const [row] = listOutbox(store, 'prj_1')
  assert.equal(row.state, 'pending')
  assert.ok(row.nextAttemptAt >= 10 + OUTBOX_LIMITS.baseDelayMs)
  assert.equal(claimDue(store, row.nextAttemptAt - 1).length, 0)
  assert.equal(claimDue(store, row.nextAttemptAt).length, 1)
})

test('a permanent error is dead at once, keeps the payload and reason, and can be requeued after the fix', async () => {
  queue()
  await deliverDue(
    store,
    async () => ({ status: 403 }),
    () => 5_000
  )
  const [dead] = listOutbox(store, 'prj_1', { state: 'dead' })
  assert.equal(dead.attempts, 1)
  assert.match(dead.lastError ?? '', /refused the event with 403/)
  assert.equal(outboxCounts(store, 'prj_1').dead, 1)
  assert.equal(requeueDead(store, 'prj_1', dead.id, 6_000), true)
  assert.equal(requeueDead(store, 'prj_1', dead.id, 6_000), false, 'only a dead event can be requeued')
  assert.equal(requeueDead(store, 'prj_other', dead.id), false)
  const result = await deliverDue(
    store,
    async () => ({ status: 200 }),
    () => 7_000
  )
  assert.equal(result.delivered, 1)
  assert.equal(listOutbox(store, 'prj_1')[0].requeues, 1)
})

test('a sender that throws is a transient failure, and credentials in its message are not stored', async () => {
  queue()
  const key = ['gh', 'p_', 'b'.repeat(36)].join('')
  await deliverDue(
    store,
    async () => {
      throw new Error(`connect failed with ${key}`)
    },
    () => 5_000
  )
  const [row] = listOutbox(store, 'prj_1')
  assert.equal(row.state, 'pending')
  assert.ok(!(row.lastError ?? '').includes(key))
})

test('an event that breaks the contract is never stored, and the backlog is bounded', () => {
  const bad = { ...event(), link: 'https://example.com' } as unknown as IntegrationEvent
  assert.throws(() => store.transaction((tx) => enqueueEvent(tx, { event: bad, destination: 'hook-a' })), OutboxError)
  assert.throws(() => store.transaction((tx) => enqueueEvent(tx, { event: event(), destination: 'bad destination!' })), /destination/)
  assert.equal(listOutbox(store, 'prj_1').length, 0)
  store.transaction((tx) => {
    for (let i = 0; i < OUTBOX_LIMITS.maxBacklog; i += 1) enqueueEvent(tx, { event: event(`k${i}`), destination: 'hook-a', now: 1 })
  })
  assert.throws(
    () => store.transaction((tx) => enqueueEvent(tx, { event: event('one-more'), destination: 'hook-a' })),
    /undelivered events/
  )
})

test('delivered events can be pruned and dead ones cannot', async () => {
  queue('a')
  queue('b')
  await deliverDue(
    store,
    async (claimed) => ({ status: claimed.eventId === event('a').eventId ? 200 : 400 }),
    () => 1_000
  )
  assert.equal(pruneDelivered(store, 100, 1_000 + 1_000), 1)
  assert.deepEqual(outboxCounts(store, 'prj_1'), { pending: 0, delivering: 0, delivered: 0, dead: 1 })
})

test('the outbox goes when its project goes, and the schema is current', () => {
  queue()
  store.transaction((tx) => tx.run("DELETE FROM projects WHERE id = 'prj_1'"))
  assert.equal(store.transaction((tx) => tx.all('SELECT * FROM outbox')).length, 0)
  assert.equal(store.schemaVersion(), SCHEMA_VERSION)
})
