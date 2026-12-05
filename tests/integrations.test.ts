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
const SECRET_A = ['first', 'signing', 'secret', 'material', '0123456789', 'abcdef'].join('-')
const SECRET_B = ['second', 'signing', 'secret', 'material', '9876543210', 'fedcba'].join('-')
const { listDestinations, saveDestination, setPaused, rotateKey, removeDestination, testDestination, destinationForDelivery } =
  await import('../server/integrations')
const { enqueueEvent, claimDue, listOutbox } = await import('../server/outboxStore')
const { metadataDatabase } = await import('../server/projectStore')
const { buildEvent } = await import('../src/lib/integrationEvents')
const { verifyWebhook } = await import('../server/webhooks')

beforeEach(() => {
  process.env.WEBHOOK_ALLOWED_HOSTS = 'hooks.example.com'
  process.env.WEBHOOK_SECRETS = [`${project}:hook-a:k1:${SECRET_A}`, `${project}:hook-a:k2:${SECRET_B}`].join(',')
})
after(() => {
  for (const name of ['WEBHOOK_ALLOWED_HOSTS', 'WEBHOOK_SECRETS']) delete process.env[name]
})

const api = (suffix: string, as: string, options: { method?: string; body?: unknown } = {}) =>
  call(`/api/projects/${project}/integrations${suffix}`, as, options)
const put = (as = asAdmin, id = 'hook-a', over: Record<string, unknown> = {}) =>
  api(`/${id}`, as, { method: 'PUT', body: { name: 'Receiver', url: 'https://hooks.example.com/path/with-a-token-abc', ...over } })

test('only a project administrator can read or change integrations, and secrets are never shown', async () => {
  for (const who of ['dev@example.com', 'rev@example.com', 'view@example.com']) {
    assert.equal((await api('', who)).status, 403, `${who} cannot list`)
    assert.equal((await put(who)).status, 403, `${who} cannot save`)
  }
  assert.equal((await api('', 'stranger@example.com')).status, 404)
  assert.equal((await put()).status, 200)
  for (const who of ['dev@example.com', 'view@example.com']) {
    assert.equal((await api('/hook-a/rotate', who, { method: 'POST', body: { keyId: 'k2' } })).status, 403)
    assert.equal((await api('/hook-a/pause', who, { method: 'POST' })).status, 403)
    assert.equal((await api('/hook-a/test', who, { method: 'POST' })).status, 403)
    assert.equal((await api('/hook-a', who, { method: 'DELETE' })).status, 403)
  }
  const listed = await api('', asAdmin)
  const text = JSON.stringify(listed.json)
  assert.ok(!text.includes(SECRET_A) && !text.includes(SECRET_B), 'no secret in the answer')
  assert.ok(!text.includes('with-a-token-abc'), 'the path of the address, which may hold a token, is not shown')
  assert.equal(listed.json.destinations[0].address, 'https://hooks.example.com')
  assert.deepEqual(listed.json.destinations[0].key.configuredKeyIds, ['k1', 'k2'])
})

test('a destination must be allowed by the operator policy, and a secret cannot be supplied', async () => {
  assert.equal((await put(asAdmin, 'hook-b', { url: 'https://other.example.com/x' })).status, 400)
  assert.equal((await put(asAdmin, 'hook-b', { url: 'http://hooks.example.com/x' })).status, 400)
  assert.equal((await put(asAdmin, 'hook-b', { url: 'https://127.0.0.1/x' })).status, 400)
  const withSecret = await put(asAdmin, 'hook-b', { secret: SECRET_A })
  assert.equal(withSecret.status, 400)
  assert.ok(!JSON.stringify(withSecret.json).includes(SECRET_A))
  assert.equal((await put(asAdmin, 'Bad-Id')).status, 404, 'the route only matches lowercase ids')
  assert.equal((await put(asAdmin, 'hook-b', { name: '' })).status, 400)
  assert.equal((await api('', asAdmin)).json.destinations.length, 0)
})

