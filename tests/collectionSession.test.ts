import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { LoadedInput } from '../src/lib/loadedInput'

// The browser storage wrappers read `window`; a small in-memory stand-in is enough here.
const local = new Map<string, string>()
const session = new Map<string, string>()
const memory = (store: Map<string, string>) => ({
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
})
;(globalThis as unknown as { window: unknown }).window = { sessionStorage: memory(session), localStorage: memory(local) }

const {
  BRUNO_ENVIRONMENTS_NOT_KEPT,
  SESSION_TTL_MS,
  clearCollectionSession,
  isSessionRetentionEnabled,
  loadCollectionSession,
  saveCollectionSession,
  setSessionRetention,
} = await import('../src/lib/collectionSession')
const { parseLoadedInput } = await import('../src/lib/loadedInput')

beforeEach(() => {
  local.clear()
  session.clear()
})

const SENTINEL = 'SECRET-SENTINEL-VALUE'
const everythingStored = () => [...local.values(), ...session.values()].join('\n')

test('keeps the collection, its environments and the selection across a refresh', () => {
  assert.notEqual(saveCollectionSession('{"item":[]}', 'My API', ['{"values":[]}', '{"values":[{"key":"a"}]}'], 1), null)
  const kept = loadCollectionSession()
  assert.equal(kept?.rawJson, '{"item":[]}')
  assert.deepEqual(kept?.environments, ['{"values":[]}', '{"values":[{"key":"a"}]}'])
  assert.equal(kept?.activeEnvironment, 1)
  clearCollectionSession()
  assert.equal(loadCollectionSession(), null)
})

test('retention is off until the person turns it on, and turning it off removes the stored copy', () => {
  assert.equal(isSessionRetentionEnabled(), false)
  setSessionRetention(true)
  assert.equal(isSessionRetentionEnabled(), true)
  saveCollectionSession(`{"item":[],"x":"${SENTINEL}"}`, 'Kept')
  assert.ok(everythingStored().includes(SENTINEL))
  setSessionRetention(false)
  assert.equal(isSessionRetentionEnabled(), false)
  assert.ok(!everythingStored().includes(SENTINEL), 'the stored copy is gone')
})

test('a copy has a visible expiry and is removed once it passes', () => {
  const now = 1_000_000
  const expiresAt = saveCollectionSession(`{"item":[],"x":"${SENTINEL}"}`, 'Soon', ['{"values":[]}'], 0, now)
  assert.equal(expiresAt, now + SESSION_TTL_MS)
  assert.equal(loadCollectionSession(now + SESSION_TTL_MS - 1)?.collectionName, 'Soon')
  assert.equal(loadCollectionSession(now + SESSION_TTL_MS), null)
  assert.ok(!everythingStored().includes(SENTINEL), 'expiry removes the stored data')
})

test('a copy from an older version without an expiry is discarded', () => {
  session.set(
    'postscope:collection-session',
    JSON.stringify({ rawJson: `{"item":[],"x":"${SENTINEL}"}`, collectionName: 'Old', savedAt: 1 })
  )
  assert.equal(loadCollectionSession(), null)
  assert.ok(!everythingStored().includes(SENTINEL))
})

test('the size limit counts the environments too', () => {
  const big = 'x'.repeat(2_600_000)
  assert.notEqual(saveCollectionSession(big, 'Big', []), null)
  assert.equal(saveCollectionSession(big, 'Big', [big]), null)
})

const brunoFiles = () => [
  { path: 'bruno.json', text: '{"version":"1","name":"Corpus"}' },
  { path: 'collection.bru', text: 'vars:pre-request {\n  base: https://example.com\n}\n' },
  { path: 'billing/folder.bru', text: 'meta {\n  name: billing\n}\n' },
  { path: 'billing/charge.bru', text: 'meta {\n  name: Charge\n  seq: 1\n}\n\nget {\n  url: https://example.com/charge\n}\n' },
  { path: 'environments/prod.bru', text: `vars {\n  token: ${SENTINEL}\n}\n` },
]
const brunoInput = (): LoadedInput => ({ format: 'bruno', name: 'Corpus', files: brunoFiles(), environment: 'prod' })

