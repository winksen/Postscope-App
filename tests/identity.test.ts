import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actorId, createActor, createSessionStore, parseGroupsClaim } from '../server/identity'

test('actor ids are stable, opaque and separated by source', () => {
  assert.equal(actorId('proxy', 'Alice@Example.com'), actorId('proxy', ' alice@example.com '))
  assert.notEqual(actorId('proxy', 'alice@example.com'), actorId('oidc', 'alice@example.com'))
  assert.match(actorId('proxy', 'alice@example.com'), /^act_[0-9a-f]{24}$/)
  assert.ok(!actorId('proxy', 'alice@example.com').includes('alice'))
})

test('group claims are bounded and a mangled claim is rejected whole', () => {
  assert.deepEqual(parseGroupsClaim(undefined), [])
  assert.deepEqual(parseGroupsClaim(' a , b,,a '), ['a', 'b'])
  assert.equal(parseGroupsClaim(['a', 'b']), null)
  assert.equal(parseGroupsClaim('a,b\r\nc'), null)
  assert.equal(parseGroupsClaim('x'.repeat(101)), null)
  assert.equal(parseGroupsClaim(Array.from({ length: 51 }, (_, i) => `g${i}`).join(',')), null)
})

test('sessions expire absolutely and when idle, and can be revoked per session or per actor', () => {
  let time = 1_000
  let n = 0
  const store = createSessionStore({ absoluteMs: 10_000, idleMs: 3_000, now: () => time, randomId: () => `s${(n += 1)}` })
  const alice = createActor('proxy', 'alice@example.com')
  const bob = createActor('proxy', 'bob@example.com')
  const a1 = store.create(alice)
  const a2 = store.create(alice)
  const b1 = store.create(bob)
  time += 2_000
  assert.equal(store.get(a1.id)?.actor.id, alice.id)
  time += 2_000
  assert.ok(store.get(a1.id), 'use extended the idle window')
  assert.equal(store.get(a2.id), null, 'idle for 4 s')
  time += 2_500
  assert.equal(store.get(b1.id), null)
  const c = store.create(alice)
  const d = store.create(alice)
  assert.equal(store.revoke(c.id), true)
  assert.equal(store.get(c.id), null)
  assert.equal(store.revokeActor(alice.id), 2, 'the first session and d')
  assert.equal(store.get(d.id), null)
  assert.equal(store.get(undefined), null)
  time += 20_000
  store.create(bob)
  assert.equal(store.sweep(), 0)
})

test('the session store refuses unbounded growth', () => {
  const store = createSessionStore({ absoluteMs: 1000, idleMs: 1000, maxSessions: 2 })
  const actor = createActor('proxy', 'a@example.com')
  store.create(actor)
  store.create(actor)
  assert.throws(() => store.create(actor), /Too many/)
})

test('every session of a person can be revoked by subject', () => {
  const store = createSessionStore({ absoluteMs: 10_000, idleMs: 10_000 })
  const alice = store.create(createActor('proxy', 'Alice@example.com'))
  store.create(createActor('proxy', 'alice@example.com'))
  const bob = store.create(createActor('proxy', 'bob@example.com'))
  assert.equal(store.revokeSubject(' ALICE@example.com '), 2)
  assert.equal(store.get(alice.id), null)
  assert.ok(store.get(bob.id))
})