test('a connection test sends only a synthetic event, signed, and records the result', async () => {
  await put()
  const seen: Array<{ body: string; header?: string; path: string }> = []
  const result = await testDestination(project, 'hook-a', 'usr_admin', {
    now: () => 1_700_000_000_000,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async (request) => (
      seen.push({ body: request.body, header: request.headers['X-PostScope-Signature'], path: request.path }),
      { status: 200 }
    ),
  })
  assert.deepEqual(result, { ok: true, status: 200, note: 'The receiver answered 200.' })
  const event = JSON.parse(seen[0].body)
  assert.equal(event.type, 'integration.test')
  assert.deepEqual(event.subject, { kind: 'integration', destinationId: 'hook-a' })
  assert.deepEqual(
    Object.keys(event).sort(),
    ['actor', 'eventId', 'occurredAt', 'projectId', 'schemaVersion', 'subject', 'type'],
    'no finding, no evidence, no link'
  )
  assert.equal(verifyWebhook(seen[0].header, seen[0].body, [{ keyId: 'k1', secret: SECRET_A }], 1_700_000_000).ok, true)
  assert.equal(listOutbox(metadataDatabase(), project).length, 0, 'a test is not queued')
  const [listed] = (await api('', asAdmin)).json.destinations
  assert.equal(listed.lastTest.ok, true)
})

test('a failed test says what to do, and an unreachable or refusing receiver is explained', async () => {
  await put()
  const run = (
    transport: Parameters<typeof testDestination>[3] extends infer D ? (D extends { transport?: infer T } ? T : never) : never
  ) => testDestination(project, 'hook-a', 'usr_admin', { lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport })
  assert.match((await run(async () => ({ status: 401 }))).note, /refused the signature.*clock/)
  assert.match((await run(async () => ({ status: 404 }))).note, /no such address/)
  assert.match((await run(async () => ({ status: 302 }))).note, /Redirects are not followed/)
  assert.match(
    (
      await run(async () => {
        throw new Error('ECONNREFUSED')
      })
    ).note,
    /did not answer/
  )
  assert.equal((await run(async () => ({ status: 500 }))).ok, false)
  const noKey = await api('/hook-a/test', asAdmin, { method: 'POST' })
  assert.equal(noKey.status, 200)
})

test('expired and missing keys are reported with an action, and an expired key is not used to sign', async () => {
  await put()
  const now = Date.now()
  rotateKey(project, 'hook-a', { keyId: 'k1', expiresAt: now + 3 * 86_400_000 }, 'usr', now)
  let [listed] = listDestinations(project, now)
  assert.equal(listed.key.state, 'expiring')
  assert.match(listed.key.action ?? '', /WEBHOOK_SECRETS/)
  ;[listed] = listDestinations(project, now + 4 * 86_400_000)
  assert.equal(listed.key.state, 'expired')
  assert.equal(listed.key.canSign, false)
  const expired = await testDestination(project, 'hook-a', 'usr', {
    now: () => now + 4 * 86_400_000,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({ status: 200 }),
  })
  assert.equal(expired.ok, false)
  assert.match(expired.note, /expired on/)
  process.env.WEBHOOK_SECRETS = ''
  assert.equal(listDestinations(project)[0].key.state, 'missing')
})

test('rotation selects a configured key only, signs with it, and the old key stays valid for receivers', async () => {
  await put()
  assert.equal((await api('/hook-a/rotate', asAdmin, { method: 'POST', body: { keyId: 'k9' } })).status, 400)
  assert.equal(
    (await api('/hook-a/rotate', asAdmin, { method: 'POST', body: { keyId: 'k2', expiresAt: 5 } })).status,
    400,
    'an expiry in the past is refused'
  )
  const rotated = await api('/hook-a/rotate', asAdmin, { method: 'POST', body: { keyId: 'k2' } })
  assert.equal(rotated.status, 200)
  assert.equal(rotated.json.destination.key.activeKeyId, 'k2')
  const seen: string[] = []
  await testDestination(project, 'hook-a', 'usr', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async (request) => (seen.push(request.headers['X-PostScope-Signature']), { status: 200 }),
  })
  assert.match(seen[0], /k=k2/)
  const body = (await api('', asAdmin)).json.destinations[0]
  assert.deepEqual(body.key.configuredKeyIds, ['k1', 'k2'])
})