test('bruno session omits environments', () => {
  assert.notEqual(saveCollectionSession(brunoInput(), 'Corpus', 0), null)
  assert.ok(!everythingStored().includes(SENTINEL), 'environment files are never stored')
  const kept = loadCollectionSession()
  assert.equal(kept?.input.format, 'bruno')
  if (kept?.input.format !== 'bruno') return
  assert.equal(kept.collectionName, 'Corpus')
  assert.equal(kept.input.name, 'Corpus')
  assert.deepEqual(
    kept.input.files.map((file) => file.path),
    ['bruno.json', 'collection.bru', 'billing/folder.bru', 'billing/charge.bru']
  )
  assert.equal(kept.input.environment, undefined)
})

test('bruno restore without environments', () => {
  saveCollectionSession(brunoInput(), 'Corpus', 0)
  const kept = loadCollectionSession()
  assert.ok(kept)
  assert.equal(kept.activeEnvironment, undefined)
  assert.equal(kept.note, 'Bruno environments are not kept for refresh. Open the folder again to use them.')
  assert.equal(BRUNO_ENVIRONMENTS_NOT_KEPT, 'Bruno environments are not kept for refresh. Open the folder again to use them.')
  const { parsed } = parseLoadedInput(kept.input, kept.activeEnvironment)
  assert.equal(parsed.activeEnvironment, undefined)
  assert.equal(parsed.environments?.length ?? 0, 0)
  assert.equal(parsed.requests.length, 1)
})

test('a bruno folder without environments restores without a note', () => {
  const input: LoadedInput = {
    format: 'bruno',
    name: 'Corpus',
    files: brunoFiles().filter((file) => !file.path.startsWith('environments/')),
  }
  saveCollectionSession(input, 'Corpus')
  assert.equal(loadCollectionSession()?.note, undefined)
})

test('legacy session restores as postman', () => {
  const rawJson = `{"item":[],"x":"${SENTINEL}"}`
  const environments = ['{"values":[]}']
  session.set(
    'postscope:collection-session',
    JSON.stringify({ rawJson, collectionName: 'Old', savedAt: 1, expiresAt: Date.now() + 60_000, environments, activeEnvironment: 0 })
  )
  const kept = loadCollectionSession()
  assert.deepEqual(kept?.input, { format: 'postman', rawJson, environments })
  assert.equal(kept?.rawJson, rawJson)
  assert.equal(kept?.activeEnvironment, 0)
  assert.equal(kept?.note, undefined)
})

test('a postman input is stored in the same shape as before', () => {
  const now = 5_000
  saveCollectionSession({ format: 'postman', rawJson: '{"item":[]}', environments: ['{"values":[]}'] }, 'My API', 0, now)
  assert.deepEqual(JSON.parse(session.get('postscope:collection-session') ?? 'null'), {
    rawJson: '{"item":[]}',
    collectionName: 'My API',
    savedAt: now,
    expiresAt: now + SESSION_TTL_MS,
    environments: ['{"values":[]}'],
    activeEnvironment: 0,
  })
})

test('bruno over the session limit is not kept', () => {
  const files = [
    { path: 'bruno.json', text: '{"version":"1","name":"Big"}' },
    { path: 'a.bru', text: 'x'.repeat(2_600_000) },
    { path: 'b.bru', text: 'x'.repeat(2_600_000) },
  ]
  assert.equal(saveCollectionSession({ format: 'bruno', name: 'Big', files }, 'Big'), null)
  assert.equal(session.size, 0, 'nothing is kept')
  // Environment files do not count, because they are not stored.
  const withEnvironment = [...files.slice(0, 2), { path: 'environments/big.bru', text: 'x'.repeat(2_600_000) }]
  assert.notEqual(saveCollectionSession({ format: 'bruno', name: 'Big', files: withEnvironment }, 'Big'), null)
})

test('a malformed bruno copy is discarded', () => {
  session.set(
    'postscope:collection-session',
    JSON.stringify({
      format: 'bruno',
      name: 'Bad',
      files: [{ path: 1 }],
      collectionName: 'Bad',
      savedAt: 1,
      expiresAt: Date.now() + 60_000,
    })
  )
  assert.equal(loadCollectionSession(), null)
  assert.equal(session.size, 0)
})
