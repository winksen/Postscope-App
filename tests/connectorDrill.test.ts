import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ci-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com',
  APP_VERSION: '9.9.9',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore, setMembership } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { actorId } = await import('../server/identity')
const { rateLimiter } = await import('../server/security')

let server: http.Server
let port = 0

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
function call(pathname: string, as: string, options: { method?: string; body?: unknown; ifMatch?: string } = {}) {
  return new Promise<{ status: number; json: Json; etag?: string }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = { 'X-Auth-Request-Email': as }
    if (payload) headers['Content-Type'] = 'application/json'
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, etag: res.headers.etag })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

let project = ''
beforeEach(async () => {
  resetProjectStore()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
  resetLibraryCache()
  rateLimiter.sweep(Date.now() + 3_600_000)
  project = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Alpha' } })).json.id
  for (const [who, role] of [
    ['dev@example.com', 'contributor'],
    ['rev@example.com', 'reviewer'],
    ['view@example.com', 'viewer'],
  ] as const)
    await setMembership(project, { type: 'user', subject: who, actorId: actorId('proxy', who) }, role, 'test')
})

const asAdmin = 'admin@example.com'
const { metadataDatabase } = await import('../server/projectStore')
const { runDeliveryPass } = await import('../server/deliveryWorker')
const { emitProjectEvent } = await import('../server/notifications')
const { saveDestination, removeDestination } = await import('../server/integrations')
const { listOutbox, outboxCounts } = await import('../server/outboxStore')
const { buildEvent, parseEvent } = await import('../src/lib/integrationEvents')
const { verifyWebhook, ReplayGuard } = await import('../server/webhooks')
const { OUTBOX_LIMITS } = await import('../src/lib/outboxPolicy')

/**
 * The connector outage drill. A controlled receiver plays every failure an operator will meet (a rejected key, rate limits,
 * server errors, an unreachable host, redirects, a removed destination, replays) while the real outbox, the real worker and
 * the real administration API run. At the end every byte that left PostScope is searched for credentials and for the
 * content of the collection.
 */
const KEY_ONE = ['drill', 'key', 'one', 'material', '0123456789', 'abcdef'].join('-')
const KEY_TWO = ['drill', 'key', 'two', 'material', '9876543210', 'fedcba'].join('-')
const PLANTED_SECRET = ['AK', 'IA', 'DRILL0123456789'].join('')
const PLANTED_NAMES = ['drill-collection-name', 'drill-request-name', 'drill-location-value']
const HOST = 'hooks.example.com'

let clock = 1_800_000_000_000
type Wire = { hostname: string; address: string; path: string; headers: Record<string, string>; body: string }
let wire: Wire[] = []
let mode: 'ok' | '401' | '429' | '503' | 'down' | '302' = 'ok'
let accepted = new Set<string>(['k1'])
const work = new Map<string, number>() // external work done, by idempotency key
const guard = new ReplayGuard() // replay protection for signatures: a short window
const handled = new Set<string>() // idempotency: remembers every event id it has done the work for
const secrets = () => [
  { keyId: 'k1', secret: KEY_ONE },
  { keyId: 'k2', secret: KEY_TWO },
]

/** The receiver: verifies the signature, ignores a repeat of an event it already handled, and fails as scripted. */
const transport = async (request: Wire) => {
  wire.push(request)
  if (mode === 'down') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  if (mode === '302') return { status: 302 }
  if (mode === '429') return { status: 429 }
  if (mode === '503') return { status: 503 }
  const checked = verifyWebhook(
    request.headers['X-PostScope-Signature'],
    request.body,
    secrets().filter((key) => accepted.has(key.keyId)),
    Math.floor(clock / 1000)
  )
  if (mode === '401' || !checked.ok) return { status: 401 }
  const key = request.headers['Idempotency-Key']
  if (!handled.has(key)) {
    handled.add(key)
    work.set(key, (work.get(key) ?? 0) + 1)
  }
  return { status: 200 }
}
const pass = () =>
  runDeliveryPass({ now: () => clock, lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: transport as never })
const later = (ms: number) => (clock += ms)

beforeEach(() => {
  clock = 1_800_000_000_000
  wire = []
  mode = 'ok'
  accepted = new Set(['k1'])
  work.clear()
  handled.clear()
  process.env.WEBHOOK_ALLOWED_HOSTS = HOST
  process.env.WEBHOOK_SECRETS = [`${project}:hook-a:k1:${KEY_ONE}`, `${project}:hook-a:k2:${KEY_TWO}`].join(',')
  saveDestination(project, { id: 'hook-a', name: 'Receiver', url: `https://${HOST}/postscope` }, 'u')
})
after(() => {
  for (const name of ['WEBHOOK_ALLOWED_HOSTS', 'WEBHOOK_SECRETS']) delete process.env[name]
})