test('pausing holds delivery without spending attempts, and resuming releases it', async () => {
  await put()
  const built = buildEvent({
    type: 'finding.opened',
    occurredAt: new Date(),
    projectId: project,
    actor: { kind: 'system', id: 'postscope' },
    subject: { kind: 'finding', ruleId: 'r1', severity: 'critical', occurrence: 'a'.repeat(64) },
    sourceKey: 'c1',
  })
  assert.ok(built.ok)
  metadataDatabase().transaction((tx) =>
    enqueueEvent(tx, { event: built.ok ? built.event : (undefined as never), destination: 'hook-a', now: 1 })
  )
  assert.equal((await api('/hook-a/pause', asAdmin, { method: 'POST' })).json.destination.paused, true)
  assert.equal(claimDue(metadataDatabase(), 10_000).length, 0, 'nothing is claimed for a paused destination')
  assert.equal(listOutbox(metadataDatabase(), project)[0].attempts, 0)
  assert.equal((await api('/hook-a/resume', asAdmin, { method: 'POST' })).json.destination.paused, false)
  assert.equal(claimDue(metadataDatabase(), 10_000).length, 1)
  assert.equal(destinationForDelivery(project, 'hook-a').paused, false)
})

test('failures are shown as reasons only, and removing a destination dead-letters what was waiting', async () => {
  await put()
  const built = buildEvent({
    type: 'finding.opened',
    occurredAt: new Date(),
    projectId: project,
    actor: { kind: 'system', id: 'postscope' },
    subject: { kind: 'finding', ruleId: 'r1', severity: 'critical', occurrence: 'b'.repeat(64) },
    sourceKey: 'c2',
  })
  const event = built.ok ? built.event : (undefined as never)
  metadataDatabase().transaction((tx) => enqueueEvent(tx, { event, destination: 'hook-a', now: 1 }))
  const [claim] = claimDue(metadataDatabase(), 10)
  const { completeAttempt } = await import('../server/outboxStore')
  completeAttempt(metadataDatabase(), claim.id, { status: 403 }, 20)
  const [listed] = (await api('', asAdmin)).json.destinations
  assert.equal(listed.delivery.dead, 1)
  assert.deepEqual(Object.keys(listed.failures[0]).sort(), ['at', 'attempts', 'eventType', 'reason'])
  assert.match(listed.failures[0].reason, /refused the event with 403/)
  metadataDatabase().transaction((tx) =>
    enqueueEvent(tx, { event: { ...event, eventId: 'evt_' + '1'.repeat(32) }, destination: 'hook-a', now: 30 })
  )
  assert.equal((await api('/hook-a', asAdmin, { method: 'DELETE' })).status, 200)
  const left = listOutbox(metadataDatabase(), project)
  assert.ok(left.every((entry) => entry.state === 'dead'))
  assert.match(left.map((entry) => entry.lastError).join(' '), /destination was removed/)
  assert.equal((await api('', asAdmin)).json.destinations.length, 0)
  assert.equal((await api('/hook-a/test', asAdmin, { method: 'POST' })).status, 404)
})

test('the number of destinations per project is bounded', async () => {
  for (let i = 0; i < 10; i += 1)
    assert.equal(saveDestination(project, { id: `d${i}`, name: `D${i}`, url: 'https://hooks.example.com/x' }, 'u').id, `d${i}`)
  assert.throws(() => saveDestination(project, { id: 'd10', name: 'x', url: 'https://hooks.example.com/x' }, 'u'), /at most 10/)
  assert.equal(setPaused(project, 'd1', true, 'u').paused, true)
  removeDestination(project, 'd1', 'u')
  assert.equal(listDestinations(project).length, 9)
})