let counter = 0
/** A change and its event, committed together, the way real state changes will queue them. */
function change(): string {
  counter += 1
  const built = buildEvent({
    type: 'finding.opened',
    occurredAt: new Date(clock),
    projectId: project,
    actor: { kind: 'system', id: 'postscope' },
    subject: { kind: 'finding', ruleId: 'secrets.hardcoded', severity: 'critical', occurrence: counter.toString(16).padStart(64, '0') },
    link: `/projects/${project}/findings`,
    sourceKey: `drill-${counter}`,
  })
  assert.ok(built.ok)
  const event = built.ok ? built.event : (undefined as never)
  metadataDatabase().transaction((tx) => {
    // The collection content the events must never carry.
    tx.run(
      `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, updated_at)
       VALUES (?, ?, ?, ?, 'HARDCODED_PASSWORD', ?, ?, 1, 1, 1, 1)`,
      `fo1_${counter.toString(16).padStart(24, '0')}`,
      project,
      PLANTED_NAMES[0],
      counter.toString(16).padStart(64, 'a'),
      PLANTED_NAMES[1],
      `${PLANTED_NAMES[2]} ${PLANTED_SECRET}`
    )
    emitProjectEvent(tx, event, clock)
  })
  return event.eventId
}
const entries = () => listOutbox(metadataDatabase(), project, { destination: 'hook-a' })
const admin = (suffix: string, options: { method?: string; body?: unknown } = {}) =>
  call(`/api/projects/${project}/integrations${suffix}`, asAdmin, options)

test('expired or rejected credentials: the event is a dead letter with a reason, rotation and replay deliver it once', async () => {
  mode = '401'
  const id = change()
  assert.deepEqual(await pass(), { delivered: 0, retrying: 0, dead: 1 })
  const [dead] = entries()
  assert.equal(dead.state, 'dead')
  assert.match(dead.lastError ?? '', /refused the event with 401/)
  assert.equal(dead.attempts, 1, 'a refusal is not retried')
  const listed = (await admin('')).json.destinations[0]
  assert.equal(listed.failures[0].reason, dead.lastError)
  assert.equal(listed.delivery.dead, 1)
  // The operator rotates to the new key, tells the receiver, and replays.
  mode = 'ok'
  accepted = new Set(['k1', 'k2'])
  assert.equal((await admin('/hook-a/rotate', { method: 'POST', body: { keyId: 'k2' } })).status, 200)
  assert.deepEqual((await admin('/hook-a/replay', { method: 'POST', body: {} })).json, { requeued: 1 })
  assert.deepEqual(await pass(), { delivered: 1, retrying: 0, dead: 0 })
  assert.match(wire[wire.length - 1].headers['X-PostScope-Signature'], /k=k2/, 'replay is signed with the new key')
  assert.equal(work.get(id), 1)
})

test('rate limiting and server errors are retried with backoff and delivered when the receiver recovers', async () => {
  const id = change()
  for (const failing of ['429', '503'] as const) {
    mode = failing
    const result = await pass()
    assert.equal(result.retrying + result.dead, 1)
    assert.equal(entries()[0].state, 'pending')
    assert.equal((await pass()).delivered, 0, 'nothing is sent before the backoff has passed')
    later(OUTBOX_LIMITS.maxDelayMs * 2)
  }
  mode = 'ok'
  assert.deepEqual(await pass(), { delivered: 1, retrying: 0, dead: 0 })
  assert.equal(work.get(id), 1)
  assert.equal(entries()[0].attempts, 3)
})

test('an unreachable receiver is retried up to the cap, then dead, then replayed once it is back, and the work happens once', async () => {
  mode = 'down'
  const id = change()
  for (let i = 0; i < OUTBOX_LIMITS.maxAttempts; i += 1) {
    await pass()
    later(OUTBOX_LIMITS.maxDelayMs * 2)
  }
  assert.equal(entries()[0].state, 'dead')
  assert.match(entries()[0].lastError ?? '', /gave up after 8 attempts/)
  assert.equal(wire.length, OUTBOX_LIMITS.maxAttempts, 'no attempt beyond the cap')
  mode = 'ok'
  assert.deepEqual((await admin('/hook-a/replay', { method: 'POST', body: { eventId: id } })).json, { requeued: 1 })
  assert.deepEqual(
    (await admin('/hook-a/replay', { method: 'POST', body: { eventId: id } })).json,
    { requeued: 0 },
    'a second replay finds nothing dead'
  )
  assert.equal((await pass()).delivered, 1)
  assert.equal(work.get(id), 1)
  assert.equal((await admin('/hook-a/replay', { method: 'POST', body: { eventId: 'nope' } })).status, 400)
})

test('a redirect is a permanent failure, is not followed, and a request to the redirect target is never made', async () => {
  mode = '302'
  change()
  assert.deepEqual(await pass(), { delivered: 0, retrying: 0, dead: 1 })
  assert.match(entries()[0].lastError ?? '', /redirect/)
  assert.ok(
    wire.every((request) => request.hostname === HOST),
    'only the configured host was contacted'
  )
  assert.equal(wire.length, 1)
})

test('a destination removed with events waiting leaves dead letters with the reason and sends nothing more', async () => {
  mode = 'down'
  change()
  await pass()
  removeDestination(project, 'hook-a', 'usr')
  mode = 'ok'
  wire = []
  later(OUTBOX_LIMITS.maxDelayMs * 2)
  assert.deepEqual(await pass(), { delivered: 0, retrying: 0, dead: 0 })
  assert.equal(wire.length, 0)
  assert.match(listOutbox(metadataDatabase(), project)[0].lastError ?? '', /destination was removed/)
  assert.equal((await admin('/hook-a/replay', { method: 'POST', body: {} })).status, 404, 'there is nothing to replay to')
  assert.equal(outboxCounts(metadataDatabase(), project).dead, 1)
})

test('a lost acknowledgement sends the event again with the same key and the receiver does the work once', async () => {
  const id = change()
  let lose = true
  const flaky = async (request: Wire) => {
    const result = await transport(request)
    if (lose) {
      lose = false
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    }
    return result
  }
  await runDeliveryPass({ now: () => clock, lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: flaky as never })
  assert.equal(work.get(id), 1, 'the receiver already did the work')
  assert.equal(entries()[0].state, 'pending')
  later(OUTBOX_LIMITS.maxDelayMs * 2)
  assert.equal((await pass()).delivered, 1)
  assert.equal(wire.length, 2)
  assert.equal(work.get(id), 1, 'the repeat was recognised by its idempotency key')
  // A guard with a short window would have forgotten the event by the time of the retry, which is why idempotency is kept longer.
  assert.equal(new ReplayGuard().accept(id, Math.floor(clock / 1000)), true)
  assert.equal(wire[0].headers['Idempotency-Key'], wire[1].headers['Idempotency-Key'])
})

test('replays and tampering: a captured request is stale later, a changed body fails, and a second use of the same event id is caught', async () => {
  change()
  await pass()
  const captured = wire[0]
  const verify = (request: Wire, at: number) =>
    verifyWebhook(request.headers['X-PostScope-Signature'], request.body, secrets(), Math.floor(at / 1000))
  assert.equal(verify(captured, clock).ok, true)
  assert.equal(verify({ ...captured, body: captured.body.replace('critical', 'info') }, clock).ok, false)
  const stale = verify(captured, clock + 3_600_000)
  assert.equal(stale.ok, false)
  assert.ok(handled.has(captured.headers['Idempotency-Key']), 'the receiver already handled this event')
  assert.equal(guard.accept('evt_x', Math.floor(clock / 1000)), true)
  assert.equal(guard.accept('evt_x', Math.floor(clock / 1000)), false, 'a second use of the same event id inside the window is caught')
})

test('what left PostScope held no credential and none of the collection: events, headers and addresses were searched', async () => {
  // Run the whole range once more so the search covers a delivery of every kind.
  mode = 'ok'
  for (let i = 0; i < 3; i += 1) change()
  await pass()
  mode = '503'
  change()
  await pass()
  assert.ok(wire.length >= 4)
  const everything = JSON.stringify(wire)
  for (const forbidden of [KEY_ONE, KEY_TWO, PLANTED_SECRET, ...PLANTED_NAMES, 'secrets.hardcoded.password', 'Bearer', 'authorization'])
    assert.ok(!everything.toLowerCase().includes(forbidden.toLowerCase()), `${forbidden.slice(0, 20)} never left PostScope`)
  for (const request of wire) {
    const parsed = parseEvent(request.body)
    assert.ok(parsed.ok, 'every body is a valid event')
    assert.ok(!/signature|secret|key/i.test(Object.keys(JSON.parse(request.body)).join(',')))
    assert.deepEqual(Object.keys(request.headers).sort(), [
      'Content-Type',
      'Idempotency-Key',
      'User-Agent',
      'X-PostScope-Event',
      'X-PostScope-Event-Id',
      'X-PostScope-Signature',
    ])
  }
  // The administration view of the same destination is just as clean.
  const view = JSON.stringify((await admin('')).json)
  for (const forbidden of [KEY_ONE, KEY_TWO, PLANTED_SECRET, ...PLANTED_NAMES])
    assert.ok(!view.includes(forbidden), `${forbidden.slice(0, 20)} is not shown to the administrator`)
})

test('replay is for administrators only and a viewer cannot reach the failures', async () => {
  for (const who of ['dev@example.com', 'rev@example.com', 'view@example.com'])
    assert.equal((await call(`/api/projects/${project}/integrations/hook-a/replay`, who, { method: 'POST', body: {} })).status, 403, who)
})
